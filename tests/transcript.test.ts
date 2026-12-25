import test from 'node:test';
import assert from 'node:assert/strict';
import type { DshSessionEvent } from '../src/plugin/dsh-types.ts';
import {
  AGY_REQUEST_ID_PREFIX,
  deriveSubagentRuntimeState,
  extractSubagentCatalog,
  inspectSessionItems,
  projectSessionRead,
} from '../src/plugin/transcript.ts';

function sampleEvents(): DshSessionEvent[] {
  return [
    { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
    { type: 'system/message', seq: 1, time: 1001, data: { message: { role: 'system', content: [{ type: 'text', text: 'You are DSH' }] } } },
    { type: 'request/header', seq: 2, time: 1002, data: { header: { config: { provider: 'deepseek', model: 'deepseek-v4' } }, reason: 'initial' } },
    {
      type: 'user/message',
      seq: 3,
      time: 1005,
      data: {
        role: 'user',
        source: { kind: 'user', rpcId: 'web-req-1' },
        content: [{ type: 'text', text: 'Check why login returns 401' }],
      },
    },
    {
      type: 'user/message',
      seq: 4,
      time: 1006,
      data: {
        role: 'user',
        source: { kind: 'file-reminder' },
        content: [{ type: 'text', text: 'Synthetic reminder hidden by default' }],
      },
    },
    {
      type: 'assistant/message',
      seq: 5,
      time: 1020,
      data: {
        turn: 1,
        step: 1,
        stream: [{ type: 'text-delta', text: 'raw stream noise' }],
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Let me inspect src/auth.ts and grep for 401 first.' },
            { type: 'text', text: 'Looking into the auth middleware now.' },
          ],
        },
      },
    },
    {
      type: 'tool/call',
      seq: 6,
      time: 1025,
      data: {
        turn: 1,
        step: 1,
        callId: 'tc_read_1',
        name: 'read_file',
        arguments: JSON.stringify({ path: 'src/auth.ts', start_line: 1, end_line: 50 }),
      },
    },
    {
      type: 'approval/asked',
      seq: 7,
      time: 1026,
      data: { id: 'apr_1', toolName: 'read_file', callId: 'tc_read_1' },
    },
    {
      type: 'approval/decided',
      seq: 8,
      time: 1040,
      data: { id: 'apr_1', outcome: 'allowed-once' },
    },
    {
      type: 'tool/result',
      seq: 9,
      time: 1055,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'tc_read_1',
          toolName: 'read_file',
          isError: false,
          content: [
            {
              type: 'text',
              text: Array.from({ length: 40 }, (_, i) => `line ${i + 1}: ${i === 19 ? 'throw new HttpError(401, "race")' : 'ok'}`).join('\n'),
            },
          ],
        },
        meta: { childSessionId: 'ses_child_99' },
      },
    },
    {
      type: 'assistant/message',
      seq: 10,
      time: 1080,
      data: {
        turn: 1,
        step: 2,
        stream: [],
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Found it: refresh token rotation lacks a mutex on line 20.' }],
        },
      },
    },
    { type: 'turn/end', seq: 11, time: 1090, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'model/selection', seq: 12, time: 1100, data: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' } },
    { type: 'turn/start', seq: 13, time: 1200, data: { turn: 2 } },
    {
      type: 'user/message',
      seq: 14,
      time: 1205,
      data: {
        role: 'user',
        source: { kind: 'user', rpcId: `${AGY_REQUEST_ID_PREFIX}req-2` },
        content: [{ type: 'text', text: 'Patch the mutex and run tests' }],
      },
    },
    {
      type: 'tool/call',
      seq: 15,
      time: 1210,
      data: {
        turn: 2,
        step: 1,
        callId: 'tc_test_fail',
        name: 'pwsh',
        arguments: JSON.stringify({ command: 'npm test' }),
      },
    },
    {
      type: 'tool/result',
      seq: 16,
      time: 1250,
      data: {
        turn: 2,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'tc_test_fail',
          toolName: 'pwsh',
          isError: true,
          content: [{ type: 'text', text: 'FAIL auth.test.ts: expected 200 got 401' }],
        },
        error: { name: 'ToolError', code: 'EXIT_NONZERO', reason: 'exit code 1' },
      },
    },
    { type: 'turn/end', seq: 17, time: 1260, data: { turn: 2, reason: { kind: 'completed' } } },
  ];
}

