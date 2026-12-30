import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { McpStdioServer, registerAgyEndpointFromEnvBestEffort } from '../src/mcp-proxy/index.ts';
import { createBridgeHandlers } from '../src/plugin/handlers.ts';
import { BridgePipeServer, recordExternalAudit } from '../src/plugin/pipe-server.ts';
import type { DshContext } from '../src/plugin/dsh-types.ts';
import {
  registerWebStatusRoute,
  WEB_STATUS_ROUTE_PATH,
  type RegisterWebStatusOptions,
  type WebStatusRouteHost,
} from '../src/plugin/web-status.ts';
import {
  BridgePipeClient,
  BridgeRpcError,
  readDiscovery,
} from '../src/shared/protocol.ts';
import { BridgeTokenScrubber } from '../src/shared/redact.ts';
import { BRIDGE_VERSION, readPackageVersion } from '../src/shared/version.ts';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withTempDir<T>(prefix: string, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makePipePath(dir: string, label: string): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\dsh-agy-eng-${label}-${randomUUID().slice(0, 8)}`
    : path.join(dir, `${label}.sock`);
}

async function waitFor(
  condition: () => boolean,
  message: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${message}`);
}

async function readAuditLines(auditLogPath: string): Promise<Record<string, unknown>[]> {
  let raw: string;
  try {
    raw = await readFile(auditLogPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function sendRawFrame(
  pipePath: string,
  frame: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipePath, () => {
      socket.write(JSON.stringify(frame) + '\n');
    });
    let buffer = '';
    let settled = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      settled = true;
      const line = buffer.slice(0, newline);
      socket.destroy();
      try {
        resolve(JSON.parse(line) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    socket.on('error', (error) => {
      if (!settled) reject(error);
    });
    socket.once('close', () => {
      if (!settled) reject(new Error('socket closed before a reply arrived'));
    });
  });
}

async function sendUnauthorized(pipePath: string): Promise<void> {
  const reply = await sendRawFrame(pipePath, {
    id: randomUUID(),
    token: 'wrong-token',
    method: 'bridge_ping',
  });
  assert.equal(reply.ok, false);
  assert.equal((reply.error as { code?: string }).code, 'bridge/unauthorized');
}

function attachOutputCollector(stream: PassThrough): Record<string, unknown>[] {
  const responses: Record<string, unknown>[] = [];
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    while (true) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) responses.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  return responses;
}

interface DeferredCall {
  readonly method: string;
  readonly params: unknown;
  readonly timeoutMs: number | undefined;
  readonly signal: AbortSignal | undefined;
}

function createDeferredBridgeCaller(): {
  caller: {
    call<T>(method: string, params?: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T>;
  };
  calls: DeferredCall[];
} {
  const calls: DeferredCall[] = [];
  const caller = {
    call<T>(
      method: string,
      params?: unknown,
      timeoutMs?: number,
      signal?: AbortSignal,
    ): Promise<T> {
      return new Promise<T>((_resolve, reject) => {
        calls.push({ method, params, timeoutMs, signal });
        if (!signal) return;
        const fail = () => {
          reject(new BridgeRpcError('bridge/cancelled', 'cancelled in test'));
        };
        if (signal.aborted) {
          fail();
          return;
        }
        signal.addEventListener('abort', fail, { once: true });
      });
    },
  };
  return { caller, calls };
}

type RouteHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  peer?: unknown,
) => void | Promise<void>;

interface CapturedRoute {
  readonly kind: string;
  readonly path: string;
  readonly auth: string;
  readonly handler: RouteHandler;
}

function registerStatusRouteForTest(options: RegisterWebStatusOptions): CapturedRoute {
  let captured: CapturedRoute | undefined;
  const host = {
    register(route: CapturedRoute) {
      captured = route;
      return () => {};
    },
  } as unknown as WebStatusRouteHost;
  const dispose = registerWebStatusRoute(host, options);
  assert.equal(typeof dispose, 'function');
  assert.ok(captured, 'status route must be registered');
  return captured;
}

interface RouteResult {
  readonly status: number;
  readonly headers: Record<string, unknown>;
  readonly body: string;
}

async function invokeStatusRoute(
  handler: RouteHandler,
  init: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly url?: string;
  } = {},
): Promise<RouteResult> {
  let status = 0;
  let headers: Record<string, unknown> = {};
  let body = '';
  const response = {
    writeHead(code: number, nextHeaders?: Record<string, unknown>) {
      status = code;
      headers = nextHeaders ?? {};
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) body += typeof chunk === 'string' ? chunk : String(chunk);
      return this;
    },
  } as unknown as ServerResponse;
  const request = {
    method: init.method ?? 'GET',
    url: init.url ?? WEB_STATUS_ROUTE_PATH,
    headers: init.headers ?? {},
  } as unknown as IncomingMessage;
  await Promise.resolve(handler(request, response));
  return { status, headers, body };
}

