/**
 * Local IPC protocol over Windows Named Pipe (or Unix domain socket) using
 * NDJSON JSON-RPC framing with constant-time 256-bit bearer token verification
 * and atomic discovery metadata.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { BridgeMethod } from './types.ts';

export const DISCOVERY_VERSION = 1;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024; // 16 MiB

export interface BridgeDiscovery {
  readonly version: typeof DISCOVERY_VERSION;
  readonly pipePath: string;
  readonly token: string;
  readonly pid: number;
  readonly startedAt: number;
  readonly dshHome: string;
}

export interface BridgeRequestFrame {
  readonly id: string;
  readonly token: string;
  readonly method: BridgeMethod;
  readonly params?: unknown;
}

export interface BridgeErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export type BridgeResponseFrame =
  | {
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly id: string;
      readonly ok: false;
      readonly error: BridgeErrorPayload;
    };

export class BridgeRpcError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'BridgeRpcError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim();
  if (configured && configured.length > 0) {
    return path.resolve(expandHome(configured));
  }
  return path.resolve(path.join(os.homedir(), '.dsh'));
}

export function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

export function defaultDiscoveryPath(dshHome: string = resolveDshHome()): string {
  return path.join(dshHome, 'state', 'agy-bridge.json');
}

export function defaultAuditLogPath(dshHome: string = resolveDshHome()): string {
  return path.join(dshHome, 'state', 'agy-bridge-audit.jsonl');
}

export function defaultPipePath(dshHome: string = resolveDshHome()): string {
  const user = (() => {
    try {
      return os.userInfo().username;
    } catch {
      return process.env.USERNAME ?? process.env.USER ?? 'user';
    }
  })();
  const digest = createHash('sha256')
    .update(`${dshHome.toLowerCase()}\0${user.toLowerCase()}`)
    .digest('hex')
    .slice(0, 16);

  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\dsh-agy-bridge-${digest}`;
  }
  return path.join(dshHome, 'state', `agy-bridge-${digest}.sock`);
}

export function generateBridgeToken(): string {
  return randomBytes(32).toString('base64url');
}

export function verifyTokenConstantTime(expected: string, candidate: unknown): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) return false;
  return timingSafeEqual(expectedBuf, candidateBuf);
}

export async function writeDiscoveryAtomic(
  discoveryPath: string,
  info: BridgeDiscovery,
): Promise<void> {
  await withDiscoveryLock(discoveryPath, async () => {
    const dir = path.dirname(discoveryPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tempPath = `${discoveryPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const payload = JSON.stringify(info, null, 2) + '\n';
    try {
      await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
      await rename(tempPath, discoveryPath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  });
}

export async function removeDiscoveryIfOwned(
  discoveryPath: string,
  expectedToken: string,
): Promise<void> {
  try {
    await withDiscoveryLock(discoveryPath, async () => {
      const raw = await readFile(discoveryPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<BridgeDiscovery>;
      if (parsed.token === expectedToken) {
        await unlink(discoveryPath);
      }
    });
  } catch {
    // Ignore missing or already-replaced discovery file.
  }
}

const DISCOVERY_LOCK_STALE_MS = 30_000;
const DISCOVERY_LOCK_TIMEOUT_MS = 5_000;

async function withDiscoveryLock<T>(
  discoveryPath: string,
  action: () => Promise<T>,
): Promise<T> {
  const dir = path.dirname(discoveryPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${discoveryPath}.lock`;
  const deadline = Date.now() + DISCOVERY_LOCK_TIMEOUT_MS;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  for (;;) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const info = await stat(lockPath);
        stale = Date.now() - info.mtimeMs > DISCOVERY_LOCK_STALE_MS;
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw statError;
      }
      if (stale) {
        await unlink(lockPath).catch(() => undefined);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for bridge discovery lock: ${lockPath}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await action();
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
  }
}

export async function readDiscovery(
  discoveryPath: string = defaultDiscoveryPath(),
): Promise<BridgeDiscovery> {
  let raw: string;
  try {
    raw = await readFile(discoveryPath, 'utf8');
  } catch (error) {
    throw new BridgeRpcError(
      'bridge/not-running',
      `DSH bridge discovery file not found at ${discoveryPath}. Make sure \`dsh web\` is running with the dsh-agy-bridge plugin loaded.`,
      { discoveryPath, cause: error instanceof Error ? error.message : String(error) },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BridgeRpcError(
      'bridge/invalid-discovery',
      `Corrupted bridge discovery file at ${discoveryPath}.`,
    );
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as Partial<BridgeDiscovery>).version !== DISCOVERY_VERSION ||
    typeof (parsed as Partial<BridgeDiscovery>).pipePath !== 'string' ||
    typeof (parsed as Partial<BridgeDiscovery>).token !== 'string' ||
    typeof (parsed as Partial<BridgeDiscovery>).pid !== 'number'
  ) {
    throw new BridgeRpcError(
      'bridge/invalid-discovery',
      `Invalid bridge discovery schema at ${discoveryPath}.`,
    );
  }
  return parsed as BridgeDiscovery;
}

/**
 * Reusable NDJSON line-framing helper over a Node net.Socket.
 */
