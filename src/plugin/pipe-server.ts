/**
 * Named Pipe (Windows) / Unix socket IPC server running inside the DSH host process.
 *
 * Security properties:
 * - Zero TCP ports opened.
 * - Constant-time 256-bit random bearer token verified on EVERY frame.
 * - Optional append-only local JSONL audit log (with bridge token scrubbed).
 */

import { appendFile, mkdir, unlink } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  attachNdjsonReader,
  BridgeRpcError,
  defaultAuditLogPath,
  defaultDiscoveryPath,
  defaultPipePath,
  DISCOVERY_VERSION,
  generateBridgeToken,
  MAX_FRAME_BYTES,
  removeDiscoveryIfOwned,
  resolveDshHome,
  verifyTokenConstantTime,
  writeDiscoveryAtomic,
  type BridgeDiscovery,
  type BridgeRequestFrame,
  type BridgeResponseFrame,
} from '../shared/protocol.ts';
import type { BridgeTokenScrubber } from '../shared/redact.ts';
import type { BridgeMethod } from '../shared/types.ts';

export const DEFAULT_UNAUTHORIZED_AUDIT_LIMIT = 20;
export const DEFAULT_UNAUTHORIZED_AUDIT_WINDOW_MS = 60_000;

export type BridgeRpcDispatch = (
  method: BridgeMethod,
  params: unknown,
  signal: AbortSignal,
) => Promise<unknown>;

export interface BridgeServerStatusSnapshot {
  readonly activeRequests: number;
  readonly lastActivityAt: number | null;
  readonly lastError: string | null;
}

export interface ExternalAuditOptions {
  readonly dshHome?: string;
  readonly auditLogPath?: string;
  readonly scrubber?: BridgeTokenScrubber;
}

export interface BridgePipeServerOptions {
  readonly dshHome?: string;
  readonly pipePath?: string;
  readonly discoveryPath?: string;
  readonly auditLogPath?: string;
  readonly auditLog?: boolean;
  /** Maximum unauthorized audit lines persisted per sliding window (default 20). */
  readonly unauthorizedLogLimit?: number;
  /** Sliding window in milliseconds for unauthorized audit lines (default 60 s). */
  readonly unauthorizedLogWindowMs?: number;
  readonly scrubber: BridgeTokenScrubber;
  readonly dispatch: BridgeRpcDispatch;
  readonly logger?: { info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void };
}

export class BridgePipeServer {
  readonly dshHome: string;
  readonly pipePath: string;
  readonly discoveryPath: string;
  readonly auditLogPath: string;
  readonly token: string;
  private readonly auditEnabled: boolean;
  private readonly scrubber: BridgeTokenScrubber;
  private readonly dispatch: BridgeRpcDispatch;
  private readonly logger: BridgePipeServerOptions['logger'];
  private readonly unauthorizedLogLimit: number;
  private readonly unauthorizedLogWindowMs: number;
  private readonly unauthorizedLogTimes: number[] = [];
  private suppressedUnauthorizedCount = 0;
  private activeRequests = 0;
  private lastActivityAt: number | null = null;
  private lastError: string | null = null;
  private server: net.Server | undefined;
  private unregisterToken: (() => void) | undefined;
  private readonly sockets = new Set<net.Socket>();
  private closed = false;

  constructor(options: BridgePipeServerOptions) {
    this.dshHome = options.dshHome ?? resolveDshHome();
    this.pipePath = options.pipePath ?? defaultPipePath(this.dshHome);
    this.discoveryPath = options.discoveryPath ?? defaultDiscoveryPath(this.dshHome);
    this.auditLogPath = options.auditLogPath ?? defaultAuditLogPath(this.dshHome);
    this.auditEnabled = options.auditLog ?? true;
    this.scrubber = options.scrubber;
    this.dispatch = options.dispatch;
    this.logger = options.logger;
    this.unauthorizedLogLimit = normalizePositiveInteger(
      options.unauthorizedLogLimit,
      DEFAULT_UNAUTHORIZED_AUDIT_LIMIT,
    );
    this.unauthorizedLogWindowMs = normalizePositiveInteger(
      options.unauthorizedLogWindowMs,
      DEFAULT_UNAUTHORIZED_AUDIT_WINDOW_MS,
    );
    this.token = generateBridgeToken();
  }

