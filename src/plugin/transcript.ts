/**
 * UI-Parity Transcript Projector & On-Demand Drill-Down Inspector.
 *
 * Transforms raw DSH SessionEvent logs into a clean, Web-UI-equivalent
 * conversation view for human + Antigravity co-piloting:
 * - Shows all user/AGY/assistant messages with explicit speaker attribution.
 * - Automatically collapses tool calls, thinking blocks, and slash commands into
 *   compact single-entry stubs with stable `itemId`s.
 * - Filters out noisy protocol/framing events (request/header, system/message,
 *   developer/message, assistant/attempt, raw stream deltas).
 * - Supports incremental `afterSeq` catch-up, turn slicing, and surgical
 *   on-demand inspection (`dsh_session_inspect`) with char/line slicing & grep.
 */

import type {
  SessionInspectParams,
  SessionReadParams,
  SessionReadResult,
  SpeakerKind,
  TranscriptDetailLevel,
  TranscriptItem,
  TranscriptTurn,
} from '../shared/types.ts';
import type { DshSessionEvent } from './dsh-types.ts';

export const AGY_REQUEST_ID_PREFIX = 'agy-mcp:';

interface ParsedToolCall {
  readonly callId: string;
  readonly seq: number;
  readonly time: number;
  readonly name: string;
  readonly rawArguments: string;
  readonly parsedArguments?: unknown;
  resultSeq?: number;
  resultTime?: number;
  resultContent?: readonly unknown[];
  resultText?: string;
  isError?: boolean;
  errorCode?: string;
  errorMessage?: string;
  meta?: unknown;
  approvalOutcome?: string;
  childSessionId?: string;
}

interface ParsedCommand {
  readonly commandId: string;
  readonly seq: number;
  readonly time: number;
  readonly name: string;
  readonly args?: string;
  doneSeq?: number;
  status: 'running' | 'success' | 'error';
  text?: string;
}

interface IndexedThinking {
  readonly itemId: string;
  readonly seq: number;
  readonly time: number;
  readonly text: string;
}

interface IndexedMessage {
  readonly itemId: string;
  readonly seq: number;
  readonly time: number;
  readonly role: 'user' | 'assistant';
  readonly speaker?: SpeakerKind;
  readonly text: string;
}

interface IndexedSession {
  readonly turns: TranscriptTurn[];
  readonly standaloneItems: TranscriptItem[];
  readonly toolsByCallId: Map<string, ParsedToolCall>;
  readonly commandsById: Map<string, ParsedCommand>;
  readonly thinkingById: Map<string, IndexedThinking>;
  readonly messagesById: Map<string, IndexedMessage>;
  readonly eventsBySeq: Map<number, DshSessionEvent>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractTextFromBlocks(content: unknown): {
  readonly text: string;
  readonly attachments: { readonly type: 'image' | 'file'; readonly name?: string }[];
} {
  if (typeof content === 'string') {
    return { text: content, attachments: [] };
  }
  if (!Array.isArray(content)) {
    return { text: '', attachments: [] };
  }
  const parts: string[] = [];
  const attachments: { readonly type: 'image' | 'file'; readonly name?: string }[] = [];
  for (const block of content) {
    const rec = asRecord(block);
    if (!rec) continue;
    if (rec.type === 'text' && typeof rec.text === 'string') {
      parts.push(rec.text);
    } else if (rec.type === 'image') {
      const att = asRecord(rec.attachment);
      const name = typeof att?.name === 'string' ? att.name : undefined;
      attachments.push(name === undefined ? { type: 'image' } : { type: 'image', name });
    } else if (rec.type === 'file') {
      const att = asRecord(rec.attachment);
      const name = typeof att?.name === 'string' ? att.name : undefined;
      attachments.push(name === undefined ? { type: 'file' } : { type: 'file', name });
    }
  }
  return { text: parts.join('\n'), attachments };
}

function classifyUserSpeaker(data: Record<string, unknown>): SpeakerKind {
  const source = asRecord(data.source);
  const kind = typeof source?.kind === 'string' ? source.kind : undefined;
  const rpcId = typeof source?.rpcId === 'string' ? source.rpcId : undefined;

  if (rpcId?.startsWith(AGY_REQUEST_ID_PREFIX)) {
    return 'agy_mcp';
  }
  if (kind === 'user' || kind === undefined) {
    return 'human_web';
  }
  if (kind === 'retry') {
    return 'retry';
  }
  if (kind === 'user-question-reply') {
    return 'user_question_reply';
  }
  if (kind === 'agent-message') {
    return 'subagent_relay';
  }
  return 'system_injected';
}

function summarizeToolArgs(name: string, rawArgs: string, parsedArgs: unknown): string {
  const rec = asRecord(parsedArgs);
  if (!rec) {
    const trimmed = rawArgs.replace(/\s+/g, ' ').trim();
    return trimmed.length > 100 ? `${trimmed.slice(0, 97)}...` : trimmed;
  }

  // Prioritize the most informative argument keys first (UI-card style).
  const priorityKeys = [
    'command',
    'cmd',
    'script',
    'path',
    'file_path',
    'filePath',
    'pattern',
    'query',
    'url',
    'prompt',
    'task',
    'action',
    'session_id',
    'sessionId',
    'name',
  ];

  const pieces: string[] = [];
  for (const key of priorityKeys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      const compact = val.replace(/\s+/g, ' ').trim();
      const short = compact.length > 72 ? `${compact.slice(0, 69)}...` : compact;
      pieces.push(pieces.length === 0 ? short : `${key}=${short}`);
      if (pieces.length >= 2) break;
    }
  }