test('BRIDGE_VERSION reads package.json and stays synced with agy-plugin/plugin.json, MCP serverInfo, and bridge_ping', async () => {
  const pkg = JSON.parse(
    await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  ) as { version: string };
  const pluginManifest = JSON.parse(
    await readFile(path.join(REPO_ROOT, 'agy-plugin', 'plugin.json'), 'utf8'),
  ) as { version: string };
  assert.equal(readPackageVersion(), pkg.version);
  assert.equal(BRIDGE_VERSION, pkg.version);
  assert.equal(pluginManifest.version, pkg.version);

  const pingDispatch = createBridgeHandlers(
    { agents: { list: () => [] } } as unknown as DshContext,
    undefined,
    path.join(REPO_ROOT, '.tmp-dsh-home'),
  );
  const ping = (await pingDispatch('bridge_ping', undefined)) as Record<string, unknown>;
  assert.equal(ping.ok, true);
  assert.equal(ping.version, BRIDGE_VERSION);

  const input = new PassThrough();
  const output = new PassThrough();
  const responses = attachOutputCollector(output);
  const mcp = new McpStdioServer(input, output, { call: async <T>() => ({}) as T }, () => {});
  mcp.start();

  input.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    }) + '\n',
  );
  await waitFor(() => responses.length === 1, 'MCP initialize response');
  const initResult = responses[0]!.result as {
    serverInfo: { name: string; version: string };
  };
  assert.deepEqual(initResult.serverInfo, {
    name: 'dsh-agy-bridge',
    version: BRIDGE_VERSION,
  });
});

test('BridgePipeClient abort rejects bridge/cancelled, reaches the handler signal, and never retries', async () => {
  await withTempDir('dsh-agy-eng-cancel-', async (dir) => {
    const discoveryPath = path.join(dir, 'agy-bridge.json');
    const pipePath = makePipePath(dir, 'cancel');

    let downstreamSignal: AbortSignal | undefined;
    let downstreamAborted = false;
    let resolveWaitStarted!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      resolveWaitStarted = resolve;
    });

    const ctx = {
      sessions: { get: () => undefined },
      agents: { get: () => undefined, list: () => [] },
      sessionController: {
        resolveAgent: async () => ({ error: new Error('not found') }),
        wait: async (_request: unknown, signal: AbortSignal) => {
          downstreamSignal = signal;
          resolveWaitStarted();
          return await new Promise<never>((_resolve, reject) => {
            const fail = () => {
              downstreamAborted = true;
              reject(signal.reason ?? new BridgeRpcError('bridge/cancelled', 'cancelled'));
            };
            if (signal.aborted) {
              fail();
              return;
            }
            signal.addEventListener('abort', fail, { once: true });
          });
        },
      },
    } as unknown as DshContext;

    const handlerDispatch = createBridgeHandlers(ctx, undefined, dir);
    let dispatchCalls = 0;
    const server = new BridgePipeServer({
      dshHome: dir,
      pipePath,
      discoveryPath,
      auditLog: false,
      scrubber: new BridgeTokenScrubber(),
      dispatch: async (method, params, signal) => {
        dispatchCalls += 1;
        return await handlerDispatch(method, params, signal);
      },
    });
    await server.start();
    try {
      const client = new BridgePipeClient({ discoveryPath });
      const aborter = new AbortController();
      const pending = client.call(
        'dsh_session_wait',
        { sessionId: 'ses_1', timeoutMs: 60_000 },
        60_000,
        aborter.signal,
      );
      await waitStarted;
      assert.ok(downstreamSignal);
      assert.equal(downstreamSignal.aborted, false);
      assert.equal(server.getStatusSnapshot().activeRequests, 1);

      aborter.abort();
      await assert.rejects(
        pending,
        (error: unknown) =>
          error instanceof BridgeRpcError && error.code === 'bridge/cancelled',
      );
      assert.equal(dispatchCalls, 1, 'cancellation must not refresh/retry the call');
      await waitFor(
        () => downstreamAborted && downstreamSignal?.aborted === true,
        'downstream handler abort propagation',
      );
      await waitFor(
        () => server.getStatusSnapshot().activeRequests === 0,
        'server activeRequests cleanup',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(dispatchCalls, 1);
      assert.equal(server.getStatusSnapshot().lastError, 'bridge/cancelled');

      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      await assert.rejects(
        client.call('bridge_ping', undefined, 1_000, alreadyAborted.signal),
        (error: unknown) =>
          error instanceof BridgeRpcError && error.code === 'bridge/cancelled',
      );
      assert.equal(dispatchCalls, 1, 'a pre-aborted signal must not open a socket');
    } finally {
      await server.stop();
    }
  });
});

