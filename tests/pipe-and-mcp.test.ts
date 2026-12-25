import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { McpStdioServer } from '../src/mcp-proxy/index.ts';
import { MCP_TOOLS } from '../src/mcp-proxy/tools.ts';
import { createBridgeHandlers } from '../src/plugin/handlers.ts';
import { BridgePipeServer } from '../src/plugin/pipe-server.ts';
import type { DshAgent, DshContext, DshSessionEvent } from '../src/plugin/dsh-types.ts';
import {
  BridgePipeClient,
  BridgeRpcError,
  MAX_FRAME_BYTES,
  readDiscovery,
  removeDiscoveryIfOwned,
  writeDiscoveryAtomic,
} from '../src/shared/protocol.ts';
import { BridgeTokenScrubber } from '../src/shared/redact.ts';

function createFakeDshContext(): {
  ctx: DshContext;
  events: DshSessionEvent[];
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
    events,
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
  assert.equal(modelsText, JSON.stringify(JSON.parse(modelsText)), 'tools/call JSON must be compact');

  const malformedBefore = responses.length;
  input.write('null\n');
  for (let i = 0; i < 100 && responses.length === malformedBefore; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(responses.length > malformedBefore, 'a null JSON-RPC frame must get an error response');
  const malformedRes = responses[malformedBefore]!;
  assert.equal(malformedRes.id, null);
  assert.equal((malformedRes.error as { code: number }).code, -32600);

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
  const blockedText = ((invokeBlocked.result as { content: { text: string }[] }).content[0]!).text;
  assert.match(blockedText, /security\/tool-blocked/);
  assert.equal(blockedText, JSON.stringify(JSON.parse(blockedText)), 'tool error JSON must be compact');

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

test('v0.2 compact defaults bound workspace, catalog, session list and outline', async () => {
  const fake = createFakeDshContext();
  const ctx = fake.ctx as any;
  const dispatch = createBridgeHandlers(ctx, undefined, path.resolve('C:/tmp/dsh-agy-budget-home'));

  const baseline = {
    items: [
      { workspaceId: 'ws_a', path: 'D:/alpha', title: 'Alpha', sessionIds: ['s1', 's2', 's3'], createdAt: '1', updatedAt: '2' },
      { workspaceId: 'ws_b', path: 'D:/beta', title: 'Beta', sessionIds: ['s4'], createdAt: '1', updatedAt: '3' },
    ],
    archivedSessionIds: ['s2'],
    pinnedSessionIds: ['s1', 's4'],
  };
  ctx.workspaceController.follow = async function* () {
    yield { type: 'baseline', value: baseline };
  };

  const compactWs = await dispatch('dsh_workspace_list', undefined) as any;
  assert.equal(compactWs.count, 2);
  assert.deepEqual(compactWs.workspaces[0], {
    workspaceId: 'ws_a',
    path: 'D:/alpha',
    title: 'Alpha',
    sessionCount: 3,
    updatedAt: '2',
  });
  assert.equal('sessionIds' in compactWs.workspaces[0], false);
  assert.equal(compactWs.archivedSessionIds, undefined);
  assert.equal(compactWs.archivedCount, 1);
  assert.equal(compactWs.pinnedCount, 2);
  const filteredWs = await dispatch('dsh_workspace_list', {
    includeSessionIds: true,
    query: 'BETA',
  }) as any;
  assert.equal(filteredWs.count, 1);
  assert.deepEqual(filteredWs.workspaces[0].sessionIds, ['s4']);
  assert.deepEqual(filteredWs.archivedSessionIds, ['s2']);

  ctx.llm.listProviders = () => [
    { id: 'p1', name: 'Provider One' },
    { id: 'p2', name: 'Provider Two' },
  ];
  ctx.llm.listModels = async (provider: string) =>
    Array.from({ length: 20 }, (_, index) => ({
      provider,
      id: `${provider}-model-${index}`,
      name: `Model ${index}`,
      description: `long model description ${'x'.repeat(200)}`,
      inputModalities: ['text', 'image'],
    }));
  ctx.llm.resolveModelInfo = async (provider: string, model: string) => ({
    provider,
    id: model,
    name: model,
    context: { contextWindow: 128000 },
    reasoning: {
      defaultEffort: 'medium',
      efforts: [
        { id: 'medium', name: 'Medium', description: 'long effort description '.repeat(8) },
        { id: 'high', name: 'High', description: 'long effort description '.repeat(8) },
      ],
    },
  });
  const compactModels = await dispatch('dsh_catalog', { scope: 'models' }) as any;
  assert.equal(compactModels.detail, 'compact');
  assert.equal(compactModels.count, 30);
  assert.equal(compactModels.total, 40);
  assert.equal(compactModels.hasMore, true);
  assert.deepEqual(compactModels.models[0].efforts, ['medium', 'high']);
  assert.equal(compactModels.models[0].description, undefined);
  assert.equal(compactModels.models[0].reasoningEfforts, undefined);
  const fullModels = await dispatch('dsh_catalog', {
    scope: 'models',
    provider: 'p1',
    detail: 'full',
    limit: 3,
    query: 'model-1',
  }) as any;
  assert.ok(fullModels.count <= 3 && fullModels.count > 0);
  assert.ok(fullModels.models.every((model: any) => model.provider === 'p1'));
  assert.equal(typeof fullModels.models[0].description, 'string');
  assert.equal(fullModels.models[0].reasoningEfforts[0].name, 'Medium');

  ctx.tools.getAll = () => [
    {
      name: 'read',
      description: `Read a file ${'d'.repeat(400)}`,
      parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
    },
    { name: 'apply_patch', description: 'Apply a patch', parameters: { type: 'object' } },
    { name: 'pwsh', description: 'Shell', parameters: { type: 'object' } },
  ];
  const compactTools = await dispatch('dsh_catalog', { scope: 'tools', sessionId: 'ses_main' }) as any;
  assert.equal(compactTools.includeSchemas, false);
  assert.deepEqual(compactTools.tools.map((tool: any) => tool.name), ['read', 'apply_patch']);
  assert.equal(compactTools.tools[0].parameters, undefined);
  assert.ok(compactTools.tools[0].description.length <= 220);
  const schemaTool = await dispatch('dsh_catalog', {
    scope: 'tools',
    sessionId: 'ses_main',
    toolName: 'read',
  }) as any;
  assert.equal(schemaTool.includeSchemas, true);
  assert.equal(schemaTool.tools[0].parameters.properties.file_path.type, 'string');
  const queryTool = await dispatch('dsh_catalog', {
    scope: 'tools',
    sessionId: 'ses_main',
    query: 'apply',
  }) as any;
  assert.deepEqual(queryTool.tools.map((tool: any) => tool.name), ['apply_patch']);

  const inventory = {
    entries: [
      { entryId: 'e1', moduleName: 'alpha-plugin', enabled: true, fiberPhase: 'active', meta: { title: 'Alpha', description: 'A'.repeat(500) } },
      { entryId: 'e2', moduleName: 'beta-plugin', enabled: false, fiberPhase: null, meta: { title: 'Beta', description: 'B'.repeat(500) } },
    ],
  };
  const skills = {
    skills: [
      { name: 'deploy', description: 'D'.repeat(500), whenToUse: 'W'.repeat(300), modelInvocable: true },
      { name: 'review', description: 'Review code', modelInvocable: true },
    ],
  };
  ctx.get = (key: string) =>
    key === 'pluginInventory'
      ? { list: async () => inventory }
      : key === 'sessionSkillCatalog'
        ? { list: async () => skills }
        : undefined;
  const queriedPlugins = await dispatch('dsh_catalog', { scope: 'plugins', query: 'alpha' }) as any;
  assert.equal(queriedPlugins.count, 1);
  assert.ok(queriedPlugins.plugins[0].description.length <= 220);
  const queriedSkills = await dispatch('dsh_catalog', { scope: 'skills', sessionId: 'ses_main', query: 'deploy' }) as any;
  assert.equal(queriedSkills.count, 1);
  assert.ok(queriedSkills.skills[0].description.length <= 220);
  const queriedCommands = await dispatch('dsh_catalog', { scope: 'commands', sessionId: 'ses_main', query: 'compact' }) as any;
  assert.equal(queriedCommands.count, 1);
  assert.equal(queriedCommands.commands[0].name, '/compact');

  ctx.sessionController.list = async () => ({
    items: Array.from({ length: 25 }, (_, index) => ({
      sessionId: `s${index}`,
      agentAvailable: false,
      running: false,
      blank: false,
      updatedAt: index,
      projections: {
        kind: 'cached',
        asOfSeq: 1,
        values: {
          title: `Session ${index}`,
          modelSelection: {
            lastUsed: { provider: 'p', model: 'old' },
            next: { provider: 'p', model: 'new', reasoningEffort: 'high' },
          },
        },
      },
    })),
  });
  const listed = await dispatch('dsh_session_list', { includeArchived: true }) as any;
  assert.equal(listed.count, 20);
  assert.equal(listed.total, 25);
  assert.equal(listed.hasMore, true);
  assert.equal(listed.sessions[0].running, undefined);
  assert.equal(listed.sessions[0].archived, undefined);
  assert.deepEqual(listed.sessions[0].modelSelection, {
    provider: 'p',
    model: 'new',
    reasoningEffort: 'high',
  });

  fake.events.push({
    type: 'subagent/catalog',
    seq: fake.events.length,
    time: 2000,
    data: { version: 3, childId: 'child_outline', childCreatedAt: 10, name: 'scout', label: 'Scout', mode: 'continuable' },
  });
  const outline = Array.from({ length: 30 }, (_, index) => ({
    turn: index + 1,
    seq: index * 10,
    prompt: `prompt ${index + 1}`,
    response: `response ${index + 1}`,
  }));
  ctx.sessionController.projections = async () => ({
    kind: 'sequenced',
    asOfSeq: 3,
    values: {
      turnOutline: outline,
      modelSelection: {
        lastUsed: { provider: 'p', model: 'old' },
        next: { provider: 'p', model: 'new' },
      },
    },
  });
  const outlineRes = await dispatch('dsh_session_outline', { sessionId: 'ses_main' }) as any;
  assert.equal(outlineRes.turnOutline.length, 25);
  assert.equal(outlineRes.totalTurns, 30);
  assert.equal(outlineRes.omittedTurns, 5);
  assert.equal(outlineRes.turnOutline[0].turn, 6);
  assert.deepEqual(outlineRes.modelSelection, { provider: 'p', model: 'new' });
  assert.deepEqual(outlineRes.subagents, [
    { childId: 'child_outline', mode: 'continuable', name: 'scout', label: 'Scout', createdAt: 10 },
  ]);
});

test('subagent read isolates parent state and reports paging truncation', async () => {
  const fake = createFakeDshContext();
  const ctx = fake.ctx as any;
  const dispatch = createBridgeHandlers(ctx, undefined, path.resolve('C:/tmp/dsh-agy-subagent-home'));
  ctx.sessionController.state = async () => ({
    cursor: 999,
    active: true,
    running: false,
    queue: [],
    pendingInput: ['approval'],
  });
  const childEvents: DshSessionEvent[] = [
    { type: 'turn/start', seq: 10, time: 1, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 11,
      time: 2,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'child task' }] },
    },
    {
      type: 'assistant/message',
      seq: 12,
      time: 3,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'child working' }] } },
    },
  ];
  ctx.sessionController.events = async () => ({
    cursor: 12,
    hasMore: false,
    records: childEvents.map((event) => ({ type: 'event', event })),
  });
  const child = await dispatch('dsh_session_read', {
    sessionId: 'ses_main',
    subagentChildId: 'child_1',
    subagentMode: 'one-shot',
  }) as any;
  assert.equal(child.cursor, 12);
  assert.equal(child.running, true);
  assert.deepEqual(child.pendingInput, []);
  assert.equal(child.turns[0].items.some((item: any) => item.kind === 'assistant'), true);

  let page = 0;
  ctx.sessionController.events = async () => ({
    cursor: 5000,
    hasMore: true,
    records: [{ type: 'event', event: { type: 'user/message', seq: 4000 - page++, time: 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'old' }] } } }],
  });
  const truncated = await dispatch('dsh_session_read', {
    sessionId: 'ses_main',
    subagentChildId: 'child_2',
    subagentMode: 'continuable',
  }) as any;
  assert.equal(truncated.historyTruncated, true);
});

