import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { McpStdioServer } from '../src/mcp-proxy/index.ts';
import { MCP_TOOLS } from '../src/mcp-proxy/tools.ts';
import { createBridgeHandlers } from '../src/plugin/handlers.ts';
import { BridgePipeServer } from '../src/plugin/pipe-server.ts';
import type { DshAgent, DshContext, DshSessionEvent } from '../src/plugin/dsh-types.ts';
import { BridgePipeClient, BridgeRpcError } from '../src/shared/protocol.ts';
import { BridgeTokenScrubber } from '../src/shared/redact.ts';

function createFakeDshContext(): {
  ctx: DshContext;
  appendedEvents: { type: string; data: Record<string, unknown> }[];
  lastToolBatchInput: Record<string, unknown> | undefined;
} {
  const appendedEvents: { type: string; data: Record<string, unknown> }[] = [];
  let lastToolBatchInput: Record<string, unknown> | undefined;
  let currentPreset = 'workspace-write';
  let currentSandbox: 'read-only' | 'workspace-write' | 'danger-full-access' = 'workspace-write';
  let currentApproval: 'ask' | 'never' = 'ask';

  const events: DshSessionEvent[] = [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 1,
      time: 1001,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello from Web UI' }] },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: 1010,
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hi human!' }] },
      },
    },
    { type: 'turn/end', seq: 3, time: 1020, data: { turn: 1, reason: { kind: 'completed' } } },
  ];

  const fakeSession = {
    id: 'ses_main',
    get seq() {
      return events.length;
    },
    header: { version: 4, id: 'ses_main', createdAt: 1000, cwd: 'D:/coding/demo', isSeeded: false, agentPreset: 'standard' },
    readEvents: async () => events,
    append(type: string, data: Record<string, unknown>) {
      appendedEvents.push({ type, data });
      if (type === 'sandbox/mode') currentSandbox = data.mode as typeof currentSandbox;
      const ev: DshSessionEvent = { type, seq: events.length, time: Date.now(), data };
      events.push(ev);
      return ev;
    },
  };

  const fakeAgent = {
    id: 'ses_main',
    session: fakeSession,
    status: 'idle' as const,
    ctx: undefined as unknown as DshContext,
    model: {
      current: () => ({ provider: 'deepseek', model: 'deepseek-v4-pro' }),
      select: () => {},
    },
    cancel: () => {},
    whenIdle: async () => {},
  } as unknown as DshAgent;

  const ctx: DshContext = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    sessions: { get: (id) => (id === 'ses_main' ? fakeSession : undefined) },
    agents: { get: (id) => (id === 'ses_main' ? fakeAgent : undefined), list: () => [fakeAgent] },
    sessionController: {
      resolveAgent: async (id) =>
        id === 'ses_main' ? { agent: fakeAgent } : { error: new Error('not found') },
      list: async () => ({ items: [] }),
      search: async () => ({ items: [], hasMore: false }),
      create: async () => ({ sessionId: 'ses_new', agentPreset: 'standard' }),
      selectModel: async (req) => ({ selected: { provider: req.provider, model: req.model, ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}) } }),
      rename: async (req) => ({ title: req.title, seq: 1 }),
      fork: async () => ({ sessionId: 'ses_fork' }),
      prompt: async () => ({ accepted: true }),
      updateQueue: async () => ({ accepted: true }),
      cancel: () => ({ accepted: true }),
      events: async () => ({ cursor: 3, hasMore: false, records: events.map((event) => ({ type: 'event', event })) }),
      state: async () => ({ cursor: events.length - 1, active: true, running: false, queue: [], pendingInput: [] }),
      wait: async () => ({
        reason: 'idle',
        state: { cursor: events.length - 1, active: true, running: false, queue: [], pendingInput: [] },
        output: { records: [], truncated: false },
      }),
      projections: async () => ({ kind: 'sequenced', asOfSeq: 3, values: { turnOutline: [{ turn: 1, seq: 0, prompt: 'Hello', response: 'Hi' }] } }),
    },
    workspaceController: {
      create: async (req) => ({ workspace: { workspaceId: 'ws_1', path: req.path, title: 'demo', sessionIds: ['ses_main'], createdAt: '', updatedAt: '' }, created: true }),
      rename: async () => ({ workspace: { workspaceId: 'ws_1', path: 'D:/coding/demo', title: 'renamed', sessionIds: [], createdAt: '', updatedAt: '' } }),
      delete: async () => ({ deleted: true }),
      insertBefore: async () => ({ workspaceIds: ['ws_1'] }),
      insertSessionBefore: async () => ({ workspace: { workspaceId: 'ws_1', path: 'D:/coding/demo', title: 'demo', sessionIds: ['ses_main'], createdAt: '', updatedAt: '' } }),
      archiveSession: async () => ({ archivedSessionIds: ['ses_main'] }),
      unarchiveSession: async () => ({ archivedSessionIds: [] }),
      archiveAllSessions: async () => ({ archivedSessionIds: [], newlyArchivedSessionIds: [] }),
      pinSession: async () => ({ pinnedSessionIds: ['ses_main'] }),
      unpinSession: async () => ({ pinnedSessionIds: [] }),
      async *follow() {
        yield {
          type: 'baseline',
          value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
        };
      },
    },
    approval: {
      config: { policy: 'ask' },
      setPolicy: (_agent, policy) => {
        currentApproval = policy;
      },
      overrideOf: () => currentApproval,
    },
    permissionPresets: {
      names: ['read-only', 'workspace-write', 'danger-full-access'],
      defaultPreset: 'workspace-write',
      catalog: () => ({
        defaultPreset: 'workspace-write',
        options: [
          { value: 'workspace-write', name: 'Workspace Write' },
          { value: 'danger-full-access', name: 'Danger Full Access' },
        ],
        defaultOptions: [{ value: 'workspace-write', name: 'Workspace Write' }],
      }),
      current: () => currentPreset,
      set: (_session, name) => {
        currentPreset = name;
        if (name === 'danger-full-access') {
          currentSandbox = 'danger-full-access';
          currentApproval = 'never';
        }
      },
      setPreset: (req) => {
        currentPreset = req.preset;
        return { currentValue: req.preset };
      },
    },
    sandboxPolicy: {
      defaultMode: 'workspace-write',
      resolve: () => ({ mode: currentSandbox, workspaceRoot: 'D:/coding/demo' }),
      overrideOf: () => currentSandbox,
    },
    userQuestions: { answer: () => true },
    tools: {
      get: () => undefined,
      getAll: () => [
        { name: 'read_file', description: 'Read file', parameters: {} },
        { name: 'plugin_manager', description: 'Manage plugins', parameters: {} },
      ],
      execute: async (input) => {
        lastToolBatchInput = input as unknown as Record<string, unknown>;
        return {
          results: [
            {
              callId: input.calls[0]!.id,
              result: { isError: false, content: [{ type: 'text', text: 'file contents' }], value: { ok: true } },
            },
          ],
        };
      },
      guard: () => () => {},
    },
    commands: {
      list: () => [
        { name: 'compact', description: 'Compact context' },
        { name: 'login', description: 'Auth login (must be hidden)' },
      ],
      execute: async () => ({ commandId: 'cmd_1', result: { kind: 'success', text: 'compacted' } }),
    },
    llm: {
      listProviders: () => [
        // Simulate an object that also carries accidental extra properties — catalog MUST strip them.
        { id: 'deepseek', name: 'DeepSeek', baseURL: 'https://secret.internal', apiKey: 'sk-LEAK-SHOULD-NEVER-APPEAR' } as unknown as {
          id: string;
          name: string;
        },
      ],
      listModels: async () => [
        { provider: 'deepseek', id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      ],
      resolveModelInfo: async () => ({
        provider: 'deepseek',
        id: 'deepseek-v4-pro',
        name: 'DeepSeek V4 Pro',
        context: { contextWindow: 128000 },
        reasoning: { defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] },
      }),
    },
    effect: () => () => {},
    get: () => undefined,
  };

  return {
    ctx,
    appendedEvents,
    get lastToolBatchInput() {
      return lastToolBatchInput;
    },
  };
}