  getStatusSnapshot(): BridgeServerStatusSnapshot {
    return {
      activeRequests: this.activeRequests,
      lastActivityAt: this.lastActivityAt,
      lastError: this.lastError,
    };
  }

  async recordExternalAudit(record: Record<string, unknown>): Promise<void> {
    if (!this.auditEnabled) return;
    await this.writeAudit({ time: Date.now(), ...record });
  }

  async start(): Promise<BridgeDiscovery> {
    this.unregisterToken = this.scrubber.register(this.token);
    let server: net.Server | undefined;
    try {
      if (process.platform !== 'win32') {
        await mkdir(path.dirname(this.pipePath), { recursive: true, mode: 0o700 });
        await unlink(this.pipePath).catch(() => undefined);
      }

      server = net.createServer((socket) => {
        this.handleConnection(socket);
      });
      this.server = server;

      const listeningServer = server;
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          listeningServer.off('listening', onListen);
          reject(err);
        };
        const onListen = () => {
          listeningServer.off('error', onError);
          resolve();
        };
        listeningServer.once('error', onError);
        listeningServer.once('listening', onListen);
        listeningServer.listen(this.pipePath);
      });

      server.on('error', (err) => {
        this.logger?.error('[dsh-agy-bridge] pipe server error:', err);
      });

      const discovery: BridgeDiscovery = {
        version: DISCOVERY_VERSION,
        pipePath: this.pipePath,
        token: this.token,
        pid: process.pid,
        startedAt: Date.now(),
        dshHome: this.dshHome,
      };

      await writeDiscoveryAtomic(this.discoveryPath, discovery);
      this.logger?.info(`[dsh-agy-bridge] listening on ${this.pipePath} (discovery: ${this.discoveryPath})`);
      return discovery;
    } catch (error) {
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      if (server) {
        const failingServer = server;
        if (failingServer.listening) {
          await new Promise<void>((resolve) => failingServer.close(() => resolve()));
        }
      }
      this.server = undefined;
      await removeDiscoveryIfOwned(this.discoveryPath, this.token).catch(() => undefined);
      if (process.platform !== 'win32') {
        await unlink(this.pipePath).catch(() => undefined);
      }
      this.unregisterToken?.();
      this.unregisterToken = undefined;
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();

    const srv = this.server;
    this.server = undefined;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    await removeDiscoveryIfOwned(this.discoveryPath, this.token);
    if (process.platform !== 'win32') {
      await unlink(this.pipePath).catch(() => undefined);
    }
    this.unregisterToken?.();
    this.unregisterToken = undefined;
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => {
      this.sockets.delete(socket);
    });
    socket.on('error', () => {
      this.sockets.delete(socket);
    });

    const sendFrame = (frame: BridgeResponseFrame, afterWrite?: () => void) => {
      if (socket.destroyed || !socket.writable) {
        afterWrite?.();
        return;
      }
      const clean = this.scrubber.scrubValue(frame);
      let encoded = JSON.stringify(clean) + '\n';
      if (Buffer.byteLength(encoded, 'utf8') > MAX_FRAME_BYTES) {
        const fallback: BridgeResponseFrame = {
          id: frame.id,
          ok: false,
          error: {
            code: 'bridge/response-too-large',
            message: `Bridge response exceeded maximum frame size of ${MAX_FRAME_BYTES} bytes. Narrow the request or use a smaller limit.`,
          },
        };
        encoded = JSON.stringify(this.scrubber.scrubValue(fallback)) + '\n';
      }
      if (afterWrite) socket.write(encoded, 'utf8', afterWrite);
      else socket.write(encoded, 'utf8');
    };

    attachNdjsonReader(
      socket,
      (line) => {
        void this.handleLine(line, socket, sendFrame);
      },
      (partialLine) => {
        const id = extractRequestId(partialLine);
        this.noteError('bridge/frame-overflow');
        sendFrame({
          id,
          ok: false,
          error: {
            code: 'bridge/frame-overflow',
            message: `Request exceeded maximum size of ${MAX_FRAME_BYTES} bytes.`,
          },
        }, () => socket.destroy());
      },
    );
  }

  private async handleLine(
    line: string,
    socket: net.Socket,
    sendFrame: (frame: BridgeResponseFrame, afterWrite?: () => void) => void,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.noteError('bridge/bad-json');
      sendFrame({
        id: 'unknown',
        ok: false,
        error: { code: 'bridge/bad-json', message: 'Invalid JSON frame.' },
      });
      return;
    }

    const req = parsed as Partial<BridgeRequestFrame>;
    const id = typeof req?.id === 'string' && req.id.length > 0 ? req.id : 'unknown';

    if (!verifyTokenConstantTime(this.token, req?.token)) {
      this.noteError('bridge/unauthorized');
      if (this.auditEnabled) {
        const now = Date.now();
        if (this.allowUnauthorizedAudit(now)) {
          await this.writeAudit({
            time: now,
            method: typeof req?.method === 'string' ? req.method : 'unknown',
            ok: false,
            code: 'bridge/unauthorized',
          });
        } else {
          this.suppressedUnauthorizedCount += 1;
        }
      }
      sendFrame({
        id,
        ok: false,
        error: { code: 'bridge/unauthorized', message: 'Invalid or missing bridge bearer token.' },
      });
      return;
    }

    if (typeof req.method !== 'string' || req.method.length === 0) {
      this.noteError('bridge/bad-request');
      sendFrame({
        id,
        ok: false,
        error: { code: 'bridge/bad-request', message: 'Missing RPC method name.' },
      });
      return;
    }

    const startedAt = Date.now();
    this.lastActivityAt = startedAt;
    const controller = new AbortController();
    const onSocketClose = () => {
      if (!controller.signal.aborted) {
        controller.abort(new BridgeRpcError('bridge/cancelled', 'Bridge request was cancelled.'));
      }
    };
    if (socket.destroyed) onSocketClose();
    else socket.once('close', onSocketClose);
    this.activeRequests += 1;
    try {
      if (controller.signal.aborted) {
        throw cancellationErrorFromSignal(controller.signal);
      }
      const result = await this.dispatch(req.method as BridgeMethod, req.params, controller.signal);
      if (controller.signal.aborted) {
        throw cancellationErrorFromSignal(controller.signal);
      }
      const invokeAudit =
        req.method === 'dsh_invoke' ? classifyInvokeSuccess(req.params, result) : undefined;
      const agyRegisterAudit =
        req.method === 'agy_register_endpoint' ? extractAgyRegisterAudit(result) : undefined;
      await this.writeAudit({
        time: startedAt,
        durationMs: Date.now() - startedAt,
        method: req.method,
        sessionId: extractSessionIdForAudit(req.params),
        ok: invokeAudit === undefined ? true : invokeAudit.invokeOutcome === 'ok',
        ...(invokeAudit ?? {}),
        ...(agyRegisterAudit ?? {}),
      });
      sendFrame({ id, ok: true, result });
    } catch (error) {
      const normalized = controller.signal.aborted
        ? normalizeCancellation(error, controller.signal.reason)
        : normalizeRpcError(error);
      this.noteError(normalized.code);
      const invokeAudit =
        req.method === 'dsh_invoke'
          ? classifyInvokeThrown(req.params, normalized.code)
          : undefined;
      await this.writeAudit({
        time: startedAt,
        durationMs: Date.now() - startedAt,
        method: req.method,
        sessionId: extractSessionIdForAudit(req.params),
        ok: false,
        code: normalized.code,
        message: normalized.message,
        ...(invokeAudit ?? {}),
      });
      sendFrame({ id, ok: false, error: normalized });
    } finally {
      socket.off('close', onSocketClose);
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      this.lastActivityAt = Date.now();
    }
  }

  private async writeAudit(record: Record<string, unknown>): Promise<void> {
    if (!this.auditEnabled) return;
    let auditRecord = record;
    if (this.suppressedUnauthorizedCount > 0) {
      auditRecord = {
        ...record,
        suppressedUnauthorizedCount: this.suppressedUnauthorizedCount,
      };
      this.suppressedUnauthorizedCount = 0;
    }
    try {
      await appendAuditLine(this.auditLogPath, auditRecord, this.scrubber);
    } catch {
      // Never fail a live RPC because of audit-log disk IO.
    }
  }

  private allowUnauthorizedAudit(now: number): boolean {
    const cutoff = now - this.unauthorizedLogWindowMs;
    while (
      this.unauthorizedLogTimes.length > 0 &&
      this.unauthorizedLogTimes[0]! <= cutoff
    ) {
      this.unauthorizedLogTimes.shift();
    }
    if (this.unauthorizedLogTimes.length >= this.unauthorizedLogLimit) {
      return false;
    }
    this.unauthorizedLogTimes.push(now);
    return true;
  }

  private noteError(code: string): void {
    this.lastError = safeMetricErrorCode(code);
  }
}