export function attachNdjsonReader(
  socket: net.Socket,
  onLine: (line: string) => void,
  onOverflow: (partialLine?: string) => void,
  maxBytes: number = MAX_FRAME_BYTES,
): void {
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let overflowed = false;

  const overflow = (parts: readonly Buffer[]) => {
    overflowed = true;
    const prefix = Buffer.concat(parts).subarray(0, 4_096).toString('utf8');
    chunks = [];
    bufferedBytes = 0;
    onOverflow(prefix);
  };

  socket.on('data', (chunk: Buffer) => {
    if (overflowed) return;
    let start = 0;
    while (start < chunk.length) {
      const nlIndex = chunk.indexOf(0x0a, start); // '\n'
      if (nlIndex === -1) {
        const tail = chunk.subarray(start);
        bufferedBytes += tail.length;
        if (bufferedBytes > maxBytes) {
          overflow([...chunks, tail]);
          return;
        }
        chunks.push(tail);
        return;
      }

      const part = chunk.subarray(start, nlIndex);
      if (bufferedBytes + part.length > maxBytes) {
        overflow([...chunks, part]);
        return;
      }

      chunks.push(part);
      const lineBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes + part.length);
      chunks = [];
      bufferedBytes = 0;

      const line = lineBuf.toString('utf8').replace(/\r$/, '');
      if (line.length > 0) {
        onLine(line);
      }
      start = nlIndex + 1;
    }
  });
}

export interface BridgeClientOptions {
  readonly discoveryPath?: string;
  readonly connectTimeoutMs?: number;
  readonly callTimeoutMs?: number;
}

function cancelledCallError(method: BridgeMethod): BridgeRpcError {
  return new BridgeRpcError('bridge/cancelled', `Bridge call "${method}" was cancelled.`);
}

function throwIfCallCancelled(signal: AbortSignal | undefined, method: BridgeMethod): void {
  if (signal?.aborted) {
    throw cancelledCallError(method);
  }
}

/**
 * Stateless per-call or reconnecting Named Pipe client used by the stdio MCP proxy.
 * Automatically re-reads discovery on connection failure so restarting `dsh web`
 * recovers transparently on the next tool call.
 */
export class BridgePipeClient {
  private readonly discoveryPath: string;
  private readonly connectTimeoutMs: number;
  private readonly defaultCallTimeoutMs: number;
  private cachedDiscovery: BridgeDiscovery | undefined;

  constructor(options: BridgeClientOptions = {}) {
    this.discoveryPath = options.discoveryPath ?? defaultDiscoveryPath();
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
    this.defaultCallTimeoutMs = options.callTimeoutMs ?? 120_000;
  }