test('send(wait=true) defaults to digest, drops its own prompt, dedupes delta state, and filters after wait cursor', async () => {
  const fake = createFakeDshContext();
  const ctx = fake.ctx as any;
  const dispatch = createBridgeHandlers(ctx, undefined, path.resolve('C:/tmp/dsh-agy-wait-home'));
  let promptSeq = -1;
  ctx.sessionController.prompt = async (request: any) => {
    const base = fake.events.length;
    promptSeq = base + 1;
    fake.events.push({ type: 'turn/start', seq: base, time: 100, data: { turn: 2 } });
    fake.events.push({
      type: 'user/message',
      seq: base + 1,
      time: 101,
      data: {
        role: 'user',
        source: { kind: 'user', rpcId: request.requestId },
        content: [{ type: 'text', text: 'prompt sent by agy should not echo' }],
      },
    });
    fake.events.push({
      type: 'assistant/message',
      seq: base + 2,
      time: 102,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'the final report' }] } },
    });
    fake.events.push({ type: 'turn/end', seq: base + 3, time: 103, data: { turn: 2, reason: { kind: 'completed' } } });
    return { accepted: true };
  };
  ctx.sessionController.wait = async () => ({
    reason: 'idle',
    state: {
      cursor: fake.events.length - 2,
      active: true,
      running: false,
      queue: [],
      pendingInput: [],
    },
    output: { records: [], truncated: false },
  });
  const result = await dispatch('dsh_session_send', {
    sessionId: 'ses_main',
    text: 'prompt sent by agy should not echo',
    wait: true,
  }) as any;
  assert.equal(result.waitReason, 'idle');
  assert.equal(result.state.cursor, fake.events.length - 2);
  assert.equal(Object.hasOwn(result.delta, 'sessionId'), false);
  assert.equal(Object.hasOwn(result.delta, 'cursor'), false);
  assert.equal(Object.hasOwn(result.delta, 'running'), false);
  assert.equal(Object.hasOwn(result.delta, 'pendingInput'), false);
  const items = result.delta.turns.flatMap((turn: any) => turn.items);
  assert.equal(
    items.some((item: any) => item.kind === 'user' && item.seq === promptSeq),
    false,
  );
  assert.equal(
    items.some((item: any) => item.kind === 'assistant' && item.text === 'the final report'),
    true,
  );
  assert.equal(result.delta.turns[0].endSeq, undefined);
  assert.equal(result.delta.historyTruncated, undefined);
});