async function appendAuditLine(
  auditLogPath: string,
  record: Record<string, unknown>,
  scrubber?: BridgeTokenScrubber,
): Promise<void> {
  await mkdir(path.dirname(auditLogPath), { recursive: true, mode: 0o700 });
  const clean = scrubber ? scrubber.scrubValue(record) : record;
  await appendFile(auditLogPath, JSON.stringify(clean) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

/**
 * Append one coordinator-owned audit record (for example an `agy_*` tool
 * action) to the bridge audit log without depending on a live pipe server.
 * Audit IO failures are swallowed so callers never fail user work.
 */
export async function recordExternalAudit(
  record: Record<string, unknown>,
  options: ExternalAuditOptions = {},
): Promise<void> {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return;
  try {
    const auditLogPath =
      options.auditLogPath ??
      (options.dshHome === undefined
        ? defaultAuditLogPath()
        : defaultAuditLogPath(options.dshHome));
    await appendAuditLine(auditLogPath, record, options.scrubber);
  } catch {
    // External audit logging is best-effort and must never break a tool call.
  }
}

function extractSessionIdForAudit(params: unknown): string | undefined {
  if (typeof params === 'object' && params !== null && !Array.isArray(params)) {
    const sid = (params as Record<string, unknown>).sessionId;
    if (typeof sid === 'string' && sid.length > 0) return sid;
  }
  return undefined;
}

function extractRequestId(partialLine: string | undefined): string {
  if (!partialLine) return 'unknown';
  const match = partialLine.match(/"id"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (!match?.[1]) return 'unknown';
  try {
    const parsed = JSON.parse(`"${match[1]}"`) as unknown;
    return typeof parsed === 'string' && parsed.length > 0 ? parsed : 'unknown';
  } catch {
    return 'unknown';
  }
}

function normalizeRpcError(error: unknown): {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
} {
  if (error instanceof BridgeRpcError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  if (error instanceof Error) {
    const anyErr = error as Error & { code?: unknown; details?: unknown };
    return {
      code: typeof anyErr.code === 'string' && anyErr.code.length > 0 ? anyErr.code : 'dsh/error',
      message: error.message,
      ...(anyErr.details === undefined ? {} : { details: anyErr.details }),
    };
  }
  return {
    code: 'dsh/error',
    message: String(error),
  };
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.floor(value));
}

function safeMetricErrorCode(code: string): string {
  const trimmed = code.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 120 ||
    !/^[A-Za-z0-9_.:/-]+$/.test(trimmed) ||
    /^[A-Za-z]:\//.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.includes('..')
  ) {
    return 'dsh/error';
  }
  return trimmed;
}

function cancellationErrorFromSignal(signal: AbortSignal): BridgeRpcError {
  const reason = signal.reason;
  if (reason instanceof BridgeRpcError && reason.code === 'bridge/cancelled') return reason;
  return new BridgeRpcError('bridge/cancelled', 'Bridge request was cancelled.');
}

function normalizeCancellation(error: unknown, reason: unknown): {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
} {
  if (error instanceof BridgeRpcError && error.code === 'bridge/cancelled') {
    return normalizeRpcError(error);
  }
  if (reason instanceof BridgeRpcError && reason.code === 'bridge/cancelled') {
    return normalizeRpcError(reason);
  }
  return {
    code: 'bridge/cancelled',
    message: 'Bridge request was cancelled.',
  };
}

type InvokeAuditOutcome = 'ok' | 'tool_error' | 'guard_denied' | 'blocked';

interface InvokeAuditFields {
  readonly invokeKind?: 'tool' | 'command';
  readonly target?: string;
  readonly invokeOutcome: InvokeAuditOutcome;
  readonly invokeErrorCode?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanAuditLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 96);
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractAgyRegisterAudit(result: unknown): Record<string, unknown> | undefined {
  if (!isRecord(result)) return undefined;
  const lsAddress = cleanAuditLabel(result.agyLsAddress);
  return {
    agyReverseConnected: result.agyReverseConnected === true,
    ...(lsAddress === undefined ? {} : { agyLsAddress: lsAddress }),
  };
}

function extractInvokeIdentity(params: unknown): Pick<InvokeAuditFields, 'invokeKind' | 'target'> {
  if (!isRecord(params)) return {};
  const kind = params.kind === 'tool' || params.kind === 'command' ? params.kind : undefined;
  if (kind === undefined) return {};
  let target: string | undefined;
  if (kind === 'tool') {
    target = cleanAuditLabel(params.toolName);
  } else if (typeof params.commandLine === 'string') {
    const token = params.commandLine.trim().replace(/^\/+/, '').split(/\s+/)[0];
    if (token) target = cleanAuditLabel(`/${token}`);
  }
  return {
    invokeKind: kind,
    ...(target === undefined ? {} : { target }),
  };
}

function readInvokeErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const info = isRecord(error.info) ? error.info : undefined;
  const candidates = [info?.code, error.code];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim().slice(0, 120);
    }
  }
  return undefined;
}