test('projectSessionRead filters protocol noise, collapses tool/thinking cards, and tags speakers', () => {
  const events = sampleEvents();
  const res = projectSessionRead(
    events,
    { sessionId: 'ses_1' },
    { cursor: 17, running: false, pendingInput: [] },
  );

  assert.equal(res.totalTurns, 2);
  assert.equal(res.turns.length, 2);

  // Turn 1 items: human user message, collapsed thinking, assistant text, collapsed tool card, final assistant text.
  const t1 = res.turns[0]!;
  assert.equal(t1.items.length, 5);
  assert.equal(t1.items[0]!.kind, 'user');
  if (t1.items[0]!.kind === 'user') {
    assert.equal(t1.items[0]!.speaker, 'human_web');
  }

  assert.equal(t1.items[1]!.kind, 'thinking');
  if (t1.items[1]!.kind === 'thinking') {
    assert.equal(t1.items[1]!.itemId, 'think:5:0');
    assert.equal(t1.items[1]!.text, undefined); // collapsed in compact mode
  }

  assert.equal(t1.items[3]!.kind, 'tool');
  if (t1.items[3]!.kind === 'tool') {
    assert.equal(t1.items[3]!.itemId, 'call:tc_read_1');
    assert.equal(t1.items[3]!.approval, 'allowed-once');
    assert.equal(t1.items[3]!.status, 'ok');
    assert.equal(t1.items[3]!.durationMs, 30);
    assert.equal(t1.items[3]!.childSessionId, 'ses_child_99');
  }

  // Model switch notice sits outside turns as standalone item.
  assert.equal(res.standaloneItems?.length, 1);
  assert.match(res.standaloneItems![0]!.kind === 'notice' ? res.standaloneItems![0]!.summary : '', /deepseek-v4-pro/);

  // Turn 2 speaker is agy_mcp.
  const t2 = res.turns[1]!;
  assert.equal(t2.items[0]!.kind, 'user');
  if (t2.items[0]!.kind === 'user') {
    assert.equal(t2.items[0]!.speaker, 'agy_mcp');
  }
});

test('projectSessionRead supports afterSeq incremental catch-up and text_only mode', () => {
  const events = sampleEvents();
  const delta = projectSessionRead(
    events,
    { sessionId: 'ses_1', afterSeq: 11 },
    { cursor: 17, running: false, pendingInput: [] },
  );
  assert.equal(delta.turns.length, 1);
  assert.equal(delta.turns[0]!.turn, 2);
  assert.equal(delta.standaloneItems?.length, 1);

  const textOnly = projectSessionRead(
    events,
    { sessionId: 'ses_1', detail: 'text_only' },
    { cursor: 17, running: false, pendingInput: [] },
  );
  for (const turn of textOnly.turns) {
    for (const item of turn.items) {
      assert.ok(item.kind === 'user' || item.kind === 'assistant' || item.kind === 'notice');
    }
  }
});

