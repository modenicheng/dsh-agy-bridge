#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio proxy server for `dsh-agy-bridge`.
 *
 * Bridges Antigravity's MCP stdio transport directly to the running DSH host
 * process over a per-user Windows Named Pipe (zero TCP ports opened).
 */

import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { buildAgyRegisterParamsFromEnv } from '../cli/agy-register.ts';
import { BridgePipeClient, BridgeRpcError, MAX_FRAME_BYTES } from '../shared/protocol.ts';
import type { BridgeMethod } from '../shared/types.ts';
import { BRIDGE_VERSION } from '../shared/version.ts';
import { ALLOWED_MCP_TOOL_NAMES, MCP_TOOLS } from './tools.ts';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

export interface BridgeCaller {
  call<T = unknown>(
    method: BridgeMethod,
    params?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T>;
}

export class McpStdioServer {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly client: BridgeCaller;
  private readonly errLog: (line: string) => void;
  private buffer = '';
  private droppingOversizedFrame = false;
  private readonly inFlight = new Map<
    string,
    { readonly controller: AbortController }
  >();

  constructor(
    input: Readable,
    output: Writable,
    client: BridgeCaller,
    errLog: (line: string) => void = (msg) => process.stderr.write(`${msg}\n`),
  ) {
    this.input = input;
    this.output = output;
    this.client = client;
    this.errLog = errLog;
  }

  start(): void {
    this.input.setEncoding('utf8');
    this.input.on('data', (chunk: string) => {
      this.consumeText(chunk);
    });
    const abortAll = () => {
      this.abortAllRequests(new BridgeRpcError('bridge/cancelled', 'MCP transport closed.'));
    };
    this.input.on('end', abortAll);
    this.input.on('close', abortAll);
    this.input.on('error', (err) => {
      this.errLog(`[dsh-agy-mcp] stdin error: ${err.message}`);
    });
  }

  private consumeText(chunk: string): void {
    let remaining = chunk;
    if (this.droppingOversizedFrame) {
      const newline = remaining.indexOf('\n');
      if (newline === -1) return;
      this.droppingOversizedFrame = false;
      remaining = remaining.slice(newline + 1);
    }
    this.buffer += remaining;
    while (true) {
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) break;
      const rawLine = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (rawLine.trim().length === 0) continue;
      if (Buffer.byteLength(rawLine, 'utf8') > MAX_FRAME_BYTES) {
        this.send({
          id: null,
          error: {
            code: -32600,
            message: `Invalid Request: frame exceeds ${MAX_FRAME_BYTES} bytes.`,
          },
        });
        continue;
      }
      void this.handleLine(rawLine.replace(/\r$/, ''));
    }
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_FRAME_BYTES) {
      this.buffer = '';
      this.droppingOversizedFrame = true;
      this.send({
        id: null,
        error: {
          code: -32600,
          message: `Invalid Request: frame exceeds ${MAX_FRAME_BYTES} bytes.`,
        },
      });
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.output.writable) return;
    this.output.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
  }

  private async handleLine(line: string): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.send({
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON.' },
      });
      return;
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      this.send({
        id: null,
        error: { code: -32600, message: 'Invalid Request: frame must be a JSON object.' },
      });
      return;
    }
    const msg = raw as JsonRpcRequest;

    const isNotification = msg.id === undefined;
    const method = msg.method;
    if (typeof method !== 'string') {
      if (!isNotification) {
        this.send({
          id: msg.id ?? null,
          error: { code: -32600, message: 'Invalid Request: missing method.' },
        });
      }
      return;
    }

    // Notifications require no response.
    if (method === 'notifications/cancelled') {
      this.cancelRequest(msg.params?.requestId);
      return;
    }
    if (isNotification) {
      return;
    }

    const id = msg.id!;
    const requestKey = this.requestKey(id);
    const controller = new AbortController();
    this.inFlight.set(requestKey, { controller });
    try {
      const result = await this.dispatch(method, msg.params, controller.signal);
      if (controller.signal.aborted) return;
      this.send({ id, result });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof McpProtocolError) {
        this.send({
          id,
          error: { code: error.code, message: error.message },
        });
      } else {
        this.send({
          id,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    } finally {
      if (this.inFlight.get(requestKey)?.controller === controller) {
        this.inFlight.delete(requestKey);
      }
    }
  }

  private requestKey(id: string | number | null): string {
    return `${typeof id}:${String(id)}`;
  }

  private cancelRequest(requestId: unknown): void {
    if (typeof requestId !== 'string' && typeof requestId !== 'number' && requestId !== null) {
      return;
    }
    const key = this.requestKey(requestId);
    const entry = this.inFlight.get(key);
    if (!entry) return;
    this.inFlight.delete(key);
    entry.controller.abort(
      new BridgeRpcError('bridge/cancelled', 'Request cancelled by MCP client.'),
    );
  }

  private abortAllRequests(reason: Error): void {
    const entries = [...this.inFlight.values()];
    this.inFlight.clear();
    for (const entry of entries) {
      if (!entry.controller.signal.aborted) entry.controller.abort(reason);
    }
  }

  private async dispatch(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
        return {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'dsh-agy-bridge',
            version: BRIDGE_VERSION,
          },
        };
      }

      case 'ping':
        return {};

      case 'tools/list':
        return { tools: MCP_TOOLS };

      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (typeof toolName !== 'string' || !ALLOWED_MCP_TOOL_NAMES.has(toolName)) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  error: 'mcp/unknown-tool',
                  message: `Unknown tool "${String(toolName)}". Call tools/list to inspect available DSH tools.`,
                }),
              },
            ],
          };
        }

        // Compute transport timeout generously above any user-requested wait/invoke timeout.
        const requestedTimeout =
          typeof (toolArgs as Record<string, unknown>)?.timeoutMs === 'number'
            ? ((toolArgs as Record<string, unknown>).timeoutMs as number)
            : 60_000;
        const pipeTimeoutMs = Math.min(Math.max(requestedTimeout + 15_000, 30_000), 330_000);

        try {
          const result = await this.client.call(
            toolName as BridgeMethod,
            toolArgs,
            pipeTimeoutMs,
            signal,
          );
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(result),
              },
            ],
          };
        } catch (error) {
          const payload =
            error instanceof BridgeRpcError
              ? {
                  error: error.code,
                  message: error.message,
                  ...(error.details === undefined ? {} : { details: error.details }),
                }
              : {
                  error: 'bridge/call-failed',
                  message: error instanceof Error ? error.message : String(error),
                };
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(payload) }],
          };
        }
      }

      default:
        throw new McpProtocolError(-32601, `Method not found: ${method}`);
    }
  }
}

class McpProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Best-effort startup registration of AGY reverse endpoint from process env.
 * Never throws or blocks MCP stdio initialization when DSH or AGY env is absent.
 */
export async function registerAgyEndpointFromEnvBestEffort(
  client: BridgeCaller,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 1_500,
): Promise<boolean> {
  const params = buildAgyRegisterParamsFromEnv(env);
  if (params === undefined) return false;
  try {
    await client.call('agy_register_endpoint', params, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const discoveryPath = process.env.DSH_AGY_BRIDGE_DISCOVERY?.trim() || undefined;
  const client = new BridgePipeClient(
    discoveryPath === undefined ? {} : { discoveryPath },
  );
  const server = new McpStdioServer(process.stdin, process.stdout, client);
  server.start();
  void registerAgyEndpointFromEnvBestEffort(client).catch(() => undefined);
}