test('Named Pipe server + client enforce bearer token, scrub bridge token, and reconnect after restart', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-agy-test-'));
  const discoveryPath = path.join(tmpDir, 'agy-bridge.json');
  const pipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\dsh-agy-test-${randomUUID().slice(0, 8)}`
      : path.join(tmpDir, 'bridge.sock');

  const scrubber = new BridgeTokenScrubber();
  let leakToken = '';
  const server1 = new BridgePipeServer({
    dshHome: tmpDir,
    pipePath,
    discoveryPath,
    auditLog: false,
    scrubber,
    dispatch: async (method) => {
      if (method === 'bridge_ping') return { echoed: `oops ${leakToken}` };
      return { ok: true };
    },
  });
  leakToken = server1.token;
  await server1.start();

  const client = new BridgePipeClient({ discoveryPath });
  const ping = await client.call<{ echoed: string }>('bridge_ping');
  assert.equal(ping.echoed, 'oops [REDACTED_BRIDGE_TOKEN]');

  // Restart server with fresh random token -> client must auto-refresh discovery & succeed.
  await server1.stop();
  const server2 = new BridgePipeServer({
    dshHome: tmpDir,
    pipePath,
    discoveryPath,
    auditLog: false,
    scrubber,
    dispatch: async () => ({ restarted: true }),
  });
  await server2.start();

  const ping2 = await client.call<{ restarted: boolean }>('bridge_ping');
  assert.equal(ping2.restarted, true);

  await server2.stop();
  await assert.rejects(() => client.call('bridge_ping'), (err: unknown) => err instanceof BridgeRpcError);
  await rm(tmpDir, { recursive: true, force: true });
});

test('MCP stdio server end-to-end: catalog strips secrets, permissions switch freely, direct invoke stays unlogged and blocks plugin_manager', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-agy-mcp-test-'));
  const discoveryPath = path.join(tmpDir, 'agy-bridge.json');
  const pipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\dsh-agy-mcp-${randomUUID().slice(0, 8)}`
      : path.join(tmpDir, 'mcp.sock');

  const fake = createFakeDshContext();
  const scrubber = new BridgeTokenScrubber();
  const server = new BridgePipeServer({
    dshHome: tmpDir,
    pipePath,
    discoveryPath,
    auditLog: false,
    scrubber,
    dispatch: createBridgeHandlers(fake.ctx, undefined, tmpDir),
  });
  await server.start();

  const input = new PassThrough();
  const output = new PassThrough();
  const responses: Record<string, unknown>[] = [];
  let outBuf = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    outBuf += chunk;
    while (true) {
      const nl = outBuf.indexOf('\n');
      if (nl === -1) break;
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
    }
  });

  const client = new BridgePipeClient({ discoveryPath });
  const mcp = new McpStdioServer(input, output, client, () => {});
  mcp.start();

  const sendRpc = async (id: number, method: string, params?: unknown) => {
    const before = responses.length;
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    for (let i = 0; i < 100; i++) {
      if (responses.length > before) return responses[before]!;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for MCP response id=${id}`);
  };

  // 1. Initialize & tools/list
  const initRes = await sendRpc(1, 'initialize', { protocolVersion: '2025-03-26' });
  assert.equal((initRes.result as { protocolVersion: string }).protocolVersion, '2025-03-26');

  const listRes = await sendRpc(2, 'tools/list');
  const tools = (listRes.result as { tools: unknown[] }).tools;
  assert.equal(tools.length, MCP_TOOLS.length);
  assert.equal(tools.length, 16);

  // 2. dsh_catalog(models) MUST NOT leak apiKey/baseURL
  const modelsRes = await sendRpc(3, 'tools/call', { name: 'dsh_catalog', arguments: { scope: 'models' } });
  const modelsText = ((modelsRes.result as { content: { text: string }[] }).content[0]!).text;
  assert.doesNotMatch(modelsText, /sk-LEAK/);
  assert.doesNotMatch(modelsText, /secret\.internal/);
  assert.match(modelsText, /deepseek-v4-pro/);

  // 3. dsh_catalog(tools) hides plugin_manager; dsh_catalog(commands) hides /login
  const toolsCatRes = await sendRpc(4, 'tools/call', {
    name: 'dsh_catalog',
    arguments: { scope: 'tools', sessionId: 'ses_main' },
  });
  const toolsCatText = ((toolsCatRes.result as { content: { text: string }[] }).content[0]!).text;
  assert.match(toolsCatText, /read_file/);
  assert.doesNotMatch(toolsCatText, /plugin_manager/);

  const cmdCatRes = await sendRpc(5, 'tools/call', {
    name: 'dsh_catalog',
    arguments: { scope: 'commands', sessionId: 'ses_main' },
  });
  const cmdCatText = ((cmdCatRes.result as { content: { text: string }[] }).content[0]!).text;
  assert.match(cmdCatText, /\/compact/);
  assert.doesNotMatch(cmdCatText, /\/login/);

  // 4. Permission switching allows danger-full-access freely
  const permRes = await sendRpc(6, 'tools/call', {
    name: 'dsh_session_manage',
    arguments: { sessionId: 'ses_main', action: 'set_permission', permissionPreset: 'danger-full-access' },
  });
  const permData = JSON.parse(((permRes.result as { content: { text: string }[] }).content[0]!).text);
  assert.equal(permData.permissionPreset, 'danger-full-access');
  assert.equal(permData.sandboxMode, 'danger-full-access');
  assert.equal(permData.approvalPolicy, 'never');

  // 5. Direct tool invoke does NOT pass `log` (no transcript pollution) and blocks plugin_manager
  const invokeOk = await sendRpc(7, 'tools/call', {
    name: 'dsh_invoke',
    arguments: { sessionId: 'ses_main', kind: 'tool', toolName: 'read_file', arguments: { path: '.env' } },
  });
  const invokeOkData = JSON.parse(((invokeOk.result as { content: { text: string }[] }).content[0]!).text);
  assert.equal(invokeOkData.loggedToTranscript, false);
  assert.equal(fake.lastToolBatchInput?.log, undefined);

  const invokeBlocked = await sendRpc(8, 'tools/call', {
    name: 'dsh_invoke',
    arguments: { sessionId: 'ses_main', kind: 'tool', toolName: 'plugin_manager', arguments: { action: 'install_bundle' } },
  });
  assert.equal((invokeBlocked.result as { isError?: boolean }).isError, true);
  assert.match(((invokeBlocked.result as { content: { text: string }[] }).content[0]!).text, /security\/tool-blocked/);

  await server.stop();
  await rm(tmpDir, { recursive: true, force: true });
});

test('Compiled dist/plugin/index.js boots via Cordis apply(), enforces unauthorized token denial, and cleans up on dispose', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-agy-dist-test-'));
  const discoveryPath = path.join(tmpDir, 'agy-bridge.json');
  const pipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\dsh-agy-dist-${randomUUID().slice(0, 8)}`
      : path.join(tmpDir, 'dist.sock');

  const fake = createFakeDshContext();
  const disposers: (() => void | Promise<void>)[] = [];
  let registeredGuardCount = 0;

  const ctxWithLifecycle: DshContext = {
    ...fake.ctx,
    tools: {
      ...fake.ctx.tools,
      guard(fn) {
        registeredGuardCount++;
        assert.equal(typeof fn, 'function');
        return () => {
          registeredGuardCount--;
        };
      },
    },
    effect(cb) {
      const cleanup = cb();
      if (typeof cleanup === 'function') disposers.push(cleanup);
      return () => {
        if (typeof cleanup === 'function') void cleanup();
      };
    },
  };

  // Dynamically import the compiled ESM bundle to verify tsc output end-to-end.
  const distPlugin = (await import('../dist/plugin/index.js')) as {
    name: string;
    inject: string[];
    apply: (ctx: DshContext, config?: Record<string, unknown>) => Promise<void>;
  };

  assert.equal(distPlugin.name, 'dsh-agy-bridge');
  assert.ok(!distPlugin.inject.includes('credentials'));
  assert.ok(!distPlugin.inject.includes('settings'));
  assert.ok(!distPlugin.inject.includes('pluginManager'));

  // Wrap in a Cordis-like strict inject Proxy: direct property access to any service
  // not declared in `distPlugin.inject` must throw just like real Cordis runtime.
  const allowedDirectProps = new Set<string | symbol>([
    ...distPlugin.inject,
    'logger',
    'effect',
    'get',
    'inject',
    'then',
  ]);
  const strictCordisCtx = new Proxy(ctxWithLifecycle, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !allowedDirectProps.has(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  await distPlugin.apply(strictCordisCtx, {
    dshHome: tmpDir,
    pipePath,
    discoveryPath,
    auditLog: false,
  });

  assert.equal(registeredGuardCount, 1);

  // Send a raw frame with an invalid bearer token -> must receive bridge/unauthorized.
  const unauthorizedReply = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const sock = net.createConnection(pipePath, () => {
      sock.write(JSON.stringify({ id: 'bad1', token: 'wrong-token', method: 'bridge_ping' }) + '\n');
    });
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        sock.destroy();
        resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      }
    });
    sock.on('error', reject);
  });
  assert.equal(unauthorizedReply.ok, false);
  assert.equal((unauthorizedReply.error as { code: string }).code, 'bridge/unauthorized');

  // Authorized client call succeeds.
  const client = new BridgePipeClient({ discoveryPath });
  const ping = await client.call<{ ok: boolean }>('bridge_ping');
  assert.equal(ping.ok, true);

  // Run Cordis fiber disposal -> guard removed, pipe closed, discovery file deleted.
  for (const dispose of disposers.reverse()) {
    await dispose();
  }
  assert.equal(registeredGuardCount, 0);
  await assert.rejects(() => stat(discoveryPath));
  await rm(tmpDir, { recursive: true, force: true });
});
