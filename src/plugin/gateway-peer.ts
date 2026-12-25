/**
 * First-class in-process Owner Peer over DSH's TypertGateway `$events` stream.
 *
 * Enables atomic bidirectional sync between DSH Web UI and Antigravity:
 * - Both Web UI tabs and this peer receive every `approval/request` and
 *   `user-questions/request` (including Plan Review cards) simultaneously.
 * - If the user answers in Web UI, Gateway pushes `{ type: 'cancel', eventId }`
 *   to this peer so our pending table updates immediately.
 * - If Antigravity answers via MCP, this peer posts `$events/result` to Gateway,
 *   which settles the waterfall AND immediately pushes `{ type: 'cancel', eventId }`
 *   to every connected Web UI tab so its card vanishes cleanly.
 */

import { randomUUID } from 'node:crypto';
import { BridgeRpcError } from '../shared/protocol.ts';
import type { ApprovalOutcome, PendingApprovalItem, PendingQuestionItem } from '../shared/types.ts';
import type { DshContext, DshHostConnection, DshPeerScope, DshTypertGateway } from './dsh-types.ts';

interface InternalPendingApproval {
  readonly eventId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly callId?: string;
  readonly reason?: string;
  readonly createdAt: number;
}

interface InternalPendingQuestion {
  readonly eventId: string;
  readonly sessionId: string;
  readonly callId?: string;
  readonly questions: readonly unknown[];
  readonly createdAt: number;
}