  if (typeof rec.start_line === 'number' || typeof rec.startLine === 'number') {
    const s = (rec.start_line ?? rec.startLine) as number;
    const e = (rec.end_line ?? rec.endLine) as number | undefined;
    pieces.push(e !== undefined ? `L${s}-${e}` : `L${s}`);
  }

  if (pieces.length === 0) {
    const keys = Object.keys(rec).slice(0, 3);
    if (keys.length === 0) return `${name}()`;
    for (const k of keys) {
      const v = rec[k];
      const rendered = typeof v === 'string' ? v : JSON.stringify(v);
      const compact = (rendered ?? '').replace(/\s+/g, ' ').trim();
      pieces.push(`${k}=${compact.length > 40 ? `${compact.slice(0, 37)}...` : compact}`);
    }
  }

  const joined = pieces.join(' | ');
  return joined.length > 140 ? `${joined.slice(0, 137)}...` : joined;
}

function extractChildSessionId(meta: unknown, resultText: string): string | undefined {
  const rec = asRecord(meta);
  if (rec) {
    for (const key of ['childSessionId', 'sessionId', 'subagentSessionId']) {
      if (typeof rec[key] === 'string' && rec[key].length > 0) {
        return rec[key];
      }
    }
  }
  const match = resultText.match(/"(?:childSessionId|subagentSessionId)"\s*:\s*"([^"]+)"/);
  return match?.[1];
}

function truncateText(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean; readonly totalChars: number } {
  if (text.length <= maxChars) {
    return { text, truncated: false, totalChars: text.length };
  }
  return {
    text: `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars; call dsh_session_inspect with this itemId to read full text]`,
    truncated: true,
    totalChars: text.length,
  };
}