test('inspectSessionItems drills down by itemIds, grepLines, headLines, and error filter', () => {
  const events = sampleEvents();

  const batch = inspectSessionItems(events, {
    sessionId: 'ses_1',
    itemIds: ['call:tc_read_1', 'think:5:0', 'call:missing_one'],
    grepLines: '401',
  }) as { items: Record<string, unknown>[]; missing: string[] };

  assert.equal(batch.items.length, 2);
  assert.deepEqual(batch.missing, ['call:missing_one']);
  const toolDetail = batch.items[0]!;
  assert.equal(toolDetail.name, 'read_file');
  const resultSlice = toolDetail.result as { text: string };
  assert.match(resultSlice.text, /20: line 20: throw new HttpError\(401/);

  const onlyErrors = inspectSessionItems(events, {
    sessionId: 'ses_1',
    filter: { onlyErrors: true },
  }) as { matchedCount: number; items: Record<string, unknown>[] };
  assert.equal(onlyErrors.matchedCount, 1);
  assert.equal(onlyErrors.items[0]!.callId, 'tc_test_fail');
  assert.equal(onlyErrors.items[0]!.errorCode, 'EXIT_NONZERO');

  const sliced = inspectSessionItems(events, {
    sessionId: 'ses_1',
    itemIds: ['call:tc_read_1'],
    section: 'result',
    headLines: 2,
    tailLines: 2,
  }) as { items: { result: { text: string } }[] };
  assert.match(sliced.items[0]!.result.text, /lines omitted/);
});

test('beforeSeq strictly bounds items, fromTurn filters standalone, and returnedRange counts returned items only', () => {
  const events = sampleEvents();
  const state = { cursor: 17, running: false, pendingInput: [] };
  const bounded = projectSessionRead(events, { sessionId: 'ses_1', beforeSeq: 10 }, state);
  for (const turn of bounded.turns) {
    for (const item of turn.items) {
      const effective =
        item.kind === 'tool'
          ? Math.max(item.seq, item.resultSeq ?? item.seq)
          : item.kind === 'command'
            ? Math.max(item.seq, item.doneSeq ?? item.seq)
            : item.kind === 'activity_summary'
              ? item.endSeq
              : item.seq;
      assert.ok(effective < 10, `${item.kind}@${item.seq} must respect beforeSeq`);
    }
  }
  assert.equal(bounded.returnedRange.oldestSeq, 3);
  assert.equal(bounded.returnedRange.newestSeq, 9);

  const delta = projectSessionRead(events, { sessionId: 'ses_1', afterSeq: 13 }, state);
  assert.equal(delta.returnedRange.oldestSeq, 14);
  assert.equal(delta.returnedRange.newestSeq, 16);
  assert.equal(delta.hasMoreBefore, false);
  assert.equal(delta.hasMoreAfter, undefined);

  const onlyTurn2 = projectSessionRead(events, { sessionId: 'ses_1', fromTurn: 2 }, state);
  assert.equal(onlyTurn2.turns.length, 1);
  assert.equal(onlyTurn2.standaloneItems, undefined);

  const truncatedTurns = projectSessionRead(
    events,
    { sessionId: 'ses_1', fromTurn: 1, limitTurns: 1 },
    state,
  );
  assert.equal(truncatedTurns.turns.length, 1);
  assert.equal(truncatedTurns.hasMoreBefore, false);
  assert.equal(truncatedTurns.hasMoreAfter, true);
});

test('projectSessionRead digest aggregates routine steps and final_only keeps only the final reply + activity', () => {
  const events = sampleEvents().map((event) =>
    event.type === 'tool/result' && event.seq === 9
      ? { ...event, data: { ...event.data, meta: undefined } }
      : event,
  );
  const state = { cursor: 17, running: false, pendingInput: [] };
  const digest = projectSessionRead(events, { sessionId: 'ses_1', detail: 'digest' }, state);
  const t1 = digest.turns[0]!;
  const summaries = t1.items.filter(
    (item): item is Extract<typeof item, { kind: 'activity_summary' }> =>
      item.kind === 'activity_summary',
  );
  const summary = summaries.find((item) => Object.keys(item.tools).length > 0);
  assert.ok(summary !== undefined);
  if (summary) {
    assert.deepEqual(summary.tools, { read_file: 1 });
    assert.equal(summary.thinkingSteps, 0);
    assert.deepEqual(summary.seqRange, [6, 9]);
  }
  assert.equal(summaries.reduce((total, item) => total + item.thinkingSteps, 0), 1);
  const t2 = digest.turns[1]!;
  const failed = t2.items.find((item) => item.kind === 'tool');
  assert.ok(failed?.kind === 'tool');
  if (failed?.kind === 'tool') {
    assert.equal(failed.name, 'pwsh');
    assert.equal(failed.status, 'error');
    assert.equal(failed.callId, undefined);
  }
  assert.equal(t1.items.some((item) => item.kind === 'thinking'), false);

  const final = projectSessionRead(events, { sessionId: 'ses_1', detail: 'final_only' }, state);
  assert.equal(final.turns.length, 1);
  assert.deepEqual(final.turns[0]!.items.map((item) => item.kind), ['assistant']);
  const assistant = final.turns[0]!.items[0]!;
  assert.equal(assistant.kind, 'assistant');
  if (assistant.kind === 'assistant') assert.match(assistant.text, /refresh token rotation/);
  assert.equal(final.standaloneItems, undefined);
  assert.deepEqual(final.activity, {
    toolCalls: 2,
    errors: 1,
    thinkingSteps: 1,
    subagentRelays: 0,
    errorTools: ['pwsh'],
  });
});

test('subagent/catalog fills tool cards and outline metadata; child runtime state is derived from its own events', () => {
  const events: DshSessionEvent[] = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'delegate' }] } },
    {
      type: 'tool/call',
      seq: 2,
      time: 3,
      data: {
        callId: 'tc_sub',
        name: 'subagent',
        arguments: JSON.stringify({ description: 'Inspect auth', prompt: 'read auth' }),
      },
    },
    {
      type: 'subagent/catalog',
      seq: 3,
      time: 4,
      data: { version: 3, childId: 'child_1', childCreatedAt: 3, name: 'auth-scout', label: 'Inspect auth', mode: 'continuable' },
    },
    {
      type: 'tool/result',
      seq: 4,
      time: 5,
      data: {
        message: {
          role: 'tool',
          toolCallId: 'tc_sub',
          toolName: 'subagent',
          isError: false,
          content: [{ type: 'text', text: 'started subagent auth-scout' }],
        },
      },
    },
    { type: 'turn/end', seq: 5, time: 6, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const read = projectSessionRead(events, { sessionId: 'parent' }, { cursor: 5, running: false, pendingInput: [] });
  const card = read.turns[0]!.items.find((item) => item.kind === 'tool');
  assert.ok(card?.kind === 'tool');
  if (card?.kind === 'tool') {
    assert.equal(card.childSessionId, 'child_1');
    assert.equal(card.subagentMode, 'continuable');
    assert.equal(card.callId, undefined);
  }
  assert.deepEqual(
    extractSubagentCatalog(events).map((entry) => ({
      childId: entry.childId,
      name: entry.name,
      label: entry.label,
      mode: entry.mode,
    })),
    [{ childId: 'child_1', name: 'auth-scout', label: 'Inspect auth', mode: 'continuable' }],
  );
  const runningChild = deriveSubagentRuntimeState(events.slice(0, 2));
  assert.equal(runningChild.cursor, 1);
  assert.equal(runningChild.running, true);
  assert.deepEqual(runningChild.pendingInput, []);
  const finishedChild = deriveSubagentRuntimeState(events);
  assert.equal(finishedChild.cursor, 5);
  assert.equal(finishedChild.running, false);
});