test('raw socket disconnect aborts the per-request dispatch signal and still allows later calls', async () => {
  await withTempDir('dsh-agy-eng-drop-', async (dir) => {
    const discoveryPath = path.join(dir, 'agy-bridge.json');
    const pipePath = makePipePath(dir, 'drop');
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    let dispatchSignal: AbortSignal | undefined;
    let dispatchFinished = false;
    let dispatchCalls = 0;

    const server = new BridgePipeServer({
      dshHome: dir,
      pipePath,
      discoveryPath,
      auditLog: false,
      scrubber: new BridgeTokenScrubber(),
      dispatch: async (_method, _params, signal) => {
        dispatchCalls += 1;
        if (dispatchCalls > 1) return { ok: true };
        dispatchSignal = signal;
        resolveStarted();
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        dispatchFinished = true;
        return { ok: true };
      },
    });
    await server.start();
    try {
      const discovery = await readDiscovery(discoveryPath);
      const socket = net.createConnection(pipePath, () => {
        socket.write(
          JSON.stringify({
            id: 'drop-me',
            token: discovery.token,
            method: 'bridge_ping',
          }) + '\n',
        );
      });
      socket.on('error', () => {});
      await started;
      assert.equal(dispatchSignal?.aborted, false);

      socket.destroy();
      await waitFor(
        () => dispatchSignal?.aborted === true,
        'dispatch signal abort after socket close',
      );
      await waitFor(() => dispatchFinished, 'dispatch promise settlement');
      await waitFor(
        () => server.getStatusSnapshot().activeRequests === 0,
        'activeRequests cleanup after socket close',
      );

      const client = new BridgePipeClient({ discoveryPath });
      assert.deepEqual(await client.call('bridge_ping'), { ok: true });
      assert.equal(dispatchCalls, 2);
    } finally {
      await server.stop();
    }
  });
});

test('MCP notifications/cancelled aborts the bridge call and suppresses its response', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const responses = attachOutputCollector(output);
  const { caller, calls } = createDeferredBridgeCaller();
  const mcp = new McpStdioServer(input, output, caller, () => {});
  mcp.start();

  const send = (message: Record<string, unknown>) => {
    input.write(JSON.stringify(message) + '\n');
  };

  send({
    jsonrpc: '2.0',
    id: 'req-cancel',
    method: 'tools/call',
    params: { name: 'dsh_session_wait', arguments: { marker: 'cancel-me' } },
  });
  await waitFor(() => calls.length === 1, 'first tools/call to reach the bridge');
  const firstSignal = calls[0]!.signal;
  assert.ok(firstSignal instanceof AbortSignal);
  assert.equal(firstSignal.aborted, false);

  send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 'req-cancel' },
  });
  assert.equal(firstSignal.aborted, true);

  send({ jsonrpc: '2.0', id: 'req-ping', method: 'ping' });
  await waitFor(
    () => responses.some((response) => response.id === 'req-ping'),
    'ping after cancellation',
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(
    responses.some((response) => response.id === 'req-cancel'),
    false,
    'a cancelled request must never emit a response',
  );
  assert.deepEqual(
    responses.find((response) => response.id === 'req-ping')!.result,
    {},
  );
});