function buildIndexedSession(
  events: readonly DshSessionEvent[],
  detail: TranscriptDetailLevel,
  includeSystemInjections: boolean,
  maxTextChars: number,
): IndexedSession {
  const eventsBySeq = new Map<number, DshSessionEvent>();
  const toolsByCallId = new Map<string, ParsedToolCall>();
  const commandsById = new Map<string, ParsedCommand>();
  const thinkingById = new Map<string, IndexedThinking>();
  const messagesById = new Map<string, IndexedMessage>();

  // Pass 1: collect tool results, approval outcomes, and command completions so
  // each call card can be rendered cleanly at its invocation position.
  const approvalByCallId = new Map<string, string>();
  const approvalIdToCallId = new Map<string, string>();

  for (const ev of events) {
    eventsBySeq.set(ev.seq, ev);
    if (ev.type === 'approval/asked') {
      const id = typeof ev.data.id === 'string' ? ev.data.id : undefined;
      const callId = typeof ev.data.callId === 'string' ? ev.data.callId : undefined;
      if (id && callId) approvalIdToCallId.set(id, callId);
    } else if (ev.type === 'approval/decided') {
      const id = typeof ev.data.id === 'string' ? ev.data.id : undefined;
      const outcome = typeof ev.data.outcome === 'string' ? ev.data.outcome : undefined;
      const callId = id ? approvalIdToCallId.get(id) : undefined;
      if (callId && outcome) approvalByCallId.set(callId, outcome);
    } else if (ev.type === 'tool/call') {
      const callId = typeof ev.data.callId === 'string' ? ev.data.callId : `seq_${ev.seq}`;
      const name = typeof ev.data.name === 'string' ? ev.data.name : 'unknown_tool';
      const rawArguments =
        typeof ev.data.arguments === 'string'
          ? ev.data.arguments
          : JSON.stringify(ev.data.arguments ?? {});
      let parsedArguments: unknown;
      try {
        parsedArguments = JSON.parse(rawArguments);
      } catch {
        parsedArguments = undefined;
      }
      toolsByCallId.set(callId, {
        callId,
        seq: ev.seq,
        time: ev.time,
        name,
        rawArguments,
        parsedArguments,
      });
    } else if (ev.type === 'tool/result') {
      const msg = asRecord(ev.data.message);
      const callId = typeof msg?.toolCallId === 'string'
        ? msg.toolCallId
        : typeof msg?.callId === 'string'
          ? msg.callId
          : typeof ev.data.callId === 'string'
            ? ev.data.callId
            : undefined;
      if (callId) {
        let entry = toolsByCallId.get(callId);
        if (!entry) {
          entry = {
            callId,
            seq: ev.seq,
            time: ev.time,
            name: typeof msg?.toolName === 'string' ? msg.toolName : 'unknown_tool',
            rawArguments: '{}',
          };
          toolsByCallId.set(callId, entry);
        }
        const extracted = extractTextFromBlocks(msg?.content);
        entry.resultSeq = ev.seq;
        entry.resultTime = ev.time;
        if (Array.isArray(msg?.content)) {
          entry.resultContent = msg.content as readonly unknown[];
        }
        entry.resultText = extracted.text;
        entry.isError = Boolean(msg?.isError);
        const err = asRecord(ev.data.error);
        if (typeof err?.code === 'string') entry.errorCode = err.code;
        if (typeof err?.reason === 'string') entry.errorMessage = err.reason;
        entry.meta = ev.data.meta;
        const childId = extractChildSessionId(ev.data.meta, extracted.text);
        if (childId !== undefined) {
          entry.childSessionId = childId;
        }
      }
    } else if (ev.type === 'command/run') {
      const commandId = typeof ev.data.commandId === 'string' ? ev.data.commandId : `cmd_${ev.seq}`;
      const name = typeof ev.data.name === 'string' ? ev.data.name : 'command';
      const args = typeof ev.data.args === 'string' ? ev.data.args : undefined;
      commandsById.set(commandId, {
        commandId,
        seq: ev.seq,
        time: ev.time,
        name,
        ...(args === undefined ? {} : { args }),
        status: 'running',
      });
    } else if (ev.type === 'command/done') {
      const commandId = typeof ev.data.commandId === 'string' ? ev.data.commandId : undefined;
      const existing = commandId ? commandsById.get(commandId) : undefined;
      if (existing) {
        existing.doneSeq = ev.seq;
        existing.status = ev.data.kind === 'error' ? 'error' : 'success';
        if (typeof ev.data.text === 'string') existing.text = ev.data.text;
      }
    }
  }

  for (const [callId, outcome] of approvalByCallId.entries()) {
    const tool = toolsByCallId.get(callId);
    if (tool) tool.approvalOutcome = outcome;
  }

  // Pass 2: build turn-grouped UI-parity items in strict chronological order.
  const turns: {
    turn: number;
    startSeq: number;
    endSeq?: number;
    status: string;
    items: TranscriptItem[];
  }[] = [];
  const standaloneItems: TranscriptItem[] = [];
  let currentTurn: (typeof turns)[number] | undefined;

  const pushItem = (item: TranscriptItem) => {
    if (currentTurn) {
      currentTurn.items.push(item);
    } else {
      standaloneItems.push(item);
    }
  };

  for (const ev of events) {
    switch (ev.type) {
      case 'turn/start': {
        const turnNum = typeof ev.data.turn === 'number' ? ev.data.turn : turns.length + 1;
        currentTurn = {
          turn: turnNum,
          startSeq: ev.seq,
          status: 'running',
          items: [],
        };
        turns.push(currentTurn);
        break;
      }

      case 'turn/end': {
        const reason = asRecord(ev.data.reason);
        const kind = typeof reason?.kind === 'string' ? reason.kind : 'completed';
        if (currentTurn) {
          currentTurn.endSeq = ev.seq;
          currentTurn.status = kind;
          if (kind === 'error') {
            const err = asRecord(reason?.error);
            const msg = typeof err?.message === 'string' ? err.message : 'Turn ended with error';
            currentTurn.items.push({
              kind: 'notice',
              seq: ev.seq,
              time: ev.time,
              eventType: 'turn/end',
              summary: `Turn failed: ${msg}`,
            });
          } else if (kind === 'aborted') {
            currentTurn.items.push({
              kind: 'notice',
              seq: ev.seq,
              time: ev.time,
              eventType: 'turn/end',
              summary: 'Turn cancelled.',
            });
          }
          currentTurn = undefined;
        }
        break;
      }

      case 'user/message': {
        const speaker = classifyUserSpeaker(ev.data);
        if (speaker === 'system_injected' && !includeSystemInjections) {
          break;
        }
        const extracted = extractTextFromBlocks(ev.data.content);
        if (extracted.text.trim().length === 0 && extracted.attachments.length === 0) {
          break;
        }
        const itemId = `msg:${ev.seq}`;
        messagesById.set(itemId, {
          itemId,
          seq: ev.seq,
          time: ev.time,
          role: 'user',
          speaker,
          text: extracted.text,
        });
        const bounded = truncateText(extracted.text, maxTextChars);
        pushItem({
          kind: 'user',
          itemId,
          seq: ev.seq,
          time: ev.time,
          speaker,
          text: bounded.text,
          ...(bounded.truncated ? { truncated: true as const, totalChars: bounded.totalChars } : {}),
          ...(extracted.attachments.length > 0 ? { attachments: extracted.attachments } : {}),
        });
        break;
      }

      case 'assistant/message': {
        const msg = asRecord(ev.data.message);
        const content = Array.isArray(msg?.content) ? msg.content : [];
        const textParts: string[] = [];

        content.forEach((rawBlock, idx) => {
          const block = asRecord(rawBlock);
          if (!block) return;
          if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim().length > 0) {
            const itemId = `think:${ev.seq}:${idx}`;
            thinkingById.set(itemId, {
              itemId,
              seq: ev.seq,
              time: ev.time,
              text: block.text,
            });
            if (detail !== 'text_only') {
              const oneLine = block.text.replace(/\s+/g, ' ').trim();
              pushItem({
                kind: 'thinking',
                itemId,
                seq: ev.seq,
                chars: block.text.length,
                preview: oneLine.length > 140 ? `${oneLine.slice(0, 137)}...` : oneLine,
                ...(detail === 'with_thinking' ? { text: block.text } : {}),
              });
            }
          } else if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text);
          }
        });

        const fullText = textParts.join('\n').trim();
        if (fullText.length > 0) {
          const itemId = `msg:${ev.seq}`;
          messagesById.set(itemId, {
            itemId,
            seq: ev.seq,
            time: ev.time,
            role: 'assistant',
            text: fullText,
          });
          const bounded = truncateText(fullText, maxTextChars);
          pushItem({
            kind: 'assistant',
            itemId,
            seq: ev.seq,
            time: ev.time,
            text: bounded.text,
            ...(bounded.truncated ? { truncated: true as const, totalChars: bounded.totalChars } : {}),
            ...(ev.data.interrupted === true ? { interrupted: true as const } : {}),
          });
        }
        break;
      }

      case 'tool/call': {
        if (detail === 'text_only') break;
        const callId = typeof ev.data.callId === 'string' ? ev.data.callId : `seq_${ev.seq}`;
        const tool = toolsByCallId.get(callId);
        if (!tool) break;
        const status: 'pending' | 'ok' | 'error' =
          tool.resultSeq === undefined ? 'pending' : tool.isError ? 'error' : 'ok';
        const durationMs =
          tool.resultTime !== undefined && tool.resultTime >= tool.time
            ? tool.resultTime - tool.time
            : undefined;
        const errText = tool.isError
          ? (tool.errorMessage ?? tool.resultText ?? '').replace(/\s+/g, ' ').trim()
          : '';

        pushItem({
          kind: 'tool',
          itemId: `call:${tool.callId}`,
          callId: tool.callId,
          seq: tool.seq,
          ...(tool.resultSeq === undefined ? {} : { resultSeq: tool.resultSeq }),
          name: tool.name,
          summary: summarizeToolArgs(tool.name, tool.rawArguments, tool.parsedArguments),
          status,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(tool.resultText === undefined ? {} : { resultChars: tool.resultText.length }),
          ...(tool.errorCode === undefined ? {} : { errorCode: tool.errorCode }),
          ...(errText.length > 0
            ? { errorPreview: errText.length > 140 ? `${errText.slice(0, 137)}...` : errText }
            : {}),
          ...(tool.approvalOutcome === undefined ? {} : { approval: tool.approvalOutcome }),
          ...(tool.meta === undefined ? {} : { hasMeta: true }),
          ...(tool.childSessionId === undefined ? {} : { childSessionId: tool.childSessionId }),
        });
        break;
      }

      case 'command/run': {
        if (detail === 'text_only') break;
        const commandId = typeof ev.data.commandId === 'string' ? ev.data.commandId : `cmd_${ev.seq}`;
        const cmd = commandsById.get(commandId);
        if (!cmd) break;
        const summary = cmd.text
          ? cmd.text.replace(/\s+/g, ' ').trim().slice(0, 140)
          : undefined;
        pushItem({
          kind: 'command',
          itemId: `cmd:${cmd.commandId}`,
          commandId: cmd.commandId,
          seq: cmd.seq,
          ...(cmd.doneSeq === undefined ? {} : { doneSeq: cmd.doneSeq }),
          name: `/${cmd.name}`,
          ...(cmd.args === undefined ? {} : { args: cmd.args }),
          status: cmd.status,
          ...(summary === undefined ? {} : { summary }),
        });
        break;
      }

      case 'model/selection': {
        if (detail === 'text_only') break;
        const provider = typeof ev.data.provider === 'string' ? ev.data.provider : '';
        const model = typeof ev.data.model === 'string' ? ev.data.model : '';
        const effort = typeof ev.data.reasoningEffort === 'string' ? ` (effort=${ev.data.reasoningEffort})` : '';
        pushItem({
          kind: 'notice',
          seq: ev.seq,
          time: ev.time,
          eventType: ev.type,
          summary: `Model switched to ${provider}/${model}${effort}`,
        });
        break;
      }

      case 'permission/preset': {
        if (detail === 'text_only') break;
        pushItem({
          kind: 'notice',
          seq: ev.seq,
          time: ev.time,
          eventType: ev.type,
          summary: `Permission preset switched to ${String(ev.data.preset ?? '')}`,
        });
        break;
      }

      case 'plan/mode': {
        if (detail === 'text_only') break;
        pushItem({
          kind: 'notice',
          seq: ev.seq,
          time: ev.time,
          eventType: ev.type,
          summary: ev.data.active ? 'Plan mode enabled' : 'Plan mode disabled',
        });
        break;
      }

      default:
        // Intentionally filter out noisy internal protocol events:
        // step/start, step/end, request/header, request/context, system/message,
        // developer/message, assistant/attempt, tool/result (folded into tool/call),
        // command/done (folded into command/run), approval/* (folded into tool/call),
        // session/end-seed, agent/inbox/spliced, etc.
        break;
    }
  }

  return {
    turns,
    standaloneItems,
    toolsByCallId,
    commandsById,
    thinkingById,
    messagesById,
    eventsBySeq,
  };
}

