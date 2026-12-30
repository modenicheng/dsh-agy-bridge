import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildAgyRegisterParamsFromEnv,
  buildAgyRegisterParamsFromHook,
  runAgyRegister,
} from '../src/cli/agy-register.ts';
import {
  AgyReverseError,
  AgyReverseService,
  isAgyLoopbackAddress,
  normalizeAgyLoopbackAddress,
  summarizeAgyConversation,
} from '../src/plugin/agy-client.ts';
import {
  AGY_TOOL_NAMES,
  AGY_TOOL_TIMEOUT_MS,
  createAgyTools,
  registerAgyTools,
  type AgyToolDefinition,
} from '../src/plugin/agy-tools.ts';
import {
  agyTranscriptPath,
  listAgyArtifacts,
  readAgyTranscript,
} from '../src/plugin/agy-transcript.ts';
import { MCP_TOOLS } from '../src/mcp-proxy/tools.ts';
import { BridgePipeServer } from '../src/plugin/pipe-server.ts';
import { BridgeTokenScrubber } from '../src/shared/redact.ts';
import type { BridgeMethod } from '../src/shared/types.ts';
import { BRIDGE_VERSION } from '../src/shared/version.ts';

const SECRET_TOKEN = 'csrf-secret-token-0123456789abcdef';

interface MockRequestRecord {
  readonly method: string;
  readonly body: Record<string, unknown>;
  readonly headers: http.IncomingHttpHeaders;
}

interface MockReply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

type MockHandler = (
  method: string,
  body: Record<string, unknown>,
  req: http.IncomingMessage,
) => MockReply | Promise<MockReply>;

interface MockAgyServer {
  readonly address: string;
  readonly requests: MockRequestRecord[];
  setHandler(handler: MockHandler): void;
  close(): Promise<void>;
}

async function startMockAgy(handler: MockHandler): Promise<MockAgyServer> {
  let currentHandler = handler;
  const requests: MockRequestRecord[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      raw += chunk;
    });
    req.on('end', () => {
      void (async () => {
        let body: Record<string, unknown> = {};
        try {
          const parsed: unknown = raw.trim().length > 0 ? JSON.parse(raw) : {};
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          // Keep body={} and let mock handlers assert what they need.
        }
        const method = (req.url ?? '').split('/').pop() ?? '';
        requests.push({ method, body, headers: req.headers });
        let reply: MockReply;
        try {
          reply = await currentHandler(method, body, req);
        } catch {
          reply = { status: 500, body: { message: 'mock handler failed' } };
        }
        if (res.destroyed) return;
        try {
          res.writeHead(reply.status ?? 200, {
            'content-type': 'application/json',
            ...(reply.headers ?? {}),
          });
          if (reply.body === undefined) res.end();
          else if (typeof reply.body === 'string') res.end(reply.body);
          else res.end(JSON.stringify(reply.body));
        } catch {
          // The client may abort mid-flight (cancellation tests).
        }
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    address: `127.0.0.1:${address.port}`,
    requests,
    setHandler(next) {
      currentHandler = next;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-agy-reverse-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function conversation(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    metadata: {
      createTime: '2026-01-01T00:00:00Z',
      projectId: 'proj-1',
      environmentId: 'env-1',
      tags: ['metadata-tag'],
    },
    annotations: {
      title: `Title ${id}`,
      archived: false,
      pinned: false,
      starred: false,
      tags: ['annotation-tag'],
    },
    state: {
      summary: `Summary ${id}`,
      runState: 'RUN_STATE_IDLE',
      updateTime: '2026-01-01T00:00:01Z',
    },
    ...overrides,
  };
}

function conversationDir(appDataDir: string, conversationId: string): string {
  return path.dirname(path.dirname(path.dirname(agyTranscriptPath(appDataDir, conversationId))));
}

async function writeTranscript(
  appDataDir: string,
  conversationId: string,
  lines: readonly Record<string, unknown>[],
): Promise<string> {
  const file = agyTranscriptPath(appDataDir, conversationId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
  return file;
}

async function writeArtifact(
  appDataDir: string,
  conversationId: string,
  name: string,
  content = 'artifact',
): Promise<void> {
  const file = path.join(conversationDir(appDataDir, conversationId), name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
}

function transcriptLine(
  step: number,
  type: string,
  content: string | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    step_index: step,
    type,
    status: 'DONE',
    created_at: `2026-01-01T00:00:${String(step).padStart(2, '0')}Z`,
    ...(content === undefined ? {} : { content }),
    ...extra,
  };
}

function toolByName(tools: readonly AgyToolDefinition[], name: string): AgyToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `missing tool ${name}`);
  return tool;
}

function captureStdout(): { writable: Writable; state: { output: string } } {
  const state = { output: '' };
  const writable = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      state.output += chunk.toString();
      callback();
    },
  });
  return { writable, state };
}

function spawnCaptured(
  command: string,
  args: readonly string[],
  options: { readonly input: string; readonly env: NodeJS.ProcessEnv },
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.end(options.input);
  });
}

test('loopback-only AGY LS address validation rejects SSRF and non-canonical forms', () => {
  for (const valid of ['localhost:1234', '127.0.0.1:1', '[::1]:65535', 'LOCALHOST:8080']) {
    assert.equal(isAgyLoopbackAddress(valid), true, valid);
  }
  assert.equal(normalizeAgyLoopbackAddress('LOCALHOST:08080'), 'localhost:8080');
  assert.equal(normalizeAgyLoopbackAddress('[::1]:1234'), '[::1]:1234');

  const rejected: unknown[] = [
    'example.com:443',
    '192.168.1.10:1234',
    '127.0.0.2:1234',
    'localhost.evil:1234',
    'localhost:1234/path',
    'http://localhost:1234',
    'https://127.0.0.1:1234',
    'user@localhost:1234',
    'localhost:0',
    'localhost:65536',
    'localhost:123456',
    'localhost',
    'localhost:',
    ' localhost:1234',
    'localhost:1234 ',
    '[::ffff:127.0.0.1]:1234',
    '0.0.0.0:1234',
    '',
    null,
    1234,
  ];
  for (const invalid of rejected) {
    assert.equal(isAgyLoopbackAddress(invalid), false, JSON.stringify(invalid));
    assert.throws(
      () => normalizeAgyLoopbackAddress(invalid),
      (error: unknown) =>
        error instanceof AgyReverseError && error.code === 'agy/invalid-address',
    );
  }
});