test('MCP stdin end and close abort in-flight calls and suppress their responses', async () => {
  for (const mode of ['end', 'destroy'] as const) {
    const input = new PassThrough();
    const output = new PassThrough();
    const responses = attachOutputCollector(output);
    const { caller, calls } = createDeferredBridgeCaller();
    const mcp = new McpStdioServer(input, output, caller, () => {});
    mcp.start();

    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: `req-${mode}`,
        method: 'tools/call',
        params: { name: 'dsh_session_wait', arguments: { marker: mode } },
      }) + '\n',
    );
    await waitFor(() => calls.length === 1, `${mode}: tools/call to reach the bridge`);
    const signal = calls[0]!.signal;
    assert.ok(signal instanceof AbortSignal);

    if (mode === 'end') input.end();
    else input.destroy();

    await waitFor(() => signal.aborted === true, `${mode}: stdin abort propagation`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(responses.length, 0, `${mode}: no response may leak after stdin closed`);
  }
});

test('dsh_invoke audit metadata classifies guard denials without logging raw arguments or bodies', async () => {
  await withTempDir('dsh-agy-eng-audit-', async (dir) => {
    const discoveryPath = path.join(dir, 'agy-bridge.json');
    const auditLogPath = path.join(dir, 'agy-bridge-audit.jsonl');
    const pipePath = makePipePath(dir, 'audit');

    const agent = { id: 'ses_1' };
    let toolResult: Record<string, unknown> = {
      isError: true,
      content: [{ type: 'text', text: 'TOP_SECRET_TOOL_BODY' }],
      error: {
        message: 'DENIED_RAW_MESSAGE',
        info: { name: 'BridgeSecurityGuardError', code: 'BRIDGE_PROTECTED_PATH' },
      },
    };

    const ctx = {
      agents: {
        get: (id: string) => (id === 'ses_1' ? agent : undefined),
        list: () => [agent],
      },
      sessionController: {
        resolveAgent: async () => ({ agent }),
      },
      tools: {
        getAll: () => [{ name: 'read_file', description: 'Read file', parameters: {} }],
        execute: async (input: { readonly calls: readonly { readonly id: string }[] }) => ({
          results: [
            {
              callId: input.calls[0]!.id,
              result: toolResult,
            },
          ],
        }),
      },
      commands: {
        execute: async () => undefined,
      },
    } as unknown as DshContext;

    const scrubber = new BridgeTokenScrubber();
    const server = new BridgePipeServer({
      dshHome: dir,
      pipePath,
      discoveryPath,
      auditLog: true,
      auditLogPath,
      scrubber,
      dispatch: createBridgeHandlers(ctx, undefined, dir),
    });
    await server.start();
    try {
      const client = new BridgePipeClient({ discoveryPath });

      const guardByName = await client.call<Record<string, unknown>>('dsh_invoke', {
        sessionId: 'ses_1',
        kind: 'tool',
        toolName: 'read_file',
        arguments: {
          path: 'RAW_ARG_SECRET_PATH',
          content: 'RAW_ARG_SECRET_CONTENT',
        },
      });
      assert.equal(guardByName.isError, true);

      toolResult = {
        isError: true,
        content: [{ type: 'text', text: 'SECOND_SECRET_BODY' }],
        error: { message: 'SECOND_RAW_MESSAGE', code: 'BRIDGE_RESTRICTED_TOOL' },
      };
      await client.call('dsh_invoke', {
        sessionId: 'ses_1',
        kind: 'tool',
        toolName: 'read_file',
      });

      toolResult = {
        isError: true,
        content: [{ type: 'text', text: 'ORDINARY_SECRET_BODY' }],
        error: { message: 'ORDINARY_RAW_MESSAGE', code: 'tool/failed' },
      };
      await client.call('dsh_invoke', {
        sessionId: 'ses_1',
        kind: 'tool',
        toolName: 'read_file',
      });

      toolResult = {
        isError: false,
        content: [{ type: 'text', text: 'SUCCESS_SECRET_BODY' }],
      };
      await client.call('dsh_invoke', {
        sessionId: 'ses_1',
        kind: 'tool',
        toolName: 'read_file',
      });

      await assert.rejects(
        client.call('dsh_invoke', {
          sessionId: 'ses_1',
          kind: 'tool',
          toolName: 'plugin_manager',
          arguments: { action: 'install_bundle', secret: 'RAW_BLOCKED_ARG' },
        }),
        (error: unknown) =>
          error instanceof BridgeRpcError && error.code === 'security/tool-blocked',
      );

      await assert.rejects(
        client.call('dsh_invoke', {
          sessionId: 'ses_1',
          kind: 'command',
          commandLine: '/permission danger-full-access RAW_COMMAND_ARG',
        }),
        (error: unknown) =>
          error instanceof BridgeRpcError && error.code === 'security/command-blocked',
      );

      const lines = await readAuditLines(auditLogPath);
      const invokes = lines.filter((line) => line.method === 'dsh_invoke');
      assert.equal(invokes.length, 6);

      const guardByNameLine = invokes.find(
        (line) => line.invokeErrorCode === 'BRIDGE_PROTECTED_PATH',
      );
      assert.ok(guardByNameLine);
      assert.equal(guardByNameLine.ok, false);
      assert.equal(guardByNameLine.invokeKind, 'tool');
      assert.equal(guardByNameLine.target, 'read_file');
      assert.equal(guardByNameLine.invokeOutcome, 'guard_denied');

      const guardByCodeLine = invokes.find(
        (line) => line.invokeErrorCode === 'BRIDGE_RESTRICTED_TOOL',
      );
      assert.ok(guardByCodeLine);
      assert.equal(guardByCodeLine.invokeOutcome, 'guard_denied');
      assert.equal(guardByCodeLine.ok, false);

      const toolErrorLine = invokes.find((line) => line.invokeErrorCode === 'tool/failed');
      assert.ok(toolErrorLine);
      assert.equal(toolErrorLine.invokeOutcome, 'tool_error');
      assert.equal(toolErrorLine.ok, false);

      const okLine = invokes.find((line) => line.invokeOutcome === 'ok');
      assert.ok(okLine);
      assert.equal(okLine.ok, true);
      assert.equal(okLine.target, 'read_file');

      const blockedTool = invokes.find(
        (line) => line.invokeErrorCode === 'security/tool-blocked',
      );
      assert.ok(blockedTool);
      assert.equal(blockedTool.invokeOutcome, 'blocked');
      assert.equal(blockedTool.target, 'plugin_manager');

      const blockedCommand = invokes.find(
        (line) => line.invokeErrorCode === 'security/command-blocked',
      );
      assert.ok(blockedCommand);
      assert.equal(blockedCommand.invokeKind, 'command');
      assert.equal(blockedCommand.target, '/permission');
      assert.equal(blockedCommand.invokeOutcome, 'blocked');

      const rawAudit = await readFile(auditLogPath, 'utf8');
      for (const secret of [
        'RAW_ARG_SECRET_PATH',
        'RAW_ARG_SECRET_CONTENT',
        'TOP_SECRET_TOOL_BODY',
        'DENIED_RAW_MESSAGE',
        'SECOND_SECRET_BODY',
        'SECOND_RAW_MESSAGE',
        'ORDINARY_SECRET_BODY',
        'ORDINARY_RAW_MESSAGE',
        'SUCCESS_SECRET_BODY',
        'RAW_BLOCKED_ARG',
        'RAW_COMMAND_ARG',
      ]) {
        assert.equal(rawAudit.includes(secret), false, `audit must not contain ${secret}`);
      }

      const externalToken = 'external-audit-token-0123456789';
      const externalScrubber = new BridgeTokenScrubber();
      externalScrubber.register(externalToken);
      await recordExternalAudit(
        { method: 'agy_test', ok: true, note: `leaked ${externalToken}` },
        { auditLogPath, scrubber: externalScrubber },
      );
      const linesAfterExternal = await readAuditLines(auditLogPath);
      const external = linesAfterExternal[linesAfterExternal.length - 1]!;
      assert.equal(external.method, 'agy_test');
      assert.equal(external.note, 'leaked [REDACTED_BRIDGE_TOKEN]');
    } finally {
      await server.stop();
    }
  });
});