test('dsh_invoke truncates oversized payloads and job output default is 12000', async () => {
  const fake = createFakeDshContext();
  const ctx = fake.ctx as any;
  const dispatch = createBridgeHandlers(ctx, undefined, path.resolve('C:/tmp/dsh-agy-invoke-home'));
  ctx.tools.execute = async () => ({
    results: [
      {
        callId: 'c',
        result: {
          isError: false,
          content: [{ type: 'text', text: 'z'.repeat(50_000) }],
          value: { huge: 'v'.repeat(50_000) },
        },
      },
    ],
  });
  const result = await dispatch('dsh_invoke', {
    sessionId: 'ses_main',
    kind: 'tool',
    toolName: 'read_file',
    maxChars: 500,
  }) as any;
  assert.equal(result.truncated, true);
  assert.ok(result.originalChars > 50_000);
  assert.ok(result.preview.length < 500);
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 500);

  // Multibyte UTF-8 payloads must also obey the byte budget even when char count is below maxChars.
  ctx.tools.execute = async () => ({
    results: [
      {
        callId: 'c_utf8',
        result: {
          isError: false,
          content: [{ type: 'text', text: '中'.repeat(400) }],
        },
      },
    ],
  });
  const utf8Result = await dispatch('dsh_invoke', {
    sessionId: 'ses_main',
    kind: 'tool',
    toolName: 'read_file',
    maxChars: 600,
  }) as any;
  assert.equal(utf8Result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(utf8Result), 'utf8') <= 600);

  await assert.rejects(
    () => dispatch('dsh_invoke', { sessionId: 'ses_main', kind: 'tool', toolName: 'pwsh' }),
    (error: unknown) => error instanceof BridgeRpcError && error.code === 'security/tool-blocked',
  );
  await assert.rejects(
    () => dispatch('dsh_invoke', { sessionId: 'ses_main', kind: 'tool', toolName: 'workflow' }),
    (error: unknown) => error instanceof BridgeRpcError && error.code === 'security/tool-blocked',
  );
  await assert.rejects(
    () => dispatch('dsh_invoke', {
      sessionId: 'ses_main',
      kind: 'command',
      commandLine: '/permission danger-full-access',
    }),
    (error: unknown) => error instanceof BridgeRpcError && error.code === 'security/command-blocked',
  );

  ctx.get = (key: string) =>
    key === 'jobController'
      ? {
          follow: async function* () {
            yield { type: 'opened', job: { id: 'job_1' }, from: 0 };
            yield {
              type: 'output',
              chunks: [{ text: 'a'.repeat(10_000) }, { text: 'b'.repeat(10_000) }],
              next: 20_000,
            };
            yield { type: 'status', job: { id: 'job_1', status: 'done' } };
          },
        }
      : undefined;
  const jobResult = await dispatch('dsh_job_manage', {
    sessionId: 'ses_main',
    action: 'read_output',
    jobId: 'job_1',
  }) as any;
  assert.equal(Buffer.byteLength(jobResult.output, 'utf8'), 12_000);
  assert.equal(jobResult.nextOffset, 12_000);
  assert.equal(jobResult.truncated, true);

  const { MCP_TOOLS } = await import('../src/mcp-proxy/tools.ts');
  const jobTool = MCP_TOOLS.find((tool) => tool.name === 'dsh_job_manage')!;
  const maxBytes = (jobTool.inputSchema.properties as any).maxBytes;
  assert.match(maxBytes.description, /default 12000/);
  const waitTool = MCP_TOOLS.find((tool) => tool.name === 'dsh_session_wait')!;
  assert.equal((waitTool.inputSchema.properties as any).timeoutMs.maximum, 150000);
});