test('AgyReverseService keeps CSRF in memory, scrubs responses/errors, supports env fallback and replacement', async (t) => {
  const mock = await startMockAgy((method, body) => {
    if (method === 'CreateConversation') {
      return {
        body: {
          conversation: conversation('conv-secret', {
            annotations: {
              title: `leaked ${SECRET_TOKEN}`,
              tags: ['ok'],
            },
            state: {
              summary: `summary ${SECRET_TOKEN}`,
              runState: 'RUN_STATE_IDLE',
              updateTime: '2026-01-01T00:00:01Z',
            },
          }),
        },
      };
    }
    if (method === 'ListConversations') {
      return { body: { conversations: [conversation('conv-list')], nextPageToken: 'tok-next' } };
    }
    if (method === 'GetConversation') {
      const id = String(body.conversationId ?? '');
      return { body: conversation(id) };
    }
    if (method === 'UpdateConversation') {
      const annotations = body.annotations as Record<string, unknown>;
      return {
        body: conversation(String(body.conversationId ?? ''), { annotations }),
      };
    }
    return { status: 404, body: { message: 'not found' } };
  });
  t.after(async () => {
    await mock.close();
  });

  const scrubber = new BridgeTokenScrubber();
  const service = new AgyReverseService({ scrubber, env: {}, now: () => 1_700_000_000_000 });
  t.after(() => service.dispose());

  assert.equal(service.status().agyReverseConnected, false);
  assert.throws(
    () =>
      service.registerEndpoint({
        lsAddress: 'http://127.0.0.1:1234',
        csrfToken: SECRET_TOKEN,
      }),
    (error: unknown) =>
      error instanceof AgyReverseError && error.code === 'agy/invalid-address',
  );
  assert.equal(scrubber.scrubString(SECRET_TOKEN), SECRET_TOKEN);

  const registration = service.registerEndpoint({
    lsAddress: mock.address,
    csrfToken: SECRET_TOKEN,
    appDataDir: 'C:\\tmp\\agy-data',
    projectId: 'proj-a',
    conversationId: 'conv-default',
    workspacePaths: ['C:\\work\\a', 'C:\\work\\a'],
  });
  assert.equal(registration.agyReverseConnected, true);
  assert.equal(registration.agyLsAddress, mock.address);
  assert.equal(registration.agyLastRegisteredAt, 1_700_000_000_000);
  assert.equal('csrfToken' in registration, false);
  assert.equal(JSON.stringify(registration).includes(SECRET_TOKEN), false);
  assert.equal(scrubber.scrubString(SECRET_TOKEN), '[REDACTED_BRIDGE_TOKEN]');
  assert.deepEqual(service.agyWorkspacePaths, ['C:\\work\\a']);
  assert.equal(service.agyProjectId, 'proj-a');
  assert.equal(service.agyConversationId, 'conv-default');

  const created = await service.createConversation({
    prompt: [{ text: 'hello agy' }],
    tags: ['alpha'],
  });
  assert.equal(created.conversation.id, 'conv-secret');
  assert.equal(JSON.stringify(created).includes(SECRET_TOKEN), false);
  assert.match(JSON.stringify(created), /\[REDACTED_BRIDGE_TOKEN\]/);
  assert.equal(service.scrub(SECRET_TOKEN), '[REDACTED_BRIDGE_TOKEN]');
  // Short tokens are also scrubbed by the service's local fallback, even though
  // BridgeTokenScrubber intentionally ignores values shorter than 16 chars.
  const shortSecret = 'short';
  service.registerEndpoint({
    lsAddress: mock.address,
    csrfToken: shortSecret,
    appDataDir: 'C:\\tmp\\agy-data',
  });
  assert.equal(service.scrub(`value=${shortSecret}`), 'value=[REDACTED_BRIDGE_TOKEN]');
  assert.equal(scrubber.scrubString(SECRET_TOKEN), SECRET_TOKEN);

  service.registerEndpoint({
    lsAddress: mock.address,
    csrfToken: SECRET_TOKEN,
    appDataDir: 'C:\\tmp\\agy-data',
    projectId: 'proj-a',
  });
  await service.createConversation({ model: 'flash' });
  const createRequest = mock.requests.find((request) => request.method === 'CreateConversation');
  assert.ok(createRequest);
  assert.equal(createRequest.headers['connect-protocol-version'], '1');
  assert.equal(createRequest.headers['x-antigravity-csrf-token'], SECRET_TOKEN);
  assert.match(String(createRequest.headers['content-type']), /^application\/json/);
  assert.equal(createRequest.body.model, 'flash');
  assert.equal(createRequest.body.projectId, 'proj-a');

  const listed = await service.listConversations({ pageSize: 5, tags: ['alpha'] });
  assert.equal(listed.conversations.length, 1);
  assert.equal(listed.nextPageToken, 'tok-next');
  assert.equal(service.status().agyLsAddress, mock.address);

  service.registerEndpoint({
    lsAddress: mock.address,
    csrfToken: SECRET_TOKEN,
    appDataDir: 'C:\\tmp\\agy-data',
  });
  mock.setHandler((method) => {
    if (method === 'ListConversations') {
      return { status: 400, body: { message: `bad secret ${SECRET_TOKEN}` } };
    }
    return { status: 500, body: { message: 'unexpected' } };
  });
  await assert.rejects(
    () => service.listConversations(),
    (error: unknown) => {
      assert.ok(error instanceof AgyReverseError);
      assert.equal(error.code, 'agy/http-error');
      assert.equal(error.message.includes(SECRET_TOKEN), false);
      assert.match(error.message, /\[REDACTED_BRIDGE_TOKEN\]/);
      return true;
    },
  );

  // Replacement unregisters the old token; dispose unregisters the current one.
  const replacement = 'replacement-token-0123456789';
  service.registerEndpoint({ lsAddress: mock.address, csrfToken: replacement });
  assert.equal(scrubber.scrubString(SECRET_TOKEN), SECRET_TOKEN);
  assert.equal(scrubber.scrubString(replacement), '[REDACTED_BRIDGE_TOKEN]');
  service.dispose();
  assert.equal(service.status().agyReverseConnected, false);
  assert.equal(scrubber.scrubString(replacement), replacement);
  assert.equal(service.scrub(`x${replacement}`), `x${replacement}`);

  // Env fallback works without any Pipe registration and still shares the scrubber.
  mock.setHandler((method) => {
    if (method === 'ListConversations') {
      return { body: { conversations: [conversation('conv-env')] } };
    }
    return { status: 404, body: { message: 'not found' } };
  });
  const envService = new AgyReverseService({
    env: {
      ANTIGRAVITY_LS_ADDRESS: mock.address,
      ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
      ANTIGRAVITY_PROJECT_ID: 'proj-env',
      ANTIGRAVITY_CONVERSATION_ID: 'conv-env-default',
    },
  });
  t.after(() => envService.dispose());
  assert.equal(envService.status().agyReverseConnected, true);
  assert.equal(envService.status().agyLsAddress, mock.address);
  assert.equal(JSON.stringify(envService.status()).includes(SECRET_TOKEN), false);
  const envListed = await envService.listConversations();
  assert.equal(envListed.conversations[0]?.id, 'conv-env');
  const lastList = [...mock.requests].reverse().find((request) => request.method === 'ListConversations');
  assert.equal(lastList?.body.projectId, 'proj-env');
});

