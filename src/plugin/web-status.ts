/**
 * Strictly read-only local status endpoint for the Web Client badge.
 *
 * The route is served by the DSH Web Server beside the page that consumes it.
 * It therefore uses the Host Connection fence (`connection.admit`, older
 * `requestRejection`) when available, and the browser's same-origin fetch
 * marker as the fallback for hosts without a Connection service.
 *
 * Only the explicit public status allowlist ever leaves this module; tokens,
 * pipe paths, discovery data, credentials and raw error messages never do.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { BRIDGE_VERSION } from '../shared/version.ts';

export const WEB_STATUS_ROUTE_PATH = '/ext/agy-bridge/status';

export interface BridgeWebStatusPayload {
  readonly version: string;
  readonly gatewayPeerConnected: boolean;
  readonly agyReverseConnected: boolean;
  readonly pendingApprovals: number;
  readonly pendingQuestions: number;
  readonly activeRequests: number;
  readonly lastActivityAt: number | null;
  readonly lastError: string | null;
}

export interface WebStatusRouteHost {
  register(route: {
    readonly kind: 'exact';
    readonly path: string;
    readonly auth: 'anonymous';
    readonly handler: (
      request: IncomingMessage,
      response: ServerResponse,
      peer?: unknown,
    ) => void | Promise<void>;
  }): () => void;
}

export interface RegisterWebStatusOptions {
  /** Supplies the raw runtime readings; only allowlisted fields are returned. */
  readonly getStatus: () => unknown;
  /** Connection service instance (or getter) used for request admission. */
  readonly connection?: unknown | (() => unknown);
  /** Alternative lazy Connection reader. */
  readonly getConnection?: () => unknown;
  /** Service-reader form, e.g. `(name) => ctx.get(name)`. */
  readonly get?: (service: string) => unknown;
  /** Route path override; defaults to `/ext/agy-bridge/status`. */
  readonly path?: string;
}

interface ConnectionFenceLike {
  admit?(request: IncomingMessage): unknown;
  requestRejection?(request: IncomingMessage): unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1_000_000_000, Math.max(0, Math.trunc(value)));
}

function readTimestamp(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

function readVersion(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      trimmed.length > 0 &&
      trimmed.length <= 40 &&
      /^[A-Za-z0-9._+-]+$/.test(trimmed)
    ) {
      return trimmed;
    }
  }
  return BRIDGE_VERSION;
}

function readSafeErrorCode(value: unknown): string | null {
  let code: string | undefined;
  if (typeof value === 'string') {
    code = value;
  } else {
    const record = asRecord(value);
    if (typeof record?.code === 'string') code = record.code;
  }
  if (code === undefined) return null;
  const trimmed = code.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 120 ||
    !/^[A-Za-z0-9_.:/-]+$/.test(trimmed) ||
    /^[A-Za-z]:\//.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.includes('..')
  ) {
    return null;
  }
  return trimmed;
}

export function sanitizeWebStatus(raw: unknown): BridgeWebStatusPayload {
  const record = asRecord(raw) ?? {};
  return {
    version: readVersion(record.version),
    gatewayPeerConnected: record.gatewayPeerConnected === true,
    agyReverseConnected: record.agyReverseConnected === true,
    pendingApprovals: readCount(record.pendingApprovals),
    pendingQuestions: readCount(record.pendingQuestions),
    activeRequests: readCount(record.activeRequests),
    lastActivityAt: readTimestamp(record.lastActivityAt),
    lastError: readSafeErrorCode(record.lastError),
  };
}

function resolveConnection(options: RegisterWebStatusOptions): unknown {
  const configured = options.connection;
  if (configured !== undefined) {
    return typeof configured === 'function'
      ? (configured as () => unknown)()
      : configured;
  }
  if (typeof options.getConnection === 'function') return options.getConnection();
  if (typeof options.get === 'function') return options.get('connection');
  return undefined;
}

/**
 * Returns a rejection status (401/403) or undefined when admitted.
 * Follows the same admission order as the page gate: admit, then older
 * requestRejection, then the same-origin fetch header fallback.
 */
function evaluateGate(
  connection: unknown,
  request: IncomingMessage,
): number | undefined {
  const fence =
    (typeof connection === 'object' && connection !== null) ||
    typeof connection === 'function'
      ? (connection as ConnectionFenceLike)
      : undefined;

  if (typeof fence?.admit === 'function') {
    try {
      const decision = fence.admit(request);
      if (decision && typeof decision === 'object' && 'rejection' in decision) {
        const rejection = (decision as { readonly rejection?: unknown }).rejection;
        if (typeof rejection === 'number') {
          return rejection === 401 ? 401 : 403;
        }
      }
      return undefined;
    } catch {
      return 403;
    }
  }

  if (typeof fence?.requestRejection === 'function') {
    try {
      const rejection = fence.requestRejection(request);
      if (typeof rejection === 'number') {
        return rejection === 401 ? 401 : 403;
      }
      return undefined;
    } catch {
      return 403;
    }
  }

  return request.headers['sec-fetch-site'] === 'same-origin' ? undefined : 403;
}

const BASE_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  vary: 'sec-fetch-site',
  'x-content-type-options': 'nosniff',
};

function sendJson(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  payload: Record<string, unknown>,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    ...BASE_HEADERS,
    ...extraHeaders,
    'content-length': String(Buffer.byteLength(body, 'utf8')),
  });
  if ((request.method ?? 'GET').toUpperCase() === 'HEAD') {
    response.end();
  } else {
    response.end(body);
  }
}

export function registerWebStatusRoute(
  webServer: WebStatusRouteHost,
  options: RegisterWebStatusOptions,
): () => void {
  const routePath = options.path ?? WEB_STATUS_ROUTE_PATH;
  return webServer.register({
    kind: 'exact',
    path: routePath,
    auth: 'anonymous',
    handler: (request, response) => {
      try {
        const rejection = evaluateGate(resolveConnection(options), request);
        if (rejection !== undefined) {
          sendJson(request, response, rejection, {
            error: rejection === 401 ? 'unauthorized' : 'forbidden',
          });
          return;
        }

        const method = (request.method ?? 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(
            request,
            response,
            405,
            { error: 'method_not_allowed' },
            { allow: 'GET, HEAD' },
          );
          return;
        }

        let payload: BridgeWebStatusPayload;
        try {
          payload = sanitizeWebStatus(options.getStatus());
        } catch {
          sendJson(request, response, 500, { error: 'status_unavailable' });
          return;
        }
        sendJson(request, response, 200, { ...payload });
      } catch {
        try {
          sendJson(request, response, 500, { error: 'status_unavailable' });
        } catch {
          // The HTTP server owns transport errors; never throw across the route.
        }
      }
    },
  });
}