test('with_thinking and response budget never exceed maxTextChars / maxResponseChars', () => {
  const longText = `thinking ${'r'.repeat(3_000)}`;
  const longReply = `answer ${'a'.repeat(3_000)}`;
  const events: DshSessionEvent[] = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 1,
      time: 2,
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'reasoning', text: longText }, { type: 'text', text: longReply }],
        },
      },
    },
    { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const withThinking = projectSessionRead(
    events,
    { sessionId: 's', detail: 'with_thinking', maxTextChars: 500 },
    { cursor: 2, running: false, pendingInput: [] },
  );
  const thinking = withThinking.turns[0]!.items.find((item) => item.kind === 'thinking');
  assert.ok(thinking?.kind === 'thinking');
  if (thinking?.kind === 'thinking') {
    assert.equal(thinking.truncated, true);
    assert.equal(thinking.totalChars, longText.length);
    assert.ok((thinking.text?.length ?? 0) < longText.length);
    assert.ok((thinking.text?.length ?? 0) <= 500 + 150);
  }
  const budgeted = projectSessionRead(
    events,
    { sessionId: 's', maxResponseChars: 1_000 },
    { cursor: 2, running: false, pendingInput: [] },
  );
  assert.equal(budgeted.truncated, true);
  const size = Buffer.byteLength(JSON.stringify(budgeted), 'utf8');
  assert.ok(size <= 1_000, `response should stay within budget, got ${size}`);
});

