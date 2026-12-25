import test from 'node:test';
import assert from 'node:assert/strict';
import { GatewayEventPeer } from '../src/plugin/gateway-peer.ts';
import type { DshHostConnection, DshPeerScope, DshTypertGateway } from '../src/plugin/dsh-types.ts';

function createMockGatewayHarness() {
  const queue: unknown[] = [];
  let waiter: (() => void) | undefined;
  let closed = false;
  const receivedRpcCalls: { url: string; body: Record<string, unknown> }[] = [];

  const push = (frame: unknown) => {
    queue.push(frame);
    waiter?.();
    waiter = undefined;
  };

  const gateway: DshTypertGateway = {
    wireStream: {
      async open(_endpoint, _payload, _uplink, _peer, signal) {
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                while (queue.length === 0) {
                  if (closed || signal.aborted) return { done: true, value: undefined };
                  await new Promise<void>((resolve) => {
                    waiter = resolve;
                    signal.addEventListener('abort', () => resolve(), { once: true });
                  });
                }
                return { done: false, value: queue.shift() };
              },
            };
          },
        };
      },
    },
    hasLiveClient: () => true,
    getPendingRemoteEvents: () => [],
  };

  const connection: DshHostConnection = {
    createPeer(): DshPeerScope {
      return { principal: { kind: 'owner' }, signal: new AbortController().signal };
    },
    createSharedFetchHandler() {
      return {
        async fetch(request: Request) {
          const body = (await request.json()) as Record<string, unknown>;
          receivedRpcCalls.push({ url: request.url, body });
          return new Response(
            JSON.stringify({
              type: 'server-response',
              rpcId: body.rpcId,
              result: { ok: true, value: null },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      };
    },
  };

  return {
    gateway,
    connection,
    push,
    close: () => {
      closed = true;
      waiter?.();
    },
    receivedRpcCalls,
  };
}

test('GatewayEventPeer syncs approvals/questions bidirectionally and posts exact $events/result envelope', async () => {
  const harness = createMockGatewayHarness();
  const peer = new GatewayEventPeer(harness.gateway, harness.connection, {
    info: () => {},
    warn: () => {},
    error: () => {},
  });

  peer.start();
  harness.push({ type: 'ready', clientId: 'client_owner_1', host: { home: 'C:\\Users\\test' } });
  harness.push({
    type: 'waterfall',
    event: 'approval/request',
    eventId: 'evt_apr_1',
    agentId: 'ses_live',
    request: { toolName: 'pwsh', callId: 'tc_5', reason: 'Run npm install' },
  });
  harness.push({
    type: 'waterfall',
    event: 'user-questions/request',
    eventId: 'evt_q_1',
    agentId: 'ses_live',
    request: {
      questions: [{ id: 'q1', question: 'Approve plan?', options: [{ label: 'Approve' }, { label: 'Decline' }] }],
    },
  });

  await new Promise((r) => setTimeout(r, 30));

  assert.equal(peer.isConnected, true);
  assert.equal(peer.listPendingApprovals('ses_live').length, 1);
  assert.equal(peer.listPendingQuestions('ses_live').length, 1);

  // Antigravity resolves approval -> posts exact envelope to /api/$events/result.
  const settled = await peer.respondApproval('evt_apr_1', 'allowed-once');
  assert.equal(settled.outcome, 'allowed-once');
  assert.equal(peer.listPendingApprovals().length, 0);
  assert.equal(harness.receivedRpcCalls.length, 1);

  const posted = harness.receivedRpcCalls[0]!;
  assert.equal(posted.url, 'http://localhost/api/$events/result');
  assert.equal(posted.body.type, 'client-request');
  assert.equal(posted.body.method, '$events/result');
  assert.deepEqual(posted.body.payload, {
    args: {
      clientId: 'client_owner_1',
      eventId: 'evt_apr_1',
      outcome: { kind: 'result', value: 'allowed-once' },
    },
  });

  // Web UI resolves question first -> Gateway sends cancel -> removed immediately.
  harness.push({ type: 'cancel', eventId: 'evt_q_1' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(peer.listPendingQuestions().length, 0);

  await assert.rejects(
    () => peer.respondQuestion('evt_q_1', [{ id: 'q1', selected: ['Approve'] }]),
    /not found/i,
  );

  harness.close();
  await peer.stop();
});

test('GatewayEventPeer single-flights identical pending events so only one result is posted', async () => {
  const harness = createMockGatewayHarness();
  const peer = new GatewayEventPeer(harness.gateway, harness.connection, {
    info: () => {},
    warn: () => {},
    error: () => {},
  });
  peer.start();
  harness.push({ type: 'ready', clientId: 'client_owner_1', host: { home: 'C:\\Users\\test' } });
  harness.push({
    type: 'waterfall',
    event: 'approval/request',
    eventId: 'evt_apr_concurrent',
    agentId: 'ses_live',
    request: { toolName: 'pwsh', callId: 'tc_1' },
  });
  await new Promise((r) => setTimeout(r, 20));

  const outcomes = await Promise.allSettled([
    peer.respondApproval('evt_apr_concurrent', 'allowed-once'),
    peer.respondApproval('evt_apr_concurrent', 'rejected'),
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
  assert.ok(rejected?.status === 'rejected');
  if (rejected?.status === 'rejected') {
    assert.match(String(rejected.reason), /in-flight|already being settled/);
  }
  assert.equal(harness.receivedRpcCalls.length, 1);
  assert.equal(peer.listPendingApprovals().length, 0);

  harness.close();
  await peer.stop();
});

test('GatewayEventPeer validates live question ids/options before posting and rejects malformed answers', async () => {
  const harness = createMockGatewayHarness();
  const peer = new GatewayEventPeer(harness.gateway, harness.connection, {
    info: () => {},
    warn: () => {},
    error: () => {},
  });
  peer.start();
  harness.push({ type: 'ready', clientId: 'client_owner_1', host: { home: 'C:\\Users\\test' } });
  harness.push({
    type: 'waterfall',
    event: 'user-questions/request',
    eventId: 'evt_q_validate',
    agentId: 'ses_live',
    request: {
      questions: [
        {
          id: 'q1',
          question: 'Pick one',
          options: [{ label: 'Approve' }, { label: 'Decline' }],
        },
      ],
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  await assert.rejects(
    () => peer.respondQuestion('evt_q_validate', []),
    /Expected exactly 1 answers/,
  );
  await assert.rejects(
    () => peer.respondQuestion('evt_q_validate', [{ id: 'wrong', selected: ['Approve'] }]),
    /does not match any pending question/,
  );
  await assert.rejects(
    () => peer.respondQuestion('evt_q_validate', [{ id: 'q1', selected: ['Unoffered'] }]),
    /unoffered option/,
  );
  await assert.rejects(
    () => peer.respondQuestion('evt_q_validate', [{ id: 'q1', selected: ['Approve', 'Decline'] }]),
    /single-select/,
  );
  assert.equal(harness.receivedRpcCalls.length, 0);
  assert.equal(peer.listPendingQuestions().length, 1);

  const settled = await peer.respondQuestion('evt_q_validate', [
    { id: 'q1', selected: ['Approve'] },
  ]);
  assert.equal(settled.settled, true);
  assert.equal(peer.listPendingQuestions().length, 0);
  assert.equal(harness.receivedRpcCalls.length, 1);

  harness.close();
  await peer.stop();
});