async function* emptyAsyncIterable(): AsyncIterable<never> {
  // Intentionally empty uplink.
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractLocalizedReason(displayReason: unknown): string | undefined {
  if (typeof displayReason === 'string') return displayReason;
  const rec = asRecord(displayReason);
  if (!rec) return undefined;
  if (typeof rec.zh === 'string' && rec.zh.length > 0) return rec.zh;
  if (typeof rec.en === 'string' && rec.en.length > 0) return rec.en;
  for (const val of Object.values(rec)) {
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

export class GatewayEventPeer {
  private readonly gateway: DshTypertGateway;
  private readonly connection: DshHostConnection;
  private readonly logger: DshContext['logger'];
  private readonly abort = new AbortController();
  private peer: DshPeerScope | undefined;
  private clientId: string | undefined;
  private loopPromise: Promise<void> | undefined;
  private readonly pendingApprovals = new Map<string, InternalPendingApproval>();
  private readonly pendingQuestions = new Map<string, InternalPendingQuestion>();

  constructor(gateway: DshTypertGateway, connection: DshHostConnection, logger: DshContext['logger']) {
    this.gateway = gateway;
    this.connection = connection;
    this.logger = logger;
  }

  get isConnected(): boolean {
    return this.clientId !== undefined && !this.abort.signal.aborted;
  }

  start(): void {
    if (this.loopPromise) return;
    this.peer = this.connection.createPeer({
      principal: { kind: 'owner' },
      interactions: 'answer',
    });
    this.loopPromise = this.runLoop().catch((err) => {
      if (!this.abort.signal.aborted) {
        this.logger.warn('[dsh-agy-bridge] gateway event peer loop ended:', err);
      }
    });
  }

  async stop(): Promise<void> {
    this.abort.abort(new Error('dsh-agy-bridge stopped'));
    this.clientId = undefined;
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    await this.loopPromise?.catch(() => undefined);
    this.loopPromise = undefined;
  }

  listPendingApprovals(sessionId?: string): PendingApprovalItem[] {
    const out: PendingApprovalItem[] = [];
    for (const item of this.pendingApprovals.values()) {
      if (sessionId && item.sessionId !== sessionId) continue;
      out.push({
        kind: 'approval',
        eventId: item.eventId,
        sessionId: item.sessionId,
        toolName: item.toolName,
        ...(item.callId === undefined ? {} : { callId: item.callId }),
        ...(item.reason === undefined ? {} : { reason: item.reason }),
        createdAt: item.createdAt,
      });
    }
    return out;
  }

  listPendingQuestions(sessionId?: string): PendingQuestionItem[] {
    const out: PendingQuestionItem[] = [];
    for (const item of this.pendingQuestions.values()) {
      if (sessionId && item.sessionId !== sessionId) continue;
      out.push({
        kind: 'question',
        source: 'live_waterfall',
        eventId: item.eventId,
        ...(item.callId === undefined ? {} : { callId: item.callId }),
        sessionId: item.sessionId,
        questions: item.questions,
        createdAt: item.createdAt,
      });
    }
    return out;
  }

  hasPendingEvent(eventId: string): 'approval' | 'question' | undefined {
    if (this.pendingApprovals.has(eventId)) return 'approval';
    if (this.pendingQuestions.has(eventId)) return 'question';
    return undefined;
  }

  async respondApproval(eventId: string, outcome: ApprovalOutcome): Promise<{
    readonly settled: true;
    readonly eventId: string;
    readonly sessionId: string;
    readonly toolName: string;
    readonly outcome: ApprovalOutcome;
  }> {
    const pending = this.pendingApprovals.get(eventId);
    if (!pending) {
      throw new BridgeRpcError(
        'approval/not-found',
        `Pending approval "${eventId}" not found (it may have already been answered in Web UI or cancelled).`,
      );
    }
    await this.sendEventResult(eventId, outcome);
    this.pendingApprovals.delete(eventId);
    return {
      settled: true,
      eventId,
      sessionId: pending.sessionId,
      toolName: pending.toolName,
      outcome,
    };
  }

  async respondQuestion(
    eventId: string,
    answers: readonly {
      readonly id: string;
      readonly selected: readonly string[];
      readonly custom?: string;
    }[],
  ): Promise<{
    readonly settled: true;
    readonly eventId: string;
    readonly sessionId: string;
  }> {
    const pending = this.pendingQuestions.get(eventId);
    if (!pending) {
      throw new BridgeRpcError(
        'question/not-found',
        `Pending live question "${eventId}" not found (it may have already been answered in Web UI, timed out into continued state, or cancelled).`,
      );
    }
    const normalizedAnswers = answers.map((a) => ({
      id: a.id,
      selected: [...a.selected],
      ...(a.custom === undefined ? {} : { custom: a.custom }),
    }));
    await this.sendEventResult(eventId, { answers: normalizedAnswers });
    this.pendingQuestions.delete(eventId);
    return {
      settled: true,
      eventId,
      sessionId: pending.sessionId,
    };
  }

  private async sendEventResult(eventId: string, value: unknown): Promise<void> {
    if (!this.peer || !this.clientId) {
      throw new BridgeRpcError(
        'bridge/gateway-disconnected',
        'Gateway event peer is not currently connected.',
      );
    }

    const fetchHandler = this.connection.createSharedFetchHandler('/api');
    const rpcId = randomUUID();
    const request = new Request('http://localhost/api/$events/result', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method: '$events/result',
        payload: {
          args: {
            clientId: this.clientId,
            eventId,
            outcome: { kind: 'result', value },
          },
        },
      }),
    });

    const response = await fetchHandler.fetch(request, this.peer);
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new BridgeRpcError(
        'bridge/gateway-rpc-failed',
        `Gateway rejected $events/result with HTTP ${response.status}: ${text}`,
      );
    }

    const body = (await response.json().catch(() => undefined)) as
      | { readonly result?: { readonly ok?: boolean; readonly error?: { readonly code?: string; readonly message?: string } } }
      | undefined;

    if (body?.result?.ok === false) {
      throw new BridgeRpcError(
        body.result.error?.code ?? 'bridge/gateway-rpc-failed',
        body.result.error?.message ?? 'Gateway rejected $events/result.',
      );
    }
  }

  private async runLoop(): Promise<void> {
    let backoffMs = 150;
    while (!this.abort.signal.aborted) {
      try {
        if (!this.peer) return;
        const stream = await this.gateway.wireStream.open(
          '$events',
          { args: {} },
          emptyAsyncIterable(),
          this.peer,
          this.abort.signal,
        );
        backoffMs = 150;

        for await (const rawFrame of stream) {
          if (this.abort.signal.aborted) break;
          this.handleFrame(rawFrame);
        }
      } catch (error) {
        if (this.abort.signal.aborted) return;
        // api-remotes may register slightly after our plugin boots; retry cleanly.
        this.logger.debug?.('[dsh-agy-bridge] retrying gateway $events stream:', error);
      } finally {
        this.clientId = undefined;
        this.pendingApprovals.clear();
        this.pendingQuestions.clear();
      }

      if (this.abort.signal.aborted) return;
      await sleepAbortable(backoffMs, this.abort.signal);
      backoffMs = Math.min(backoffMs * 2, 3_000);
    }
  }

  private handleFrame(rawFrame: unknown): void {
    const frame = asRecord(rawFrame);
    if (!frame) return;

    if (frame.type === 'ready' && typeof frame.clientId === 'string') {
      this.clientId = frame.clientId;
      return;
    }

    if (frame.type === 'cancel' && typeof frame.eventId === 'string') {
      this.pendingApprovals.delete(frame.eventId);
      this.pendingQuestions.delete(frame.eventId);
      return;
    }

    if (frame.type === 'waterfall' && typeof frame.eventId === 'string' && typeof frame.agentId === 'string') {
      const eventName = frame.event;
      const req = asRecord(frame.request) ?? {};

      if (eventName === 'approval/request') {
        const toolName = typeof req.toolName === 'string' ? req.toolName : 'unknown_tool';
        const callId = typeof req.callId === 'string' ? req.callId : undefined;
        const reason =
          (typeof req.reason === 'string' && req.reason.length > 0 ? req.reason : undefined) ??
          extractLocalizedReason(req.displayReason);
        this.pendingApprovals.set(frame.eventId, {
          eventId: frame.eventId,
          sessionId: frame.agentId,
          toolName,
          ...(callId === undefined ? {} : { callId }),
          ...(reason === undefined ? {} : { reason }),
          createdAt: Date.now(),
        });
      } else if (eventName === 'user-questions/request') {
        const questions = Array.isArray(req.questions) ? req.questions : [];
        const wait = asRecord(req.wait);
        const callId = typeof wait?.callId === 'string' ? wait.callId : undefined;
        this.pendingQuestions.set(frame.eventId, {
          eventId: frame.eventId,
          sessionId: frame.agentId,
          ...(callId === undefined ? {} : { callId }),
          questions,
          createdAt: Date.now(),
        });
      }
    }
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