test('bridge/unauthorized audit writes are rate-limited with suppressed counts carried forward', async () => {
  await withTempDir('dsh-agy-eng-rate-limit-', async (dir) => {
    const discoveryPath = path.join(dir, 'agy-bridge.json');
    const auditLogPath = path.join(dir, 'agy-bridge-audit.jsonl');
    const pipePath = makePipePath(dir, 'rate');
    const server = new BridgePipeServer({
      dshHome: dir,
      pipePath,
      discoveryPath,
      auditLog: true,
      auditLogPath,
      unauthorizedLogLimit: 2,
      unauthorizedLogWindowMs: 1_500,
      scrubber: new BridgeTokenScrubber(),
      dispatch: async () => ({ ok: true }),
    });
    await server.start();
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        await sendUnauthorized(pipePath);
      }

      let lines = await readAuditLines(auditLogPath);
      let unauthorized = lines.filter((line) => line.code === 'bridge/unauthorized');
      assert.equal(unauthorized.length, 2);
      assert.equal(unauthorized[0]!.suppressedUnauthorizedCount, undefined);
      assert.equal(unauthorized[1]!.suppressedUnauthorizedCount, undefined);

      const client = new BridgePipeClient({ discoveryPath });
      assert.deepEqual(await client.call('bridge_ping'), { ok: true });
      lines = await readAuditLines(auditLogPath);
      const firstPing = lines.find(
        (line) => line.method === 'bridge_ping' && line.ok === true,
      );
      assert.ok(firstPing);
      assert.equal(firstPing.ok, true);
      assert.equal(firstPing.suppressedUnauthorizedCount, 2);

      assert.deepEqual(await client.call('bridge_ping'), { ok: true });
      lines = await readAuditLines(auditLogPath);
      const pings = lines.filter(
        (line) => line.method === 'bridge_ping' && line.ok === true,
      );
      assert.equal(pings.length, 2);
      assert.equal(pings[1]!.suppressedUnauthorizedCount, undefined);

      await sendUnauthorized(pipePath);
      lines = await readAuditLines(auditLogPath);
      unauthorized = lines.filter((line) => line.code === 'bridge/unauthorized');
      assert.equal(unauthorized.length, 2, 'the window must still suppress within 1.5 s');

      await new Promise((resolve) => setTimeout(resolve, 1_600));
      await sendUnauthorized(pipePath);
      lines = await readAuditLines(auditLogPath);
      unauthorized = lines.filter((line) => line.code === 'bridge/unauthorized');
      assert.equal(unauthorized.length, 3, 'after the window rolls, the next line is written');
      assert.equal(unauthorized[2]!.suppressedUnauthorizedCount, 1);
    } finally {
      await server.stop();
    }
  });
});

