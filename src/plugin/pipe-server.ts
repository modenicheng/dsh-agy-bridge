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

export type BridgeRpcDispatch = (method: BridgeMethod, params: unknown) => Promise<unknown>;

export interface BridgePipeServerOptions {
  readonly dshHome?: string;
  readonly pipePath?: string;
  readonly discoveryPath?: string;
  readonly auditLogPath?: string;
  readonly auditLog?: boolean;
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
    this.token = generateBridgeToken();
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
        void this.handleLine(line, sendFrame);
      },
      (partialLine) => {
        const id = extractRequestId(partialLine);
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
    sendFrame: (frame: BridgeResponseFrame, afterWrite?: () => void) => void,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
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
      await this.writeAudit({
        time: Date.now(),
        method: typeof req?.method === 'string' ? req.method : 'unknown',
        ok: false,
        code: 'bridge/unauthorized',
      });
      sendFrame({
        id,
        ok: false,
        error: { code: 'bridge/unauthorized', message: 'Invalid or missing bridge bearer token.' },
      });
      return;
    }

    if (typeof req.method !== 'string' || req.method.length === 0) {
      sendFrame({
        id,
        ok: false,
        error: { code: 'bridge/bad-request', message: 'Missing RPC method name.' },
      });
      return;
    }

    const startedAt = Date.now();
    try {
      const result = await this.dispatch(req.method as BridgeMethod, req.params);
      await this.writeAudit({
        time: startedAt,
        durationMs: Date.now() - startedAt,
        method: req.method,
        sessionId: extractSessionIdForAudit(req.params),
        ok: true,
      });
      sendFrame({ id, ok: true, result });
    } catch (error) {
      const normalized = normalizeRpcError(error);
      await this.writeAudit({
        time: startedAt,
        durationMs: Date.now() - startedAt,
        method: req.method,
        sessionId: extractSessionIdForAudit(req.params),
        ok: false,
        code: normalized.code,
        message: normalized.message,
      });
      sendFrame({ id, ok: false, error: normalized });
    }
  }

  private async writeAudit(record: Record<string, unknown>): Promise<void> {
    if (!this.auditEnabled) return;
    try {
      await mkdir(path.dirname(this.auditLogPath), { recursive: true, mode: 0o700 });
      const clean = this.scrubber.scrubValue(record);
      await appendFile(this.auditLogPath, JSON.stringify(clean) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {
      // Never fail a live RPC because of audit-log disk IO.
    }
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
