import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runWaitCli } from '../src/cli/wait.ts';
import { BridgePipeServer } from '../src/plugin/pipe-server.ts';
import { BridgeTokenScrubber } from '../src/shared/redact.ts';

interface CapturedIo {
  readonly output: string;
  readonly errors: string;
}

function capture(): {
  io: { stdout: (text: string) => void; stderr: (text: string) => void };
  state: { output: string; errors: string };
} {
  const state = { output: '', errors: '' };
  return {
    state,
    io: {
      stdout: (text: string) => { state.output += text; },
      stderr: (text: string) => { state.errors += text; },
    },
  };
}

test('dsh-agy-wait loops internal timeouts to idle (exit 0) and prints only the final report', async () => {
  let now = 0;
  const calls: { timeoutMs: number; afterSeq: number | undefined }[] = [];
  const captures = capture();
  const responses = [
    {
      reason: 'timeout',
      state: { cursor: 5, active: true, running: true, queue: [], pendingInput: [] },
      delta: { activity: { toolCalls: 2, errors: 0, thinkingSteps: 1, subagentRelays: 1 } },
    },
    {
      reason: 'timeout',
      state: { cursor: 8, active: true, running: true, queue: [], pendingInput: [] },
      delta: { activity: { toolCalls: 1, errors: 0, thinkingSteps: 0, subagentRelays: 0 } },
    },
    {
      reason: 'idle',
      state: { cursor: 10, active: true, running: false, queue: [], pendingInput: [] },
      delta: {
        activity: { toolCalls: 1, errors: 1, thinkingSteps: 0, subagentRelays: 0, errorTools: ['pwsh'] },
        turns: [{
          turn: 1,
          startSeq: 8,
          status: 'completed',
          items: [{ kind: 'assistant', itemId: 'msg:9', seq: 9, time: 1, text: 'final report text' }],
        }],
      },
    },
  ];
  let index = 0;
  const exit = await runWaitCli(
    ['--session', 'ses_1', '--max-wait-ms', '1800000'],
    {
      ...captures.io,
      now: () => now,
      createClient: () => ({
        call: async (_method: 'dsh_session_wait', params: unknown, timeoutMs: number) => {
          const p = params as { timeoutMs: number; afterSeq?: number; detail: string };
          assert.equal(p.detail, 'final_only');
          assert.ok(timeoutMs <= 150000 && timeoutMs > p.timeoutMs);
          calls.push({ timeoutMs: p.timeoutMs, afterSeq: p.afterSeq });
          now += p.timeoutMs;
          return responses[index++];
        },
      }),
    },
  );
  assert.equal(exit, 0);
  assert.equal(captures.state.output, 'final report text\n');
  assert.equal(captures.state.errors, '');
  assert.deepEqual(calls, [
    { timeoutMs: 120000, afterSeq: undefined },
    { timeoutMs: 120000, afterSeq: 5 },
    { timeoutMs: 120000, afterSeq: 8 },
  ]);

  let now2 = 0;
  let index2 = 0;
  const jsonCapture = capture();
  const jsonExit = await runWaitCli(
    ['--session', 'ses_1', '--json'],
    {
      ...jsonCapture.io,
      now: () => now2,
      createClient: () => ({
        call: async () => {
          now2 += 1;
          return responses[index2++];
        },
      }),
    },
  );
  assert.equal(jsonExit, 0);
  const json = JSON.parse(jsonCapture.state.output.trim()) as Record<string, any>;
  assert.equal(json.status, 'idle');
  assert.equal(json.cursor, 10);
  assert.equal(json.report, 'final report text');
  assert.deepEqual(json.activity, {
    toolCalls: 4,
    errors: 1,
    thinkingSteps: 1,
    subagentRelays: 1,
    errorTools: ['pwsh'],
  });
  assert.equal(Object.hasOwn(json, 'delta'), false);
});