test('GET /ext/agy-bridge/status admits only fenced requests and never leaks secrets or paths', async () => {
  const rawStatus = {
    version: '9.9.9',
    gatewayPeerConnected: true,
    agyReverseConnected: true,
    pendingApprovals: 2,
    pendingQuestions: 1,
    activeRequests: 3,
    lastActivityAt: 1_700_000_000_000,
    lastError: {
      code: 'bridge/cancelled',
      at: 99,
      message: 'C:\\secret\\path\\agy-bridge-audit.jsonl',
    },
    token: 'SECRET_TOKEN_ABC',
    pipePath: 'C:\\secret\\pipe',
    discoveryPath: 'D:\\secret\\agy-bridge.json',
    apiKey: 'SECRET_KEY_XYZ',
    nested: { secret: 'nested-secret' },
  };

  let admittedStatusCalls = 0;
  const admittedRoute = registerStatusRouteForTest({
    getStatus: () => {
      admittedStatusCalls += 1;
      return rawStatus;
    },
    connection: { admit: () => ({ peer: { id: 'owner' } }) },
  });
  assert.equal(admittedRoute.kind, 'exact');
  assert.equal(admittedRoute.path, WEB_STATUS_ROUTE_PATH);
  assert.equal(admittedRoute.auth, 'anonymous');

  const allowed = await invokeStatusRoute(admittedRoute.handler, {
    method: 'GET',
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers['cache-control'], 'no-store');
  assert.match(String(allowed.headers['content-type']), /^application\/json/);
  assert.deepEqual(JSON.parse(allowed.body), {
    version: '9.9.9',
    gatewayPeerConnected: true,
    agyReverseConnected: true,
    pendingApprovals: 2,
    pendingQuestions: 1,
    activeRequests: 3,
    lastActivityAt: 1_700_000_000_000,
    lastError: 'bridge/cancelled',
  });
  assert.equal(admittedStatusCalls, 1);
  for (const secret of [
    'SECRET_TOKEN',
    'pipePath',
    'discoveryPath',
    'apiKey',
    'SECRET_KEY',
    'C:\\\\secret',
    'D:\\\\secret',
    'nested-secret',
    'agy-bridge-audit',
  ]) {
    assert.equal(allowed.body.includes(secret), false, `status body must not contain ${secret}`);
  }

  const head = await invokeStatusRoute(admittedRoute.handler, {
    method: 'HEAD',
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(admittedStatusCalls, 2);

  const post = await invokeStatusRoute(admittedRoute.handler, {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
  assert.equal(admittedStatusCalls, 2, 'method rejection must not read status data');
  assert.doesNotMatch(post.body, /gatewayPeerConnected|SECRET_TOKEN|9\.9\.9/);

  let deniedReads = 0;
  const deniedRoute = registerStatusRouteForTest({
    getStatus: () => {
      deniedReads += 1;
      return rawStatus;
    },
    connection: { admit: () => ({ rejection: 403 }) },
  });
  const denied = await invokeStatusRoute(deniedRoute.handler, {
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(denied.status, 403);
  assert.equal(deniedReads, 0);
  assert.doesNotMatch(denied.body, /gatewayPeerConnected|SECRET_TOKEN|9\.9\.9|bridge\/cancelled/);

  const unauthorizedRoute = registerStatusRouteForTest({
    getStatus: () => rawStatus,
    connection: { admit: () => ({ rejection: 401 }) },
  });
  const unauthorized = await invokeStatusRoute(unauthorizedRoute.handler, {
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(unauthorized.status, 401);
  assert.doesNotMatch(unauthorized.body, /gatewayPeerConnected|SECRET_TOKEN/);

  const throwingAdmitRoute = registerStatusRouteForTest({
    getStatus: () => rawStatus,
    connection: {
      admit: () => {
        throw new Error('C:\\secret\\admit-error');
      },
    },
  });
  const admitThrew = await invokeStatusRoute(throwingAdmitRoute.handler, {
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(admitThrew.status, 403);
  assert.doesNotMatch(admitThrew.body, /secret|gatewayPeerConnected/);

  let olderGateReads = 0;
  const olderGateRoute = registerStatusRouteForTest({
    getStatus: () => {
      olderGateReads += 1;
      return { gatewayPeerConnected: true };
    },
    get: (service) =>
      service === 'connection'
        ? {
            requestRejection: () => 401,
          }
        : undefined,
  });
  const olderDenied = await invokeStatusRoute(olderGateRoute.handler, {
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(olderDenied.status, 401);
  assert.equal(olderGateReads, 0);

  const fallbackRoute = registerStatusRouteForTest({
    getStatus: () => ({ gatewayPeerConnected: true, agyReverseConnected: false }),
  });
  const crossSite = await invokeStatusRoute(fallbackRoute.handler, {
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);
  const noFetchSite = await invokeStatusRoute(fallbackRoute.handler, { headers: {} });
  assert.equal(noFetchSite.status, 403);
  const sameOrigin = await invokeStatusRoute(fallbackRoute.handler, {
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(sameOrigin.status, 200);
  const fallbackPayload = JSON.parse(sameOrigin.body) as Record<string, unknown>;
  assert.equal(fallbackPayload.gatewayPeerConnected, true);
  assert.equal(fallbackPayload.agyReverseConnected, false);
  assert.equal(fallbackPayload.version, BRIDGE_VERSION);

  const brokenRoute = registerStatusRouteForTest({
    getStatus: () => {
      throw new Error('C:\\secret\\status-source-token');
    },
  });
  const broken = await invokeStatusRoute(brokenRoute.handler, {
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(broken.status, 500);
  assert.deepEqual(JSON.parse(broken.body), { error: 'status_unavailable' });
  assert.doesNotMatch(broken.body, /secret|token|C:/i);
});

test('setup-agy-plugin.mjs --dry-run proposes the real repository path and never writes config', async () => {
  const configPath = path.join(REPO_ROOT, 'agy-plugin', 'mcp_config.json');
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'setup-agy-plugin.mjs');
  const before = await readFile(configPath, 'utf8');
  const expectedProxy = path
    .resolve(REPO_ROOT, 'dist', 'mcp-proxy', 'index.js')
    .split(path.sep)
    .join('/');

  const fromRepo = await execFileAsync(process.execPath, [scriptPath, '--dry-run'], {
    cwd: REPO_ROOT,
    windowsHide: true,
  });
  assert.equal(fromRepo.stderr, '');
  const proposed = JSON.parse(fromRepo.stdout) as {
    mcpServers: Record<string, { command?: string; args?: string[] }>;
  };
  const entry = proposed.mcpServers['dsh-agy-bridge'];
  assert.ok(entry);
  assert.equal(entry.command, 'node');
  assert.deepEqual(entry.args, [expectedProxy]);

  const fromElsewhere = await execFileAsync(process.execPath, [scriptPath, '--dry-run'], {
    cwd: os.tmpdir(),
    windowsHide: true,
  });
  assert.equal(fromElsewhere.stderr, '');
  const proposedElsewhere = JSON.parse(fromElsewhere.stdout) as {
    mcpServers: Record<string, { args?: string[] }>;
  };
  assert.deepEqual(proposedElsewhere.mcpServers['dsh-agy-bridge']?.args, [expectedProxy]);

  const after = await readFile(configPath, 'utf8');
  assert.equal(after, before, '--dry-run must not modify mcp_config.json');
});

test('root client.js stays dormant without the target slot and registers into the expected slot when declared', async () => {
  const source = await readFile(path.join(REPO_ROOT, 'client.js'), 'utf8');
  interface ClientModule {
    readonly inject: readonly string[];
    readonly apply: (ctx: unknown) => void;
  }
  interface ClientDefinition {
    readonly id: string;
    readonly factory: (require: (id: string) => unknown) => ClientModule;
  }
  let loaded: ClientDefinition | undefined;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition: ClientDefinition) {
          loaded = definition;
        },
      },
    },
    fetch() {
      throw new Error('client must not fetch before the badge mounts');
    },
    setInterval() {
      throw new Error('client must not start timers before the badge mounts');
    },
    setTimeout() {
      throw new Error('client must not schedule timers before the badge mounts');
    },
  };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  assert.ok(loaded);
  assert.equal(loaded.id, 'dsh-agy-bridge');

  const fakeReact = {
    createElement: (...args: unknown[]) => args,
    useState: (initial: unknown) => [initial, () => {}],
    useEffect: () => {},
  };
  const clientModule = loaded.factory((id) => {
    assert.equal(id, 'react');
    return fakeReact;
  });
  assert.deepEqual([...clientModule.inject], ['slots']);

  assert.doesNotThrow(() => clientModule.apply({}));
  let injectionKey = '';
  let injectionCallback: (() => unknown) | undefined;
  let registerCalls = 0;
  let registeredOptions: Record<string, unknown> | undefined;
  let registeredComponent: unknown;

  clientModule.apply({
    slots: {
      inject(key: string, callback: () => unknown) {
        injectionKey = key;
        injectionCallback = callback;
      },
      register(options: Record<string, unknown>, component: unknown) {
        registerCalls += 1;
        registeredOptions = options;
        registeredComponent = component;
        return () => {};
      },
    },
  });

  assert.equal(injectionKey, 'conversation.composer.dock');
  assert.ok(injectionCallback);
  assert.equal(registerCalls, 0, 'missing slot declaration must remain a silent no-op');

  const dispose = injectionCallback();
  assert.equal(registerCalls, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(registeredOptions)), {
    name: 'conversation.composer.dock',
    id: 'dsh-agy-bridge-status',
    order: 100,
  });
  assert.equal(typeof registeredComponent, 'function');
  assert.equal(typeof dispose, 'function');
});

test('registerAgyEndpointFromEnvBestEffort pushes env registration and swallows errors cleanly', async () => {
  const calls: { method: string; params: unknown; timeoutMs?: number }[] = [];
  const okClient = {
    async call<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
      calls.push({ method, params, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
      return { agyReverseConnected: true } as T;
    },
  };
  assert.equal(await registerAgyEndpointFromEnvBestEffort(okClient, {}), false);
  assert.equal(calls.length, 0);

  const registered = await registerAgyEndpointFromEnvBestEffort(okClient, {
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5314',
    ANTIGRAVITY_CSRF_TOKEN: 'mcp-startup-csrf-token-0123456789',
    ANTIGRAVITY_PROJECT_ID: 'proj-mcp',
  });
  assert.equal(registered, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'agy_register_endpoint');
  assert.equal((calls[0]!.params as { lsAddress: string }).lsAddress, '127.0.0.1:5314');

  const failingClient = {
    async call<T>(): Promise<T> {
      throw new BridgeRpcError('bridge/not-running', 'offline');
    },
  };
  assert.equal(
    await registerAgyEndpointFromEnvBestEffort(failingClient, {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5314',
      ANTIGRAVITY_CSRF_TOKEN: 'mcp-startup-csrf-token-0123456789',
    }),
    false,
  );
});