test('MCP proxy rejects null frames and caps an unterminated stdin frame at MAX_FRAME_BYTES', async () => {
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
  const server = new McpStdioServer(input, output, { call: async <T>() => ({ ok: true }) as T }, () => {});
  server.start();

  input.write('null\n');
  for (let i = 0; i < 100 && responses.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal((responses[0]!.error as { code: number }).code, -32600);

  input.write('x'.repeat(MAX_FRAME_BYTES + 1));
  for (let i = 0; i < 200 && responses.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(responses.length, 2);
  assert.match(
    (responses[1]!.error as { message: string }).message,
    /exceeds \d+ bytes/,
  );

  // The oversized remainder is discarded through the next newline; the next frame still works.
  input.write('\n{"jsonrpc":"2.0","id":7,"method":"ping"}\n');
  for (let i = 0; i < 100 && responses.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(responses[2]!.id, 7);
  assert.deepEqual(responses[2]!.result, {});
});

test('pipe server converts oversized responses and request frames into correlated errors', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-agy-frame-test-'));
  const discoveryPath = path.join(tmpDir, 'agy-bridge.json');
  const pipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\dsh-agy-frame-${randomUUID().slice(0, 8)}`
      : path.join(tmpDir, 'frame.sock');
  const server = new BridgePipeServer({
    dshHome: tmpDir,
    pipePath,
    discoveryPath,
    auditLog: false,
    scrubber: new BridgeTokenScrubber(),
    dispatch: async () => ({ huge: 'x'.repeat(MAX_FRAME_BYTES + 100) }),
  });
  await server.start();
  try {
    const client = new BridgePipeClient({ discoveryPath });
    await assert.rejects(
      () => client.call('bridge_ping'),
      (error: unknown) => error instanceof BridgeRpcError && error.code === 'bridge/response-too-large',
    );

    const discovery = await readDiscovery(discoveryPath);
    const requestId = 'oversized-request-id';
    const rawReply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const socket = net.createConnection(pipePath, () => {
        const frame = JSON.stringify({
          id: requestId,
          token: discovery.token,
          method: 'bridge_ping',
          params: 'y'.repeat(MAX_FRAME_BYTES + 100),
        });
        socket.write(`${frame}\n`);
      });
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline !== -1) {
          socket.destroy();
          resolve(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
        }
      });
      socket.on('error', reject);
    });
    assert.equal(rawReply.id, requestId);
    assert.equal((rawReply.error as { code: string }).code, 'bridge/frame-overflow');
  } finally {
    await server.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('discovery lock prevents a stale stop from deleting a newer discovery and failed start cleans up', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-agy-discovery-test-'));
  try {
    const discoveryPath = path.join(tmpDir, 'agy-bridge.json');
    const infoA = {
      version: 1 as const,
      pipePath: '\\\\.\\pipe\\old',
      token: 'a'.repeat(43),
      pid: 1,
      startedAt: 1,
      dshHome: tmpDir,
    };
    const infoB = { ...infoA, pipePath: '\\\\.\\pipe\\new', token: 'b'.repeat(43), pid: 2, startedAt: 2 };
    await writeDiscoveryAtomic(discoveryPath, infoA);
    await Promise.all([
      removeDiscoveryIfOwned(discoveryPath, infoA.token),
      writeDiscoveryAtomic(discoveryPath, infoB),
    ]);
    assert.equal((await readDiscovery(discoveryPath)).token, infoB.token);

    const blocker = path.join(tmpDir, 'not-a-directory');
    await writeFile(blocker, 'x', 'utf8');
    const pipePath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\dsh-agy-cleanup-${randomUUID().slice(0, 8)}`
        : path.join(tmpDir, 'cleanup.sock');
    const failing = new BridgePipeServer({
      dshHome: tmpDir,
      pipePath,
      discoveryPath: path.join(blocker, 'agy-bridge.json'),
      auditLog: false,
      scrubber: new BridgeTokenScrubber(),
      dispatch: async () => ({}),
    });
    await assert.rejects(() => failing.start());
    const recovered = new BridgePipeServer({
      dshHome: tmpDir,
      pipePath,
      discoveryPath: path.join(tmpDir, 'recovered.json'),
      auditLog: false,
      scrubber: new BridgeTokenScrubber(),
      dispatch: async () => ({ recovered: true }),
    });
    await recovered.start();
    const client = new BridgePipeClient({ discoveryPath: path.join(tmpDir, 'recovered.json') });
    assert.deepEqual(await client.call('bridge_ping'), { recovered: true });
    await recovered.stop();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