test('dsh-agy-wait returns exit 2 with concise pending summaries for input-required', async () => {
  const captures = capture();
  const exit = await runWaitCli(
    ['--session', 'ses_1', '--detail', 'digest'],
    {
      ...captures.io,
      now: () => 0,
      createClient: () => ({
        call: async () => ({
          reason: 'input-required',
          state: { cursor: 12, active: true, running: false, queue: [], pendingInput: ['approval', 'question'] },
          delta: { activity: { toolCalls: 1, errors: 0, thinkingSteps: 0, subagentRelays: 0 } },
          pendingApprovals: [{
            eventId: 'evt_approval_1',
            sessionId: 'ses_1',
            toolName: 'pwsh',
            reason: `please approve ${'x'.repeat(500)}`,
          }],
          pendingQuestions: [{
            eventId: 'evt_question_1',
            sessionId: 'ses_1',
            source: 'live_waterfall',
            questions: [
              { id: 'q1', question: `Proceed? ${'y'.repeat(500)}`, options: [{ label: 'Yes' }] },
              { id: 'q2', question: 'Second question' },
            ],
          }],
        }),
      }),
    },
  );
  assert.equal(exit, 2);
  assert.equal(captures.state.errors, '');
  assert.match(captures.state.output, /input-required at cursor 12/);
  assert.match(captures.state.output, /eventId=evt_approval_1/);
  assert.match(captures.state.output, /eventId=evt_question_1/);
  assert.match(captures.state.output, /questions=2/);
  assert.match(captures.state.output, /first="Proceed\?/);
  assert.ok(captures.state.output.length < 2_000);
  assert.doesNotMatch(captures.state.output, new RegExp('x{300}'));
});

test('dsh-agy-wait returns exit 3 when the total max-wait-ms deadline is reached', async () => {
  let now = 0;
  const captures = capture();
  let calls = 0;
  const exit = await runWaitCli(
    ['--session', 'ses_1', '--max-wait-ms', '1000', '--poll-timeout-ms', '500'],
    {
      ...captures.io,
      now: () => now,
      createClient: () => ({
        call: async (_method: 'dsh_session_wait', params: unknown) => {
          calls += 1;
          now += (params as { timeoutMs: number }).timeoutMs;
          return {
            reason: 'timeout',
            state: { cursor: 7, active: true, running: true, queue: [], pendingInput: [] },
            delta: { activity: { toolCalls: 1, errors: 0, thinkingSteps: 2, subagentRelays: 0 } },
          };
        },
      }),
    },
  );
  assert.equal(exit, 3);
  assert.equal(calls, 2);
  assert.match(captures.state.output, /timeout at cursor 7/);
  assert.match(captures.state.output, /"toolCalls":2/);
});

test('dsh-agy-wait rejects invalid args with exit 1 and no stdout', async () => {
  const captures = capture();
  let called = false;
  const exit = await runWaitCli(
    ['--session', 'ses_1', '--poll-timeout-ms', '100', '--wat'],
    {
      ...captures.io,
      createClient: () => ({
        call: async () => {
          called = true;
          return {};
        },
      }),
    },
  );
  assert.equal(exit, 1);
  assert.equal(called, false);
  assert.equal(captures.state.output, '');
  assert.ok(captures.state.errors.includes('dsh-agy-wait:'));
});

test('dsh-agy-wait integration crosses multiple real Named Pipe timeouts and exits idle', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-agy-wait-cli-'));
  const discoveryPath = path.join(tmpDir, 'agy-bridge.json');
  const pipePath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\dsh-agy-wait-cli-${randomUUID().slice(0, 8)}`
      : path.join(tmpDir, 'wait.sock');
  let waitCalls = 0;
  const server = new BridgePipeServer({
    dshHome: tmpDir,
    pipePath,
    discoveryPath,
    auditLog: false,
    scrubber: new BridgeTokenScrubber(),
    dispatch: async (method, params) => {
      assert.equal(method, 'dsh_session_wait');
      const p = params as { detail: string; maxResponseChars?: number };
      waitCalls += 1;
      if (waitCalls < 3) {
        return {
          reason: 'timeout',
          state: { cursor: waitCalls * 10, active: true, running: true, queue: [], pendingInput: [] },
          delta: { activity: { toolCalls: 1, errors: 0, thinkingSteps: 0, subagentRelays: 0 } },
        };
      }
      return {
        reason: 'idle',
        state: { cursor: 30, active: true, running: false, queue: [], pendingInput: [] },
        delta: {
          activity: { toolCalls: 1, errors: 0, thinkingSteps: 0, subagentRelays: 0 },
          turns: [{
            turn: 1,
            startSeq: 25,
            status: 'completed',
            items: [{ kind: 'assistant', itemId: 'msg:29', seq: 29, time: 1, text: 'pipe report' }],
          }],
        },
      };
    },
  });
  await server.start();
  try {
    const captures = capture();
    const exit = await runWaitCli(
      ['--session', 'ses_pipe', '--discovery', discoveryPath, '--detail', 'final_only'],
      { ...captures.io },
    );
    assert.equal(exit, 0);
    assert.equal(captures.state.errors, '');
    assert.equal(captures.state.output, 'pipe report\n');
    assert.equal(waitCalls, 3);
  } finally {
    await server.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('dsh-agy-wait surfaces terminal turn/end error notice instead of printing an empty line', async () => {
  const plainCapture = capture();
  const response = {
    reason: 'idle',
    state: { cursor: 15, active: true, running: false, queue: [], pendingInput: [] },
    delta: {
      activity: { toolCalls: 2, errors: 0, thinkingSteps: 1, subagentRelays: 0 },
      turns: [{
        turn: 2,
        startSeq: 10,
        endSeq: 15,
        status: 'error',
        items: [{
          kind: 'notice',
          seq: 15,
          time: 100,
          eventType: 'turn/end',
          summary: 'Turn failed: WebSocket delivery uncertain',
        }],
      }],
    },
  };
  const exit = await runWaitCli(['--session', 'ses_err'], {
    ...plainCapture.io,
    createClient: () => ({ call: async () => response }),
  });
  assert.equal(exit, 0);
  assert.equal(plainCapture.state.errors, '');
  assert.equal(plainCapture.state.output, '[Turn failed: WebSocket delivery uncertain]\n');

  const jsonCapture = capture();
  const jsonExit = await runWaitCli(['--session', 'ses_err', '--json'], {
    ...jsonCapture.io,
    createClient: () => ({ call: async () => response }),
  });
  assert.equal(jsonExit, 0);
  const parsed = JSON.parse(jsonCapture.state.output.trim()) as Record<string, unknown>;
  assert.equal(parsed.status, 'idle');
  assert.equal(parsed.notice, 'Turn failed: WebSocket delivery uncertain');
});

test('dsh-agy-wait --label tags plain and json output for parallel multi-session runs', async () => {
  const response = {
    reason: 'idle',
    state: { cursor: 20, active: true, running: false, queue: [], pendingInput: [] },
    delta: {
      turns: [{
        turn: 1,
        startSeq: 18,
        endSeq: 20,
        status: 'completed',
        items: [{ kind: 'assistant', itemId: 'msg:19', seq: 19, time: 100, text: 'part-a done' }],
      }],
    },
  };
  const plainCapture = capture();
  const exit = await runWaitCli(['--session', 'ses_a', '--label', 'part-a'], {
    ...plainCapture.io,
    createClient: () => ({ call: async () => response }),
  });
  assert.equal(exit, 0);
  assert.equal(plainCapture.state.output, '[part-a]\npart-a done\n');

  const jsonCapture = capture();
  const jsonExit = await runWaitCli(['--session', 'ses_a', '--label', 'part-a', '--json'], {
    ...jsonCapture.io,
    createClient: () => ({ call: async () => response }),
  });
  assert.equal(jsonExit, 0);
  const parsed = JSON.parse(jsonCapture.state.output.trim()) as Record<string, unknown>;
  assert.equal(parsed.label, 'part-a');
  assert.equal(parsed.report, 'part-a done');
});