export function projectSessionRead(
  events: readonly DshSessionEvent[],
  params: SessionReadParams,
  runtimeState: { readonly cursor: number; readonly running: boolean; readonly pendingInput: readonly string[] },
): SessionReadResult {
  const detail: TranscriptDetailLevel = params.detail ?? 'compact';
  const includeSystemInjections = params.includeSystemInjections ?? false;
  const maxTextChars = Math.min(Math.max(params.maxTextChars ?? 12_000, 500), 100_000);
  const limitTurns = Math.min(Math.max(params.limitTurns ?? 20, 1), 100);

  const indexed = buildIndexedSession(events, detail, includeSystemInjections, maxTextChars);
  const totalTurns = indexed.turns.length;

  let filteredTurns = indexed.turns;
  let filteredStandalone = indexed.standaloneItems;

  if (params.fromTurn !== undefined) {
    filteredTurns = filteredTurns.filter((t) => t.turn >= params.fromTurn!);
  }
  if (params.toTurn !== undefined) {
    filteredTurns = filteredTurns.filter((t) => t.turn <= params.toTurn!);
  }

  if (params.afterSeq !== undefined) {
    const after = params.afterSeq;
    filteredTurns = filteredTurns
      .map((t) => ({
        ...t,
        items: t.items.filter((item) => {
          const effectiveSeq =
            item.kind === 'tool'
              ? Math.max(item.seq, item.resultSeq ?? item.seq)
              : item.kind === 'command'
                ? Math.max(item.seq, item.doneSeq ?? item.seq)
                : item.seq;
          return effectiveSeq > after;
        }),
      }))
      .filter((t) => t.items.length > 0 || (t.endSeq !== undefined && t.endSeq > after));
    filteredStandalone = filteredStandalone.filter((item) => item.seq > after);
  }

  if (params.beforeSeq !== undefined) {
    const before = params.beforeSeq;
    filteredTurns = filteredTurns.filter((t) => t.startSeq < before);
    filteredStandalone = filteredStandalone.filter((item) => item.seq < before);
  }

  // Keep the most recent `limitTurns` turns when paging without an explicit fromTurn.
  let hasMoreBefore = false;
  if (filteredTurns.length > limitTurns) {
    hasMoreBefore = true;
    filteredTurns =
      params.fromTurn !== undefined
        ? filteredTurns.slice(0, limitTurns)
        : filteredTurns.slice(filteredTurns.length - limitTurns);
  } else if (params.beforeSeq !== undefined && indexed.turns.length > 0) {
    const firstReturned = filteredTurns[0];
    const firstOverall = indexed.turns[0];
    if (firstReturned && firstOverall && firstReturned.startSeq > firstOverall.startSeq) {
      hasMoreBefore = true;
    }
  }

  let oldestSeq: number | null = null;
  let newestSeq: number | null = null;
  const trackSeq = (s: number) => {
    if (oldestSeq === null || s < oldestSeq) oldestSeq = s;
    if (newestSeq === null || s > newestSeq) newestSeq = s;
  };

  for (const t of filteredTurns) {
    trackSeq(t.startSeq);
    if (t.endSeq !== undefined) trackSeq(t.endSeq);
    for (const item of t.items) {
      trackSeq(item.seq);
      if (item.kind === 'tool' && item.resultSeq !== undefined) trackSeq(item.resultSeq);
      if (item.kind === 'command' && item.doneSeq !== undefined) trackSeq(item.doneSeq);
    }
  }
  for (const item of filteredStandalone) {
    trackSeq(item.seq);
  }

  return {
    sessionId: params.sessionId,
    ...(params.subagentChildId === undefined ? {} : { subagentChildId: params.subagentChildId }),
    cursor: runtimeState.cursor,
    running: runtimeState.running,
    pendingInput: runtimeState.pendingInput,
    totalTurns,
    returnedRange: { oldestSeq, newestSeq },
    hasMoreBefore,
    turns: filteredTurns,
    ...(filteredStandalone.length > 0 ? { standaloneItems: filteredStandalone } : {}),
  };
}