test('inspect bounds structured arguments, meta, seqRange data and batch total', () => {
  const big = 'x'.repeat(50_000);
  const events: DshSessionEvent[] = [
    {
      type: 'tool/call',
      seq: 0,
      time: 1,
      data: { callId: 'c1', name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: big }) },
    },
    {
      type: 'tool/result',
      seq: 1,
      time: 2,
      data: {
        message: {
          role: 'tool',
          toolCallId: 'c1',
          toolName: 'write_file',
          isError: false,
          content: [{ type: 'text', text: big }],
        },
        meta: { pad: big },
      },
    },
    { type: 'user/message', seq: 2, time: 3, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: big }] } },
  ];
  const args = inspectSessionItems(events, {
    sessionId: 's',
    itemIds: ['call:c1'],
    section: 'args',
    limitChars: 500,
  }).items as { arguments: { text: string; totalChars: number; truncated: boolean; nextOffsetChars: number } }[];
  assert.equal(args.length, 1);
  assert.equal(args[0]!.arguments.text.length, 500);
  assert.equal(args[0]!.arguments.totalChars > 50_000, true);
  assert.equal(args[0]!.arguments.truncated, true);
  assert.equal(args[0]!.arguments.nextOffsetChars, 500);

  const meta = inspectSessionItems(events, {
    sessionId: 's',
    itemIds: ['call:c1'],
    section: 'meta',
    limitChars: 300,
  }).items as { meta: { text: string; truncated: boolean } }[];
  assert.equal(meta[0]!.meta.text.length, 300);
  assert.equal(meta[0]!.meta.truncated, true);

  const raw = inspectSessionItems(events, {
    sessionId: 's',
    seqRange: { startSeq: 2, endSeq: 2 },
    limitChars: 400,
  }) as { events: { data: { text: string; truncated: boolean } }[] };
  assert.equal(raw.events.length, 1);
  assert.equal(raw.events[0]!.data.text.length, 400);
  assert.equal(raw.events[0]!.data.truncated, true);

  const batch = inspectSessionItems(events, {
    sessionId: 's',
    itemIds: ['call:c1', 'msg:2'],
    maxResponseChars: 1_000,
    limitChars: 2_000,
  });
  assert.equal(batch.truncated, true);
  assert.ok(typeof batch.omittedItems === 'number' && batch.omittedItems > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(batch), 'utf8') <= 1_000);
});

test('final_only preserves terminal turn/end error notice when no assistant reply followed', () => {
  const events: DshSessionEvent[] = [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'run' }] } },
    { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'error', error: { message: 'WebSocket delivery uncertain' } } } },
  ];
  const res = projectSessionRead(
    events,
    { sessionId: 'ses_err', detail: 'final_only' },
    { cursor: 2, running: false, pendingInput: [] },
  );
  assert.equal(res.turns.length, 1);
  assert.deepEqual(res.turns[0]!.items.map((item) => item.kind), ['notice']);
  const notice = res.turns[0]!.items[0]!;
  assert.equal(notice.kind, 'notice');
  if (notice.kind === 'notice') {
    assert.match(notice.summary, /WebSocket delivery uncertain/);
  }
});