/**
 * Derive only bounded, non-argument audit metadata from a resolved `dsh_invoke`
 * response. Raw tool arguments and result bodies never enter the audit log.
 */
function classifyInvokeSuccess(params: unknown, result: unknown): InvokeAuditFields {
  const identity = extractInvokeIdentity(params);
  if (!isRecord(result)) return { ...identity, invokeOutcome: 'ok' };

  if (result.isError === true) {
    const error = isRecord(result.error) ? result.error : undefined;
    const info = error && isRecord(error.info) ? error.info : undefined;
    const errorCode =
      readInvokeErrorCode(error) ??
      (typeof result.code === 'string' && result.code.trim().length > 0
        ? result.code.trim().slice(0, 120)
        : undefined);
    const guardDenied =
      info?.name === 'BridgeSecurityGuardError' ||
      (errorCode !== undefined && errorCode.startsWith('BRIDGE_'));
    return {
      ...identity,
      invokeOutcome: guardDenied ? 'guard_denied' : 'tool_error',
      ...(errorCode === undefined ? {} : { invokeErrorCode: errorCode }),
    };
  }

  if (
    result.kind === 'command' &&
    isRecord(result.result) &&
    result.result.kind === 'error'
  ) {
    return { ...identity, invokeOutcome: 'tool_error' };
  }
  return { ...identity, invokeOutcome: 'ok' };
}

function classifyInvokeThrown(params: unknown, errorCode: string): InvokeAuditFields {
  const identity = extractInvokeIdentity(params);
  const outcome: InvokeAuditOutcome = errorCode.startsWith('BRIDGE_')
    ? 'guard_denied'
    : errorCode.startsWith('security/')
      ? 'blocked'
      : 'tool_error';
  return {
    ...identity,
    invokeOutcome: outcome,
    invokeErrorCode: errorCode,
  };
}