test('AgyReverseService rejects redirects so a loopback endpoint cannot forward the CSRF header', async (t) => {
  const target = await startMockAgy(() => ({ body: { conversations: [] } }));
  t.after(async () => {
    await target.close();
  });
  const redirector = await startMockAgy(() => ({
    status: 302,
    headers: { location: `http://${target.address}/product.v1.ConversationService/ListConversations` },
    body: {},
  }));
  t.after(async () => {
    await redirector.close();
  });
  const service = new AgyReverseService({ env: {} });
  t.after(() => service.dispose());
  service.registerEndpoint({ lsAddress: redirector.address, csrfToken: SECRET_TOKEN });
  await assert.rejects(
    () => service.listConversations(),
    (error: unknown) =>
      error instanceof AgyReverseError &&
      error.code === 'agy/network-error' &&
      !error.message.includes(SECRET_TOKEN),
  );
  assert.equal(target.requests.length, 0);
});

test('five native AGY tools cover create/list/wait/read/manage with true cancellation and bounded transcript reads', async (t) => {
  const appDataDir = await makeTempDir(t);
  const getCounts = new Map<string, number>();
  let nextCreateId = 'conv-create-1';
  const updates: Record<string, unknown>[] = [];
  const mock = await startMockAgy((method, body) => {
    if (method === 'CreateConversation') {
      const id = nextCreateId;
      nextCreateId = 'conv-create-2';
      return {
        body: {
          conversation: conversation(id, {
            annotations: { title: String(body.title ?? 'Created'), tags: body.tags ?? [] },
            metadata: {
              projectId: body.projectId ?? 'proj-1',
              tags: body.tags ?? [],
            },
            state: {
              summary: `Summary ${id}`,
              runState: 'RUN_STATE_IDLE',
              updateTime: '2026-01-01T00:00:01Z',
            },
          }),
        },
      };
    }
    if (method === 'ListConversations') {
      return {
        body: {
          conversations: [
            conversation('conv-list-1', {
              annotations: { title: 'Listed', pinned: true, tags: ['tag-a'] },
              state: { summary: 'Listed summary', runState: 'RUN_STATE_IDLE' },
              secretWireField: 'must-not-leak',
            }),
          ],
          nextPageToken: 'page-2',
        },
      };
    }
    if (method === 'GetConversation') {
      const id = String(body.conversationId ?? '');
      const count = (getCounts.get(id) ?? 0) + 1;
      getCounts.set(id, count);
      if (id === 'conv-wait' && count <= 2) {
        return { body: conversation(id, { state: { runState: 'RUN_STATE_RUNNING' } }) };
      }
      if (id === 'conv-slow') {
        return { body: conversation(id, { state: { runState: 'RUN_STATE_RUNNING' } }) };
      }
      return {
        body: conversation(id, {
          annotations: { title: id === 'conv-read' ? 'Read title' : `Title ${id}`, tags: ['x'] },
          state: {
            summary: `Summary ${id}`,
            runState: 'RUN_STATE_IDLE',
            updateTime: '2026-01-01T00:00:01Z',
          },
        }),
      };
    }
    if (method === 'UpdateConversation') {
      const annotations = (body.annotations ?? {}) as Record<string, unknown>;
      updates.push(annotations);
      return {
        body: conversation(String(body.conversationId ?? ''), {
          annotations: {
            title: `Updated ${String(body.conversationId ?? '')}`,
            archived: annotations.archived,
            pinned: annotations.pinned,
            starred: annotations.starred,
            tags: annotations.tags,
          },
        }),
      };
    }
    return { status: 404, body: { message: 'unknown method' } };
  });
  t.after(async () => {
    await mock.close();
  });

  await writeTranscript(appDataDir, 'conv-create-1', [
    transcriptLine(0, 'USER_INPUT', '<USER_REQUEST>create test</USER_REQUEST>'),
    transcriptLine(1, 'PLANNER_RESPONSE', 'created final reply'),
  ]);
  await writeTranscript(appDataDir, 'conv-create-2', [
    transcriptLine(0, 'USER_INPUT', 'create wait prompt'),
    transcriptLine(1, 'PLANNER_RESPONSE', 'waited create final'),
  ]);
  await writeTranscript(appDataDir, 'conv-read', [
    transcriptLine(0, 'USER_INPUT', '<USER_REQUEST>read prompt</USER_REQUEST>'),
    transcriptLine(1, 'PLANNER_RESPONSE', undefined, { tool_calls: [{ name: 'run_command' }] }),
    transcriptLine(2, 'PLANNER_RESPONSE', 'read middle answer'),
    transcriptLine(3, 'GENERIC', 'tool output must be excluded from turns'),
    transcriptLine(4, 'PLANNER_RESPONSE', 'read final answer'),
  ]);
  await writeTranscript(appDataDir, 'conv-wait', [
    transcriptLine(0, 'USER_INPUT', 'wait prompt'),
    transcriptLine(1, 'PLANNER_RESPONSE', 'wait final answer'),
  ]);
  await writeArtifact(appDataDir, 'conv-wait', 'wait-result.md');
  await writeArtifact(appDataDir, 'conv-read', 'read-result.md');
  await writeArtifact(appDataDir, 'conv-read', 'notes.txt');

  const scrubber = new BridgeTokenScrubber();
  const service = new AgyReverseService({ scrubber, env: {}, now: () => 1234 });
  t.after(() => service.dispose());
  service.registerEndpoint({
    lsAddress: mock.address,
    csrfToken: SECRET_TOKEN,
    appDataDir,
    projectId: 'proj-1',
  });
  const tools = createAgyTools(service, { pollIntervalMs: 5 });
  assert.deepEqual(tools.map((tool) => tool.name), [...AGY_TOOL_NAMES]);
  for (const tool of tools) {
    assert.equal(tool.output.schema.type, 'object');
    assert.equal(typeof tool.output.render, 'function');
    assert.equal(tool.host, 'independent');
  }
  const createTool = toolByName(tools, 'agy_conversation_create');
  const listTool = toolByName(tools, 'agy_conversation_list');
  const waitTool = toolByName(tools, 'agy_conversation_wait');
  const readTool = toolByName(tools, 'agy_conversation_read');
  const manageTool = toolByName(tools, 'agy_conversation_manage');
  assert.equal(createTool.output.timeoutMs, AGY_TOOL_TIMEOUT_MS);
  assert.equal(waitTool.output.timeoutMs, AGY_TOOL_TIMEOUT_MS);
  assert.equal(createTool.timeoutMs, AGY_TOOL_TIMEOUT_MS);
  assert.equal(waitTool.timeoutMs, AGY_TOOL_TIMEOUT_MS);

  // create(wait=false): default model is flash and prompt/title/tags/project are forwarded.
  const created = (await createTool.execute({
    prompt: 'hello from DSH',
    title: 'Created title',
    tags: ['dsh'],
    projectId: 'proj-1',
  })) as Record<string, any>;
  assert.equal(created.waited, false);
  assert.equal(created.conversation.id, 'conv-create-1');
  const createRequest = [...mock.requests].reverse().find((request) => request.method === 'CreateConversation');
  assert.equal(createRequest?.body.model, 'flash');
  assert.deepEqual(createRequest?.body.prompt, [{ text: 'hello from DSH' }]);
  assert.deepEqual(createRequest?.body.tags, ['dsh']);
  assert.equal(createRequest?.body.title, 'Created title');
  assert.equal(createRequest?.body.projectId, 'proj-1');

  // create(wait=true): waits for idle then returns the final reply and artifact names.
  const createdWait = (await createTool.execute({
    prompt: 'wait for this',
    title: 'Wait creation',
    wait: true,
    timeoutMs: 2000,
    detail: 'final_only',
  })) as Record<string, any>;
  assert.equal(createdWait.waited, true);
  assert.equal(createdWait.timedOut, false);
  assert.equal(createdWait.conversation.id, 'conv-create-2');
  assert.equal(createdWait.finalResponse, 'waited create final');
  assert.ok(Array.isArray(createdWait.artifacts));
  assert.equal(typeof createTool.output.render({}, createdWait)[0], 'object');
  assert.equal(JSON.parse(createTool.output.render({}, createdWait)[0]!.text).waited, true);

  // list: compact allowlisted summaries with tags/filters and next page token.
  const listed = (await listTool.execute({
    pageSize: 5,
    tags: ['tag-a'],
    includeArchived: true,
  })) as Record<string, any>;
  assert.equal(listed.count, 1);
  assert.equal(listed.nextPageToken, 'page-2');
  assert.equal(listed.conversations[0].id, 'conv-list-1');
  assert.equal(listed.conversations[0].pinned, true);
  assert.equal('secretWireField' in listed.conversations[0], false);
  const listRequest = [...mock.requests].reverse().find((request) => request.method === 'ListConversations');
  assert.equal(listRequest?.body.pageSize, 5);
  assert.deepEqual(listRequest?.body.tags, ['tag-a']);
  assert.equal(listRequest?.body.includeArchived, true);

  // wait: polls RUNNING -> IDLE and attaches final reply + artifacts.
  const waited = (await waitTool.execute({
    conversationId: 'conv-wait',
    timeoutMs: 2000,
    detail: 'final_only',
  })) as Record<string, any>;
  assert.equal(waited.timedOut, false);
  assert.equal(waited.conversation.id, 'conv-wait');
  assert.equal(waited.finalResponse, 'wait final answer');
  assert.deepEqual(waited.artifacts, ['wait-result.md']);
  assert.ok((getCounts.get('conv-wait') ?? 0) >= 3);

  const timedOut = (await waitTool.execute({
    conversationId: 'conv-slow',
    timeoutMs: 30,
  })) as Record<string, any>;
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.conversation.id, 'conv-slow');

  const controller = new AbortController();
  const abortPromise = waitTool.execute(
    { conversationId: 'conv-slow', timeoutMs: 5000 },
    { signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(
    abortPromise,
    (error: unknown) =>
      error instanceof AgyReverseError && error.code === 'agy/aborted',
  );

  // read: metadata + transcript + artifacts, with detail and step paging.
  const readFinal = (await readTool.execute({ conversationId: 'conv-read' })) as Record<string, any>;
  assert.equal(readFinal.conversation.id, 'conv-read');
  assert.equal(readFinal.finalResponse, 'read final answer');
  assert.deepEqual(readFinal.artifacts, ['notes.txt', 'read-result.md']);
  const readTurns = (await readTool.execute({
    conversationId: 'conv-read',
    detail: 'turns',
    afterStepIndex: 0,
  })) as Record<string, any>;
  assert.deepEqual(
    readTurns.steps.map((step: Record<string, unknown>) => step.text),
    ['read middle answer', 'read final answer'],
  );
  assert.equal(readTurns.steps[0].role, 'assistant');
  assert.equal(JSON.stringify(readTurns).includes('tool output must be excluded'), false);
  const readCompact = (await readTool.execute({
    conversationId: 'conv-read',
    detail: 'compact',
  })) as Record<string, any>;
  assert.deepEqual(
    readCompact.steps.map((step: Record<string, unknown>) => step.text),
    ['read prompt', 'read middle answer', 'read final answer'],
  );
  const bounded = (await readTool.execute({
    conversationId: 'conv-read',
    detail: 'turns',
    maxChars: 500,
  })) as Record<string, any>;
  assert.equal(bounded.truncated, true);

  // manage: UpdateConversation annotations only (archive, never delete).
  const managed = (await manageTool.execute({
    conversationId: 'conv-read',
    title: 'Renamed by DSH',
    archived: true,
    tags: ['kept'],
  })) as Record<string, any>;
  assert.equal(managed.conversation.id, 'conv-read');
  assert.deepEqual(updates.at(-1), {
    title: 'Renamed by DSH',
    archived: true,
    tags: ['kept'],
  });
  assert.equal('deleteConversation' in service, false);
  assert.equal('DeleteConversation' in service, false);
  assert.equal(JSON.stringify(manageTool.parameters).includes('delete'), false);
  await assert.rejects(() => manageTool.execute({ conversationId: 'conv-read' }));
  await assert.rejects(
    () => manageTool.execute({ conversationId: '../escape', archived: true }),
    (error: unknown) =>
      error instanceof AgyReverseError && error.code === 'agy/bad-conversation-id',
  );

  // No AGY reverse tool (or internal registration method) is exposed over MCP.
  for (const name of [...AGY_TOOL_NAMES, 'agy_register_endpoint']) {
    assert.equal(MCP_TOOLS.some((tool) => tool.name === name), false, name);
  }
});

test('registerAgyTools uses ctx.effect and gracefully skips hosts without tools.register', (t) => {
  const reverse = new AgyReverseService({ env: {} });
  t.after(() => reverse.dispose());
  const registered: string[] = [];
  const effectLabels: string[] = [];
  const disposers: (() => void)[] = [];
  const toolsService = {
    register(this: unknown, tool: AgyToolDefinition) {
      // Cordis service proxies rely on method-call `this` binding (`ctx.tools.register(tool)`).
      assert.equal(this, toolsService, 'tools.register must be invoked with toolsService as receiver');
      registered.push(tool.name);
      return () => {
        registered.push(`disposed:${tool.name}`);
      };
    },
  };
  const host = {
    tools: toolsService,
    effect(callback: () => void | (() => void | Promise<void>), label?: string) {
      effectLabels.push(label ?? '');
      const dispose = callback();
      if (typeof dispose === 'function') disposers.push(dispose as () => void);
      return dispose;
    },
  };
  const tools = registerAgyTools(host, reverse);
  assert.equal(tools.length, 5);
  assert.deepEqual(registered, [...AGY_TOOL_NAMES]);
  assert.deepEqual(effectLabels, AGY_TOOL_NAMES.map((name) => `dsh-agy-bridge: ${name}`));
  for (const dispose of disposers) dispose();
  assert.equal(registered.filter((name) => name.startsWith('disposed:')).length, 5);

  // Older/partial hosts without register must not throw and still receive the definitions.
  const skipped = registerAgyTools({ tools: {} }, reverse);
  assert.equal(skipped.length, 5);
  assert.deepEqual(skipped.map((tool) => tool.name), [...AGY_TOOL_NAMES]);
});

test('agy-transcript validates conversation ids, tolerates missing transcripts, skips scratch/system files and scrubs tokens', async (t) => {
  const appDataDir = await makeTempDir(t);
  const validId = '11111111-1111-4111-8111-111111111111';
  for (const bad of ['../x', 'a/b', 'a\\b', '..', '.', '%2e%2e', 'abc def', 'a_b', '']) {
    await assert.rejects(
      () => readAgyTranscript({ appDataDir, conversationId: bad }),
      (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        (error as { readonly code?: unknown }).code === 'agy/bad-conversation-id',
      bad,
    );
  }

  // Missing transcript: metadata-only result, still lists artifacts.
  await writeArtifact(appDataDir, validId, 'report.md', '# report');
  await writeArtifact(appDataDir, validId, 'notes.txt', 'notes');
  await writeArtifact(appDataDir, validId, 'scratch/ignored.md', 'ignored');
  await writeArtifact(appDataDir, validId, '.system_generated/ignored.md', 'ignored');
  await mkdir(path.join(conversationDir(appDataDir, validId), 'nested'), { recursive: true });
  await writeFile(path.join(conversationDir(appDataDir, validId), 'nested', 'ignored.md'), 'ignored');
  assert.deepEqual(await listAgyArtifacts(appDataDir, validId), ['notes.txt', 'report.md']);
  const missing = await readAgyTranscript({ appDataDir, conversationId: validId });
  assert.equal(missing.transcriptAvailable, false);
  assert.equal(missing.totalSteps, 0);
  assert.deepEqual(missing.artifacts, ['notes.txt', 'report.md']);
  assert.equal(missing.finalResponse, undefined);

  // Scrubber covers transcript text and artifact names, without leaking the token.
  const scrubber = new BridgeTokenScrubber();
  scrubber.register(SECRET_TOKEN);
  const scrubId = '22222222-2222-4222-8222-222222222222';
  await writeTranscript(appDataDir, scrubId, [
    transcriptLine(0, 'USER_INPUT', `prompt ${SECRET_TOKEN}`),
    transcriptLine(1, 'PLANNER_RESPONSE', `answer ${SECRET_TOKEN}`),
  ]);
  await writeArtifact(appDataDir, scrubId, `artifact-${SECRET_TOKEN}.md`);
  const scrubbed = await readAgyTranscript({
    appDataDir,
    conversationId: scrubId,
    scrubber,
    detail: 'turns',
  });
  const serialized = JSON.stringify(scrubbed);
  assert.equal(serialized.includes(SECRET_TOKEN), false);
  assert.match(serialized, /\[REDACTED_BRIDGE_TOKEN\]/);
  assert.match(scrubbed.artifacts[0] ?? '', /^artifact-\[REDACTED_BRIDGE_TOKEN\]\.md$/);
});

test('agy-transcript detail modes, afterStepIndex, dedupe, compact clipping and dual char/byte budgets', async (t) => {
  const appDataDir = await makeTempDir(t);
  const id = '33333333-3333-4333-8333-333333333333';
  await writeTranscript(appDataDir, id, [
    transcriptLine(0, 'USER_INPUT', '<USER_REQUEST>first user</USER_REQUEST>\n<ADDITIONAL_METADATA>skip</ADDITIONAL_METADATA>'),
    transcriptLine(1, 'PLANNER_RESPONSE', undefined, { tool_calls: [{ name: 'tool-only' }] }),
    transcriptLine(2, 'PLANNER_RESPONSE', 'first assistant'),
    transcriptLine(3, 'GENERIC', 'tool output'),
    transcriptLine(4, 'USER_INPUT', 'second user'),
    transcriptLine(5, 'PLANNER_RESPONSE', 'second assistant'),
    // Duplicate step_index: the last occurrence wins, as in compaction replays.
    transcriptLine(5, 'PLANNER_RESPONSE', 'second assistant (latest)'),
    transcriptLine(6, 'PLANNER_RESPONSE', 'final assistant after cursor'),
  ]);

  const finalOnly = await readAgyTranscript({
    appDataDir,
    conversationId: id,
    detail: 'final_only',
  });
  assert.equal(finalOnly.finalResponse, 'final assistant after cursor');
  assert.equal(finalOnly.finalStepIndex, 6);
  assert.equal(finalOnly.steps, undefined);
  assert.equal(finalOnly.totalSteps, 7);

  const after = await readAgyTranscript({
    appDataDir,
    conversationId: id,
    detail: 'final_only',
    afterStepIndex: 2,
  });
  assert.equal(after.finalResponse, 'final assistant after cursor');
  assert.equal(after.afterStepIndex, 2);

  const turns = await readAgyTranscript({
    appDataDir,
    conversationId: id,
    detail: 'turns',
  });
  assert.deepEqual(
    turns.steps?.map((step) => [step.role, step.text]),
    [
      ['user', 'first user'],
      ['assistant', 'first assistant'],
      ['user', 'second user'],
      ['assistant', 'second assistant (latest)'],
      ['assistant', 'final assistant after cursor'],
    ],
  );
  assert.equal(turns.steps?.some((step) => step.text.includes('ADDITIONAL_METADATA')), false);
  assert.equal(turns.steps?.some((step) => step.text.includes('tool output')), false);

  const compact = await readAgyTranscript({
    appDataDir,
    conversationId: id,
    detail: 'compact',
  });
  assert.equal(compact.steps?.length, 5);

  // A many-step + multibyte transcript must obey BOTH character and UTF-8 byte ceilings.
  const bigId = '44444444-4444-4444-8444-444444444444';
  await writeTranscript(appDataDir, bigId, [
    transcriptLine(0, 'USER_INPUT', '用户提示 '.repeat(200)),
    transcriptLine(1, 'PLANNER_RESPONSE', '最终答复：' + '汉字内容'.repeat(3000)),
  ]);
  for (const detail of ['final_only', 'compact', 'turns'] as const) {
    const result = await readAgyTranscript({
      appDataDir,
      conversationId: bigId,
      detail,
      maxChars: 700,
    });
    const json = JSON.stringify(result);
    assert.ok(json.length <= 700, `${detail} chars ${json.length}`);
    assert.ok(Buffer.byteLength(json, 'utf8') <= 700, `${detail} bytes ${Buffer.byteLength(json, 'utf8')}`);
    assert.equal(result.truncated, true, detail);
  }
  const narrowed = await readAgyTranscript({
    appDataDir,
    conversationId: bigId,
    detail: 'final_only',
    maxChars: 500,
  });
  assert.ok((narrowed.finalResponse ?? '').length < 3000);
});

test('agy-register builds hook-aware payloads, always emits {} and never blocks on slow stdin', async (t) => {
  const root = await makeTempDir(t);
  const appDataDir = path.join(root, '.gemini', 'antigravity');
  const hookConversationId = '55555555-5555-4555-8555-555555555555';
  const transcriptPath = path.join(
    appDataDir,
    'brain',
    hookConversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  const hook = {
    conversationId: hookConversationId,
    workspacePaths: ['C:\\work\\one', 'C:\\work\\two'],
    transcriptPath,
    artifactDirectoryPath: path.join(appDataDir, 'brain', hookConversationId, 'artifacts'),
    cwd: 'C:\\work\\one',
  };
  const env: NodeJS.ProcessEnv = {
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4321',
    ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
    ANTIGRAVITY_PROJECT_ID: 'proj-hook',
  };
  const built = buildAgyRegisterParamsFromHook(hook, env);
  assert.ok(built);
  assert.equal(built.lsAddress, '127.0.0.1:4321');
  assert.equal(built.csrfToken, SECRET_TOKEN);
  assert.equal(built.appDataDir, path.resolve(appDataDir));
  assert.equal(built.projectId, 'proj-hook');
  assert.equal(built.conversationId, hookConversationId);
  assert.deepEqual(built.workspacePaths, ['C:\\work\\one', 'C:\\work\\two']);
  assert.equal(buildAgyRegisterParamsFromHook(hook, { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1' }), undefined);
  assert.equal(buildAgyRegisterParamsFromHook(hook, { ANTIGRAVITY_LS_ADDRESS: 'example.com:1', ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN }), undefined);
  const fromEnv = buildAgyRegisterParamsFromEnv({
    ANTIGRAVITY_LS_ADDRESS: '[::1]:9999',
    ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
    ANTIGRAVITY_CONVERSATION_ID: 'conv-env',
  });
  assert.equal(fromEnv?.lsAddress, '[::1]:9999');
  assert.equal(fromEnv?.conversationId, 'conv-env');

  let calledWith: { method: string; params: unknown; timeoutMs: number | undefined } | undefined;
  const capture = captureStdout();
  const result = await runAgyRegister({
    env,
    stdin: Readable.from([JSON.stringify(hook)]),
    stdout: capture.writable,
    client: {
      async call<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
        calledWith = { method, params, timeoutMs };
        return {} as T;
      },
    },
  });
  assert.deepEqual(result, { registered: true });
  assert.equal(capture.state.output, '{}\n');
  assert.equal(calledWith?.method, 'agy_register_endpoint');
  assert.ok((calledWith?.params as Record<string, unknown>).csrfToken === SECRET_TOKEN);
  assert.ok((calledWith?.timeoutMs ?? 0) > 0 && (calledWith?.timeoutMs ?? 0) <= 1200);

  // A failing pipe still produces exactly {} and a 0-style successful return (no throw).
  const failureCapture = captureStdout();
  const failure = await runAgyRegister({
    env,
    stdin: Readable.from([JSON.stringify(hook)]),
    stdout: failureCapture.writable,
    client: {
      async call<T>(): Promise<T> {
        throw Object.assign(new Error('pipe down'), { code: 'bridge/not-running' });
      },
    },
  });
  assert.equal(failure.registered, false);
  assert.equal(failure.reason, 'bridge/not-running');
  assert.equal(failureCapture.state.output, '{}\n');

  // Missing env / invalid JSON still output {} and do not call the pipe.
  let badEnvCalls = 0;
  const badEnvCapture = captureStdout();
  const badEnv = await runAgyRegister({
    env: {},
    stdin: Readable.from(['not json at all']),
    stdout: badEnvCapture.writable,
    client: {
      async call<T>(): Promise<T> {
        badEnvCalls += 1;
        return {} as T;
      },
    },
  });
  assert.deepEqual(badEnv, { registered: false, reason: 'not-configured' });
  assert.equal(badEnvCalls, 0);
  assert.equal(badEnvCapture.state.output, '{}\n');

  // A never-ending stdin must not block the SessionStart hook.
  const slowStdin = new PassThrough();
  const slowCapture = captureStdout();
  const slowStarted = Date.now();
  const slow = await runAgyRegister({
    env,
    stdin: slowStdin,
    stdout: slowCapture.writable,
    client: {
      async call<T>(): Promise<T> {
        return {} as T;
      },
    },
    stdinTimeoutMs: 25,
    overallTimeoutMs: 300,
    pipeTimeoutMs: 50,
  });
  slowStdin.destroy();
  assert.equal(slow.registered, true);
  assert.equal(slowCapture.state.output, '{}\n');
  assert.ok(Date.now() - slowStarted < 1_000);

  // The checked-in SessionStart hook uses the Junction-safe launcher literal.
  const hooksPath = fileURLToPath(new URL('../agy-plugin/hooks.json', import.meta.url));
  const hooks = JSON.parse(await readFile(hooksPath, 'utf8')) as {
    [name: string]: {
      SessionStart?: { command?: string; timeout?: number; type?: string }[];
    };
  };
  const hookEntry = Object.values(hooks)
    .flatMap((value) => value.SessionStart ?? [])
    .find((entry) => entry.command === 'node ./scripts/run-dist.mjs register');
  assert.ok(hookEntry);
  assert.equal(hookEntry.timeout, 5);
  assert.equal(hookEntry.type, 'command');
});

test('agy-register CLI over a real Named Pipe registers the endpoint and still emits {} with exit code 0', async (t) => {
  const root = await makeTempDir(t);
  const discoveryPath = path.join(root, 'state', 'agy-bridge.json');
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\dsh-agy-register-test-${randomUUID()}`
    : path.join(root, 'state', 'agy-register-test.sock');
  const scrubber = new BridgeTokenScrubber();
  let captured: { method: string; params: Record<string, unknown> } | undefined;
  const server = new BridgePipeServer({
    dshHome: root,
    pipePath,
    discoveryPath,
    auditLog: false,
    scrubber,
    dispatch: async (method, params) => {
      if ((method as string) === 'agy_register_endpoint') {
        captured = {
          method: method as string,
          params: (params ?? {}) as Record<string, unknown>,
        };
        return { ok: true };
      }
      throw new Error(`unexpected method ${String(method)}`);
    },
  });
  await server.start();
  t.after(async () => {
    await server.stop();
  });

  const conversationId = '66666666-6666-4666-8666-666666666666';
  const appDataDir = path.join(root, '.gemini', 'antigravity');
  const hook = {
    conversationId,
    workspacePaths: ['C:\\work\\hook-workspace'],
    transcriptPath: path.join(
      appDataDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    ),
  };
  const script = fileURLToPath(new URL('../src/cli/agy-register.ts', import.meta.url));
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DSH_HOME: root,
    DSH_AGY_BRIDGE_DISCOVERY: discoveryPath,
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:4321',
    ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
    ANTIGRAVITY_PROJECT_ID: 'proj-e2e',
    // Ensure the child does not inherit any real AGY conversation id.
    ANTIGRAVITY_CONVERSATION_ID: '',
    ANTIGRAVITY_APP_DATA_DIR: '',
  };
  const result = await spawnCaptured(process.execPath, [script], {
    input: JSON.stringify(hook),
    env: childEnv,
  });
  assert.equal(result.signal, null);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, '{}\n');
  assert.ok(captured, 'pipe handler should receive agy_register_endpoint');
  assert.equal(captured?.method, 'agy_register_endpoint');
  const params = captured?.params ?? {};
  assert.equal(params.lsAddress, '127.0.0.1:4321');
  assert.equal(params.csrfToken, SECRET_TOKEN);
  assert.equal(params.conversationId, conversationId);
  assert.equal(params.projectId, 'proj-e2e');
  assert.equal(params.appDataDir, path.resolve(appDataDir));
  assert.deepEqual(params.workspacePaths, ['C:\\work\\hook-workspace']);

  // Missing discovery file must still be a silent, exit-0 hook.
  const missing = await spawnCaptured(process.execPath, [script], {
    input: JSON.stringify(hook),
    env: {
      ...childEnv,
      DSH_AGY_BRIDGE_DISCOVERY: path.join(root, 'state', 'does-not-exist.json'),
    },
  });
  assert.equal(missing.signal, null);
  assert.equal(missing.code, 0, missing.stderr);
  assert.equal(missing.stdout, '{}\n');
});

test('agy_conversation_* onAudit logs bounded metadata without prompts/tokens and list honors AbortSignal', async (t) => {
  const mock = await startMockAgy((method) => {
    if (method === 'CreateConversation') {
      return { body: { conversation: conversation('conv-audit-1') } };
    }
    if (method === 'ListConversations') {
      return { body: { conversations: [conversation('conv-audit-1')] } };
    }
    return { status: 404, body: { message: 'not found' } };
  });
  t.after(async () => {
    await mock.close();
  });

  const service = new AgyReverseService({ env: {} });
  t.after(() => service.dispose());
  service.registerEndpoint({ lsAddress: mock.address, csrfToken: SECRET_TOKEN });

  const audits: Record<string, unknown>[] = [];
  const tools = createAgyTools(service, {
    onAudit: (rec) => audits.push(rec),
  });
  const createTool = toolByName(tools, 'agy_conversation_create');
  const listTool = toolByName(tools, 'agy_conversation_list');

  await createTool.execute({ prompt: 'SENSITIVE_USER_PROMPT_BODY', title: 'SECRET_TITLE' });
  assert.equal(audits.length, 1);
  assert.equal(audits[0]!.method, 'agy_conversation_create');
  assert.equal(audits[0]!.ok, true);
  assert.equal(audits[0]!.conversationId, 'conv-audit-1');
  const serialized = JSON.stringify(audits);
  assert.equal(serialized.includes('SENSITIVE_USER_PROMPT_BODY'), false);
  assert.equal(serialized.includes('SECRET_TITLE'), false);
  assert.equal(serialized.includes(SECRET_TOKEN), false);

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => listTool.execute({}, { signal: ac.signal }),
    (error: unknown) => error instanceof AgyReverseError && error.code === 'agy/aborted',
  );
  assert.equal(audits.length, 2);
  assert.equal(audits[1]!.method, 'agy_conversation_list');
  assert.equal(audits[1]!.ok, false);
  assert.equal(audits[1]!.code, 'agy/aborted');
});

test('v0.3.0 manifests declare the Web client badge, setup script, and single version source', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
    version: string;
    bin: Record<string, string>;
    exports: Record<string, unknown>;
    files: string[];
    scripts: Record<string, string>;
    dsh: {
      client?: {
        platform?: string;
        immediately?: boolean;
        inject?: string[];
      };
    };
  };
  const plugin = JSON.parse(
    await readFile(path.join(repoRoot, 'agy-plugin', 'plugin.json'), 'utf8'),
  ) as { version: string };
  assert.equal(pkg.version, '0.3.0');
  assert.equal(plugin.version, pkg.version);
  assert.equal(BRIDGE_VERSION, pkg.version);
  assert.equal(pkg.exports['./client'], './client.js');
  assert.ok(pkg.files.includes('client.js'));
  assert.ok(pkg.files.includes('agy-plugin'));
  assert.equal(pkg.dsh.client?.platform, 'web');
  assert.equal(pkg.dsh.client?.immediately, true);
  assert.ok(pkg.dsh.client?.inject?.includes('@deepseek-ai/dsh-client-ui-conversation'));
  assert.equal(pkg.bin['dsh-agy-register'], './dist/cli/agy-register.js');
  assert.equal(pkg.scripts['setup:agy'], 'node scripts/setup-agy-plugin.mjs');
  const setup = await readFile(path.join(repoRoot, 'scripts', 'setup-agy-plugin.mjs'), 'utf8');
  assert.match(setup, /mergeMcpConfig/);
});