function sliceTextPayload(
  text: string,
  params: SessionInspectParams,
): {
  readonly text: string;
  readonly totalChars: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly nextOffsetChars?: number;
} {
  const limitChars = Math.min(Math.max(params.limitChars ?? 8_000, 200), 60_000);
  const allLines = text.split(/\r?\n/);
  let working = text;

  if (params.grepLines && params.grepLines.length > 0) {
    const needle = params.grepLines.toLowerCase();
    const matched = allLines
      .map((line, i) => ({ line, num: i + 1 }))
      .filter((row) => row.line.toLowerCase().includes(needle))
      .map((row) => `${row.num}: ${row.line}`);
    working = matched.join('\n');
  } else if (params.headLines !== undefined || params.tailLines !== undefined) {
    const head = params.headLines !== undefined ? Math.max(0, params.headLines) : 0;
    const tail = params.tailLines !== undefined ? Math.max(0, params.tailLines) : 0;
    if (head > 0 && tail > 0 && head + tail < allLines.length) {
      working = [
        ...allLines.slice(0, head),
        `... [${allLines.length - head - tail} lines omitted] ...`,
        ...allLines.slice(allLines.length - tail),
      ].join('\n');
    } else if (head > 0) {
      working = allLines.slice(0, head).join('\n');
    } else if (tail > 0) {
      working = allLines.slice(Math.max(0, allLines.length - tail)).join('\n');
    }
  }

  const offset = Math.max(0, params.offsetChars ?? 0);
  const slice = working.slice(offset, offset + limitChars);
  const truncated = offset + slice.length < working.length;

  return {
    text: slice,
    totalChars: working.length,
    totalLines: allLines.length,
    truncated,
    ...(truncated ? { nextOffsetChars: offset + slice.length } : {}),
  };
}