  async call<TResult = unknown>(
    method: BridgeMethod,
    params?: unknown,
    timeoutMs: number = this.defaultCallTimeoutMs,
    signal?: AbortSignal,
  ): Promise<TResult> {
    throwIfCallCancelled(signal, method);
    let discovery = this.cachedDiscovery;
    if (discovery === undefined) {
      try {
        discovery = await readDiscovery(this.discoveryPath);
      } catch (error) {
        throwIfCallCancelled(signal, method);
        throw error;
      }
      throwIfCallCancelled(signal, method);
      this.cachedDiscovery = discovery;
    }

    try {
      return await this.callOnce<TResult>(discovery, method, params, timeoutMs, signal);
    } catch (error) {
      // An explicit cancellation is terminal: never refresh discovery or retry.
      throwIfCallCancelled(signal, method);
      // If connection failed or token rotated after a DSH restart, refresh discovery once and retry.
      if (
        error instanceof BridgeRpcError &&
        (error.code === 'bridge/connect-failed' || error.code === 'bridge/unauthorized')
      ) {
        this.cachedDiscovery = undefined;
        let fresh: BridgeDiscovery;
        try {
          fresh = await readDiscovery(this.discoveryPath);
        } catch (error) {
          throwIfCallCancelled(signal, method);
          throw error;
        }
        throwIfCallCancelled(signal, method);
        this.cachedDiscovery = fresh;
        return await this.callOnce<TResult>(fresh, method, params, timeoutMs, signal);
      }
      throw error;
    }
  }

  private callOnce<TResult>(
    discovery: BridgeDiscovery,
    method: BridgeMethod,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<TResult> {
    throwIfCallCancelled(signal, method);
    return new Promise<TResult>((resolve, reject) => {
      const id = randomUUID();
      let settled = false;
      let connected = false;
      let abortListener: (() => void) | undefined;

      const socket = net.createConnection(discovery.pipePath);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(callTimer);
        if (signal && abortListener) {
          signal.removeEventListener('abort', abortListener);
        }
        socket.destroy();
        fn();
      };

      const connectTimer = setTimeout(() => {
        if (!connected) {
          finish(() =>
            reject(
              new BridgeRpcError(
                'bridge/connect-failed',
                `Timed out connecting to DSH bridge pipe (${discovery.pipePath}). Ensure dsh web is running.`,
              ),
            ),
          );
        }
      }, this.connectTimeoutMs);

      const callTimer = setTimeout(() => {
        finish(() =>
          reject(
            new BridgeRpcError(
              'bridge/timeout',
              `Bridge call "${method}" timed out after ${timeoutMs}ms.`,
            ),
          ),
        );
      }, timeoutMs);

      if (signal) {
        abortListener = () => {
          finish(() => reject(cancelledCallError(method)));
        };
        signal.addEventListener('abort', abortListener, { once: true });
        if (signal.aborted) {
          abortListener();
          return;
        }
      }

      socket.on('connect', () => {
        connected = true;
        clearTimeout(connectTimer);
        const frame: BridgeRequestFrame = {
          id,
          token: discovery.token,
          method,
          ...(params === undefined ? {} : { params }),
        };
        socket.write(JSON.stringify(frame) + '\n', 'utf8');
      });

      attachNdjsonReader(
        socket,
        (line) => {
          let parsed: BridgeResponseFrame;
          try {
            parsed = JSON.parse(line) as BridgeResponseFrame;
          } catch {
            finish(() =>
              reject(
                new BridgeRpcError(
                  'bridge/protocol-error',
                  'Received invalid JSON response from DSH bridge.',
                ),
              ),
            );
            return;
          }
          if (parsed.id !== id) return;
          if (parsed.ok) {
            finish(() => resolve(parsed.result as TResult));
          } else {
            finish(() =>
              reject(
                new BridgeRpcError(
                  parsed.error.code,
                  parsed.error.message,
                  parsed.error.details,
                ),
              ),
            );
          }
        },
        () => {
          finish(() =>
            reject(
              new BridgeRpcError(
                'bridge/frame-overflow',
                `Response from DSH bridge exceeded ${MAX_FRAME_BYTES} bytes.`,
              ),
            ),
          );
        },
      );

      socket.on('error', (err: NodeJS.ErrnoException) => {
        const code = connected ? 'bridge/transport-error' : 'bridge/connect-failed';
        finish(() =>
          reject(
            new BridgeRpcError(
              code,
              `DSH bridge pipe error (${err.code ?? 'UNKNOWN'}): ${err.message}`,
              { errno: err.code, pipePath: discovery.pipePath },
            ),
          ),
        );
      });

      socket.on('close', () => {
        if (!settled) {
          finish(() =>
            reject(
              new BridgeRpcError(
                connected ? 'bridge/closed' : 'bridge/connect-failed',
                'DSH bridge connection closed before a response was received.',
              ),
            ),
          );
        }
      });
    });
  }
}