/**
 * Surgical on-demand drill-down for collapsed tool calls, thinking blocks,
 * truncated messages, commands, seq ranges, or filtered searches.
 */
export function inspectSessionItems(
  events: readonly DshSessionEvent[],
  params: SessionInspectParams,
): Record<string, unknown> {
  const indexed = buildIndexedSession(events, 'compact', true, Number.MAX_SAFE_INTEGER);
  const section = params.section ?? 'both';

  const formatTool = (tool: ParsedToolCall): Record<string, unknown> => {
    const out: Record<string, unknown> = {
      itemId: `call:${tool.callId}`,
      kind: 'tool',
      callId: tool.callId,
      name: tool.name,
      seq: tool.seq,
      ...(tool.resultSeq === undefined ? {} : { resultSeq: tool.resultSeq }),
      status: tool.resultSeq === undefined ? 'pending' : tool.isError ? 'error' : 'ok',
      ...(tool.approvalOutcome === undefined ? {} : { approval: tool.approvalOutcome }),
      ...(tool.errorCode === undefined ? {} : { errorCode: tool.errorCode }),
      ...(tool.errorMessage === undefined ? {} : { errorMessage: tool.errorMessage }),
      ...(tool.childSessionId === undefined ? {} : { childSessionId: tool.childSessionId }),
    };

    if (section === 'args' || section === 'both') {
      out.arguments = tool.parsedArguments ?? sliceTextPayload(tool.rawArguments, params);
    }
    if ((section === 'result' || section === 'both') && tool.resultText !== undefined) {
      out.result = sliceTextPayload(tool.resultText, params);
    }
    if ((section === 'meta' || section === 'both') && tool.meta !== undefined) {
      out.meta = tool.meta;
    }
    return out;
  };

  // Mode 1: Batch lookup by itemIds
  if (params.itemIds && params.itemIds.length > 0) {
    const items: Record<string, unknown>[] = [];
    const missing: string[] = [];

    for (const rawId of params.itemIds) {
      if (rawId.startsWith('call:')) {
        const callId = rawId.slice(5);
        const tool = indexed.toolsByCallId.get(callId);
        if (tool) items.push(formatTool(tool));
        else missing.push(rawId);
      } else if (rawId.startsWith('think:')) {
        const thought = indexed.thinkingById.get(rawId);
        if (thought) {
          items.push({
            itemId: thought.itemId,
            kind: 'thinking',
            seq: thought.seq,
            time: thought.time,
            ...sliceTextPayload(thought.text, params),
          });
        } else {
          missing.push(rawId);
        }
      } else if (rawId.startsWith('msg:')) {
        const msg = indexed.messagesById.get(rawId);
        if (msg) {
          items.push({
            itemId: msg.itemId,
            kind: msg.role,
            ...(msg.speaker === undefined ? {} : { speaker: msg.speaker }),
            seq: msg.seq,
            time: msg.time,
            ...sliceTextPayload(msg.text, params),
          });
        } else {
          missing.push(rawId);
        }
      } else if (rawId.startsWith('cmd:')) {
        const cmdId = rawId.slice(4);
        const cmd = indexed.commandsById.get(cmdId);
        if (cmd) {
          items.push({
            itemId: rawId,
            kind: 'command',
            commandId: cmd.commandId,
            seq: cmd.seq,
            ...(cmd.doneSeq === undefined ? {} : { doneSeq: cmd.doneSeq }),
            name: `/${cmd.name}`,
            ...(cmd.args === undefined ? {} : { args: cmd.args }),
            status: cmd.status,
            ...(cmd.text === undefined ? {} : { output: sliceTextPayload(cmd.text, params) }),
          });
        } else {
          missing.push(rawId);
        }
      } else {
        // Fallback: allow bare callId without "call:" prefix.
        const tool = indexed.toolsByCallId.get(rawId);
        if (tool) items.push(formatTool(tool));
        else missing.push(rawId);
      }
    }

    return {
      sessionId: params.sessionId,
      items,
      ...(missing.length > 0 ? { missing } : {}),
    };
  }

  // Mode 2: Filter/search across all tool calls in session
  if (params.filter) {
    const f = params.filter;
    const maxItems = Math.min(Math.max(f.limit ?? 20, 1), 100);
    const needle = f.grep?.toLowerCase();
    const matched: Record<string, unknown>[] = [];

    for (const tool of indexed.toolsByCallId.values()) {
      if (f.toolName && tool.name.toLowerCase() !== f.toolName.toLowerCase()) continue;
      if (f.onlyErrors && !tool.isError) continue;
      if (needle) {
        const haystack = `${tool.name}\n${tool.rawArguments}\n${tool.resultText ?? ''}\n${tool.errorMessage ?? ''}`.toLowerCase();
        if (!haystack.includes(needle)) continue;
      }
      matched.push(formatTool(tool));
      if (matched.length >= maxItems) break;
    }

    return {
      sessionId: params.sessionId,
      matchedCount: matched.length,
      items: matched,
    };
  }

  // Mode 3: Explicit sequence range inspection (bounded & excluding raw stream noise)
  if (params.seqRange) {
    const { startSeq, endSeq } = params.seqRange;
    const rawEvents: Record<string, unknown>[] = [];
    for (const ev of events) {
      if (ev.seq < startSeq || ev.seq > endSeq) continue;
      // Exclude request/header (contains full tool schemas) and raw token stream deltas for brevity.
      if (ev.type === 'request/header' || ev.type === 'assistant/attempt') {
        rawEvents.push({ seq: ev.seq, type: ev.type, time: ev.time, omitted: 'internal_protocol_frame' });
        continue;
      }
      if (ev.type === 'assistant/message') {
        const { stream: _stream, ...rest } = ev.data;
        rawEvents.push({ seq: ev.seq, type: ev.type, time: ev.time, data: rest });
        continue;
      }
      rawEvents.push({ seq: ev.seq, type: ev.type, time: ev.time, data: ev.data });
      if (rawEvents.length >= 100) break;
    }

    return {
      sessionId: params.sessionId,
      seqRange: { startSeq, endSeq },
      events: rawEvents,
    };
  }

  return {
    sessionId: params.sessionId,
    error: 'Provide at least one of: itemIds, filter, or seqRange.',
  };
}
