/**
 * UI-Parity Transcript Projector & On-Demand Drill-Down Inspector.
 *
 * Transforms raw DSH SessionEvent logs into a clean, Web-UI-equivalent
 * conversation view for human + Antigravity co-piloting:
 * - Shows user/AGY/assistant messages with explicit speaker attribution.
 * - Collapses tool calls, thinking blocks, and slash commands into compact
 *   cards with stable `itemId`s; digest mode rolls routine activity into one
 *   summary while preserving dialogue, failures, pending calls, subagents,
 *   and notices.
 * - Supports incremental `afterSeq` catch-up, strict beforeSeq bounds, turn
 *   slicing, history-truncation flags, soft response budgets and surgical
 *   inspection with char/line slicing & grep.
 */

import {
  DEFAULT_MAX_ITEMS,
  DEFAULT_RESPONSE_CHARS,
  MAX_RESPONSE_CHARS,
  clampInteger,
  clipInline,
  clipText,
  fitsBudget,
  serializedSize,
} from '../shared/budget.ts';
import type {
  SessionInspectParams,
  SessionReadParams,
  SessionReadResult,
  SpeakerKind,
  SubagentMode,
  SubagentSummary,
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
  subagentMode?: SubagentMode;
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

export interface SubagentCatalogEntry extends SubagentSummary {
  readonly seq: number;
}

interface IndexedSession {
  readonly turns: {
    turn: number;
    startSeq: number;
    endSeq?: number;
    status: string;
    items: TranscriptItem[];
  }[];
  readonly standaloneItems: TranscriptItem[];
  readonly standaloneTurns: Map<TranscriptItem, number | undefined>;
  readonly toolsByCallId: Map<string, ParsedToolCall>;
  readonly commandsById: Map<string, ParsedCommand>;
  readonly thinkingById: Map<string, IndexedThinking>;
  readonly messagesById: Map<string, IndexedMessage>;
  readonly eventsBySeq: Map<number, DshSessionEvent>;
  readonly subagents: readonly SubagentCatalogEntry[];
  readonly userRpcIds: Map<number, string>;
  readonly maxTextChars: number;
}

interface MutableTurn {
  turn: number;
  startSeq: number;
  endSeq?: number;
  status: string;
  items: TranscriptItem[];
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

function extractStartedSubagentName(resultText: string | undefined): string | undefined {
  if (!resultText) return undefined;
  const match = resultText.match(/\bstarted subagent\s+([^\s"'`]+)/i);
  return match?.[1];
}

function normalizeSubagentMode(value: unknown): SubagentMode {
  return value === 'one-shot' || value === 'continuable' || value === 'external' || value === 'unknown'
    ? value
    : 'unknown';
}

/** Extract parent-owned `subagent/catalog` facts in event order. */
export function extractSubagentCatalog(events: readonly DshSessionEvent[]): SubagentCatalogEntry[] {
  const byChild = new Map<string, SubagentCatalogEntry>();
  for (const ev of events) {
    if (ev.type !== 'subagent/catalog') continue;
    const data = asRecord(ev.data);
    if (!data || typeof data.childId !== 'string' || data.childId.length === 0) continue;
    byChild.set(data.childId, {
      childId: data.childId,
      seq: ev.seq,
      mode: normalizeSubagentMode(data.mode),
      ...(typeof data.name === 'string' && data.name.length > 0 ? { name: data.name } : {}),
      ...(typeof data.label === 'string' && data.label.length > 0 ? { label: data.label } : {}),
      ...(typeof data.childCreatedAt === 'number' ? { createdAt: data.childCreatedAt } : {}),
    });
  }
  return [...byChild.values()].sort((a, b) => a.seq - b.seq);
}

function associateSubagentCatalog(
  tools: readonly ParsedToolCall[],
  catalog: readonly SubagentCatalogEntry[],
): void {
  const unused = new Set(catalog);
  const orderedTools = [...tools].sort((a, b) => a.seq - b.seq);
  for (const tool of orderedTools) {
    const resultName = extractStartedSubagentName(tool.resultText);
    const looksLikeSubagent = /subagent/i.test(tool.name) || resultName !== undefined;
    if (!looksLikeSubagent) continue;

    const args = asRecord(tool.parsedArguments);
    const meta = asRecord(tool.meta);
    const explicitName =
      (typeof meta?.name === 'string' && meta.name.length > 0 ? meta.name : undefined) ??
      (typeof args?.name === 'string' && args.name.length > 0 ? args.name : undefined) ??
      resultName;

    const candidates = catalog.filter(
      (entry) =>
        unused.has(entry) &&
        entry.seq > tool.seq &&
        (tool.resultSeq === undefined || entry.seq < tool.resultSeq),
    );
    if (candidates.length === 0) continue;

    let match: SubagentCatalogEntry | undefined;
    if (tool.childSessionId) {
      match = candidates.find((entry) => entry.childId === tool.childSessionId);
    }
    if (!match && explicitName) {
      match = candidates.find((entry) => entry.name === explicitName);
    }
    const label = typeof args?.description === 'string' ? args.description : undefined;
    if (!match && label) {
      const byLabel = candidates.filter((entry) => entry.label === label);
      if (byLabel.length === 1) match = byLabel[0];
    }
    if (!match && candidates.length === 1) match = candidates[0];
    if (!match) continue;

    tool.childSessionId = match.childId;
    tool.subagentMode = match.mode;
    unused.delete(match);
  }
}

function truncateText(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean; readonly totalChars: number } {
  return clipText(text, maxChars);
}

function effectiveSeq(item: TranscriptItem): number {
  if (item.kind === 'tool') return Math.max(item.seq, item.resultSeq ?? item.seq);
  if (item.kind === 'command') return Math.max(item.seq, item.doneSeq ?? item.seq);
  if (item.kind === 'activity_summary') return item.endSeq;
  return item.seq;
}

function buildIndexedSession(
  events: readonly DshSessionEvent[],
  includeSystemInjections: boolean,
  maxTextChars: number,
): IndexedSession {
  const eventsBySeq = new Map<number, DshSessionEvent>();
  const toolsByCallId = new Map<string, ParsedToolCall>();
  const commandsById = new Map<string, ParsedCommand>();
  const thinkingById = new Map<string, IndexedThinking>();
  const messagesById = new Map<string, IndexedMessage>();
  const userRpcIds = new Map<number, string>();

  // Pass 1: collect tool results, approvals, commands and subagent facts.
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
        entry.isError =
          msg?.isError === true ||
          typeof asRecord(ev.data.error)?.code === 'string' ||
          typeof asRecord(ev.data.error)?.reason === 'string';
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

  const subagents = extractSubagentCatalog(events);
  associateSubagentCatalog([...toolsByCallId.values()], subagents);

  for (const [callId, outcome] of approvalByCallId.entries()) {
    const tool = toolsByCallId.get(callId);
    if (tool) tool.approvalOutcome = outcome;
  }

  // Pass 2: build turn-grouped UI-parity items in strict chronological order.
  const turns: MutableTurn[] = [];
  const standaloneItems: TranscriptItem[] = [];
  const standaloneTurns = new Map<TranscriptItem, number | undefined>();
  let currentTurn: MutableTurn | undefined;
  let lastTurnNumber: number | undefined;

  const pushItem = (item: TranscriptItem) => {
    if (currentTurn) {
      currentTurn.items.push(item);
    } else {
      standaloneItems.push(item);
      standaloneTurns.set(item, lastTurnNumber);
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
          lastTurnNumber = currentTurn.turn;
          currentTurn = undefined;
        }
        break;
      }

      case 'user/message': {
        const speaker = classifyUserSpeaker(ev.data);
        const source = asRecord(ev.data.source);
        if (typeof source?.rpcId === 'string' && source.rpcId.length > 0) {
          userRpcIds.set(ev.seq, source.rpcId);
        }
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
            const oneLine = block.text.replace(/\s+/g, ' ').trim();
            pushItem({
              kind: 'thinking',
              itemId,
              seq: ev.seq,
              chars: block.text.length,
              preview: oneLine.length > 140 ? `${oneLine.slice(0, 137)}...` : oneLine,
            });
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
          ...(tool.subagentMode === undefined ? {} : { subagentMode: tool.subagentMode }),
        });
        break;
      }

      case 'command/run': {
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
        // Intentionally filter out noisy internal protocol events.
        break;
    }
  }

  return {
    turns,
    standaloneItems,
    standaloneTurns,
    toolsByCallId,
    commandsById,
    thinkingById,
    messagesById,
    eventsBySeq,
    subagents,
    userRpcIds,
    maxTextChars,
  };
}

function compactToolItem(item: Extract<TranscriptItem, { kind: 'tool' }>): TranscriptItem {
  if (item.callId === undefined) return item;
  const { callId: _callId, ...rest } = item;
  return rest;
}

function isRoutineDigestTool(item: Extract<TranscriptItem, { kind: 'tool' }>): boolean {
  return (
    item.status === 'ok' &&
    item.childSessionId === undefined &&
    item.subagentMode === undefined &&
    !/subagent/i.test(item.name)
  );
}

function transformItemsForDetail(
  items: readonly TranscriptItem[],
  detail: TranscriptDetailLevel,
  indexed: IndexedSession,
): TranscriptItem[] {
  if (detail === 'final_only') return [];
  if (detail === 'text_only') {
    return items.filter((item) => item.kind === 'user' || item.kind === 'assistant' || item.kind === 'notice');
  }

  const mapped: TranscriptItem[] = [];
  for (const item of items) {
    if (item.kind === 'thinking') {
      if (detail !== 'with_thinking') {
        mapped.push(item);
        continue;
      }
      const thought = indexed.thinkingById.get(item.itemId);
      if (!thought) {
        mapped.push(item);
        continue;
      }
      const bounded = clipText(thought.text, indexed.maxTextChars);
      mapped.push({
        ...item,
        text: bounded.text,
        ...(bounded.truncated ? { truncated: true as const, totalChars: bounded.totalChars } : {}),
      });
      continue;
    }
    if (item.kind === 'tool' && detail !== 'with_thinking') {
      mapped.push(compactToolItem(item));
      continue;
    }
    mapped.push(item);
  }

  if (detail !== 'digest') return mapped;

  const out: TranscriptItem[] = [];
  let run: Extract<TranscriptItem, { kind: 'tool' | 'thinking' }>[] = [];

  const flush = () => {
    if (run.length === 0) return;
    const counts = new Map<string, number>();
    let thinkingSteps = 0;
    let firstSeq = Number.POSITIVE_INFINITY;
    let lastSeq = Number.NEGATIVE_INFINITY;
    for (const entry of run) {
      firstSeq = Math.min(firstSeq, entry.seq);
      lastSeq = Math.max(lastSeq, effectiveSeq(entry));
      if (entry.kind === 'thinking') {
        thinkingSteps += 1;
      } else {
        counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
      }
    }
    const tools = Object.fromEntries([...counts.entries()].sort(([a], [b]) => a.localeCompare(b)));
    out.push({
      kind: 'activity_summary',
      seq: firstSeq,
      endSeq: lastSeq,
      seqRange: [firstSeq, lastSeq],
      tools,
      thinkingSteps,
    });
    run = [];
  };

  for (const item of mapped) {
    if (item.kind === 'thinking' || (item.kind === 'tool' && isRoutineDigestTool(item))) {
      run.push(item);
    } else {
      flush();
      out.push(item);
    }
  }
  flush();
  return out;
}

function summarizeActivity(
  turns: readonly { readonly items: readonly TranscriptItem[] }[],
  standalone: readonly TranscriptItem[],
): {
  readonly toolCalls: number;
  readonly errors: number;
  readonly thinkingSteps: number;
  readonly subagentRelays: number;
  readonly errorTools?: readonly string[];
} {
  let toolCalls = 0;
  let errors = 0;
  let thinkingSteps = 0;
  let subagentRelays = 0;
  const errorTools = new Set<string>();
  const visit = (item: TranscriptItem) => {
    if (item.kind === 'tool') {
      toolCalls += 1;
      if (item.status === 'error') {
        errors += 1;
        errorTools.add(item.name);
      }
    } else if (item.kind === 'thinking') {
      thinkingSteps += 1;
    } else if (item.kind === 'user' && item.speaker === 'subagent_relay') {
      subagentRelays += 1;
    }
  };
  for (const turn of turns) for (const item of turn.items) visit(item);
  for (const item of standalone) visit(item);
  return {
    toolCalls,
    errors,
    thinkingSteps,
    subagentRelays,
    ...(errorTools.size > 0 ? { errorTools: [...errorTools].sort() } : {}),
  };
}

function finalAssistantOnly(
  turns: readonly TranscriptTurn[],
  standalone: readonly TranscriptItem[],
): { readonly turns: TranscriptTurn[]; readonly standalone: TranscriptItem[] } {
  let chosen: { readonly item: Extract<TranscriptItem, { kind: 'assistant' }>; readonly turnIndex: number } | undefined;
  let chosenStandalone: Extract<TranscriptItem, { kind: 'assistant' }> | undefined;
  let terminalNotice: { readonly item: Extract<TranscriptItem, { kind: 'notice' }>; readonly turnIndex: number } | undefined;
  turns.forEach((turn, turnIndex) => {
    for (const item of turn.items) {
      if (item.kind === 'assistant' && (!chosen || effectiveSeq(item) >= effectiveSeq(chosen.item))) {
        chosen = { item, turnIndex };
      } else if (
        item.kind === 'notice' &&
        item.eventType === 'turn/end' &&
        (!terminalNotice || effectiveSeq(item) >= effectiveSeq(terminalNotice.item))
      ) {
        terminalNotice = { item, turnIndex };
      }
    }
  });
  for (const item of standalone) {
    if (item.kind === 'assistant' && (!chosen || effectiveSeq(item) >= effectiveSeq(chosen.item))) {
      chosenStandalone = item;
    }
  }
  const latestAssistantSeq = chosenStandalone && (!chosen || effectiveSeq(chosenStandalone) >= effectiveSeq(chosen.item))
    ? effectiveSeq(chosenStandalone)
    : chosen
      ? effectiveSeq(chosen.item)
      : Number.NEGATIVE_INFINITY;
  const keepNotice =
    terminalNotice !== undefined && effectiveSeq(terminalNotice.item) > latestAssistantSeq
      ? terminalNotice
      : undefined;

  if (chosenStandalone && (!chosen || effectiveSeq(chosenStandalone) >= effectiveSeq(chosen.item))) {
    return {
      turns: keepNotice ? [{ ...turns[keepNotice.turnIndex]!, items: [keepNotice.item] }] : [],
      standalone: [chosenStandalone],
    };
  }
  if (!chosen) {
    if (keepNotice) {
      return {
        turns: [{ ...turns[keepNotice.turnIndex]!, items: [keepNotice.item] }],
        standalone: [],
      };
    }
    return { turns: [], standalone: [] };
  }
  if (keepNotice && keepNotice.turnIndex === chosen.turnIndex) {
    const source = turns[chosen.turnIndex]!;
    return {
      turns: [{ ...source, items: [chosen.item, keepNotice.item] }],
      standalone: [],
    };
  }
  const source = turns[chosen.turnIndex]!;
  const outTurns: TranscriptTurn[] = [{ ...source, items: [chosen.item] }];
  if (keepNotice) {
    outTurns.push({ ...turns[keepNotice.turnIndex]!, items: [keepNotice.item] });
  }
  return {
    turns: outTurns,
    standalone: [],
  };
}

function computeReturnedRange(turns: readonly TranscriptTurn[], standalone: readonly TranscriptItem[]): {
  readonly oldestSeq: number | null;
  readonly newestSeq: number | null;
} {
  let oldestSeq: number | null = null;
  let newestSeq: number | null = null;
  const track = (seq: number) => {
    if (oldestSeq === null || seq < oldestSeq) oldestSeq = seq;
    if (newestSeq === null || seq > newestSeq) newestSeq = seq;
  };
  for (const turn of turns) {
    for (const item of turn.items) track(effectiveSeq(item));
  }
  for (const item of standalone) track(effectiveSeq(item));
  return { oldestSeq, newestSeq };
}

function itemPriority(item: TranscriptItem): number {
  switch (item.kind) {
    case 'thinking':
      return 1;
    case 'tool':
      return item.status !== 'ok' ||
        item.childSessionId !== undefined ||
        item.subagentMode !== undefined ||
        /subagent/i.test(item.name)
        ? 6
        : 2;
    case 'activity_summary':
      return 3;
    case 'command':
      return item.status === 'error' || item.status === 'running' ? 5 : 2;
    case 'assistant':
      return 4;
    case 'user':
      return 5;
    case 'notice':
      return 5;
  }
}

function dropScore(item: TranscriptItem): number {
  return itemPriority(item) * 1_000_000_000 + effectiveSeq(item);
}

function collectItemRefs(turns: readonly MutableTurn[], standalone: readonly TranscriptItem[]): {
  source: 'turn' | 'standalone';
  turnIndex: number;
  itemIndex: number;
  item: TranscriptItem;
}[] {
  const refs: { source: 'turn' | 'standalone'; turnIndex: number; itemIndex: number; item: TranscriptItem }[] = [];
  turns.forEach((turn, turnIndex) => {
    turn.items.forEach((item, itemIndex) => {
      refs.push({ source: 'turn', turnIndex, itemIndex, item });
    });
  });
  standalone.forEach((item, itemIndex) => {
    refs.push({ source: 'standalone', turnIndex: -1, itemIndex, item });
  });
  return refs;
}

function removeRef(
  refs: ReturnType<typeof collectItemRefs>,
  turns: MutableTurn[],
  standalone: TranscriptItem[],
): TranscriptItem | undefined {
  let victimIndex = -1;
  let victimScore = Number.POSITIVE_INFINITY;
  refs.forEach((ref, index) => {
    const score = dropScore(ref.item);
    if (score < victimScore) {
      victimScore = score;
      victimIndex = index;
    }
  });
  if (victimIndex === -1) return undefined;
  const ref = refs[victimIndex]!;
  if (ref.source === 'turn') {
    turns[ref.turnIndex]!.items.splice(ref.itemIndex, 1);
  } else {
    standalone.splice(ref.itemIndex, 1);
  }
  return ref.item;
}

function textFieldsOf(item: TranscriptItem): string[] {
  switch (item.kind) {
    case 'user':
    case 'assistant':
      return ['text'];
    case 'thinking':
      return item.text === undefined ? ['preview'] : ['text', 'preview'];
    case 'tool':
      return item.errorPreview === undefined ? ['summary'] : ['summary', 'errorPreview'];
    case 'command':
      return ['summary', 'args'];
    case 'notice':
      return ['summary'];
    case 'activity_summary':
      return [];
  }
}

/**
 * Last-resort shrink for the single remaining item when dropping older items
 * is no longer possible.  It trims only human-readable fields, never IDs.
 */
function shrinkSingleItemToBudget(
  turns: MutableTurn[],
  standalone: TranscriptItem[],
  buildResult: () => SessionReadResult,
  budget: number,
): boolean {
  let changed = false;
  for (let guard = 0; guard < 120; guard++) {
    if (fitsBudget(buildResult(), budget)) return changed;
    const refs = collectItemRefs(turns, standalone);
    let target: { item: TranscriptItem; field: string; value: string } | undefined;
    for (const ref of refs) {
      for (const field of textFieldsOf(ref.item)) {
        const value = (ref.item as unknown as Record<string, unknown>)[field];
        if (typeof value === 'string' && value.length > (target?.value.length ?? 0)) {
          target = { item: ref.item, field, value };
        }
      }
    }
    if (!target || target.value.length <= 32) return changed;
    const step = Math.max(32, Math.min(512, Math.floor(target.value.length / 4)));
    const nextLength = Math.max(0, target.value.length - step);
    const clipped = `${target.value.slice(0, nextLength)}${nextLength > 0 ? '...' : ''}`;
    changed = true;

    let replacement: TranscriptItem;
    if (target.item.kind === 'user' || target.item.kind === 'assistant') {
      replacement = {
        ...target.item,
        text: clipped,
        truncated: true,
        totalChars: target.item.totalChars ?? target.item.text.length,
      };
    } else if (target.item.kind === 'thinking') {
      replacement =
        target.field === 'text'
          ? { ...target.item, text: clipped, truncated: true, totalChars: target.item.totalChars ?? target.value.length }
          : { ...target.item, preview: clipped };
    } else if (target.item.kind === 'tool') {
      replacement =
        target.field === 'summary'
          ? { ...target.item, summary: clipped }
          : { ...target.item, errorPreview: clipped };
    } else if (target.item.kind === 'command') {
      replacement =
        target.field === 'summary'
          ? { ...target.item, summary: clipped }
          : { ...target.item, args: clipped };
    } else if (target.item.kind === 'notice') {
      replacement = { ...target.item, summary: clipped };
    } else {
      replacement = target.item;
    }

    const targetIndex = standalone.indexOf(target.item);
    if (targetIndex >= 0) {
      standalone[targetIndex] = replacement;
    } else {
      for (const turn of turns) {
        const index = turn.items.indexOf(target.item);
        if (index >= 0) {
          turn.items[index] = replacement;
          break;
        }
      }
    }
  }
  return changed;
}

function applyReadBudget(
  initial: SessionReadResult,
  maxItems: number,
  maxResponseChars: number,
): SessionReadResult {
  let turns: MutableTurn[] = initial.turns.map((turn) => ({ ...turn, items: [...turn.items] }));
  let standalone: TranscriptItem[] = [...(initial.standaloneItems ?? [])];
  let omittedItems = 0;
  const omittedSeqs: number[] = [];
  let shrunk = false;
  const baseHasMoreBefore = initial.hasMoreBefore;
  const baseHasMoreAfter = initial.hasMoreAfter ?? false;
  const totalBefore = collectItemRefs(turns, standalone).length;

  const makeResult = (): SessionReadResult => {
    const totalNow = collectItemRefs(turns, standalone).length;
    const omitted = omittedItems;
    const cleanedTurns = turns.filter((turn) => turn.items.length > 0);
    const returnedRange = computeReturnedRange(cleanedTurns, standalone);
    const hasOmittedOlder =
      omittedSeqs.length > 0 &&
      omittedSeqs.some((seq) => returnedRange.oldestSeq === null || seq < returnedRange.oldestSeq);
    const hasOmittedNewer =
      omittedSeqs.length > 0 &&
      returnedRange.newestSeq !== null &&
      omittedSeqs.some((seq) => seq > returnedRange.newestSeq!);
    const nextBeforeSeq = hasOmittedOlder ? returnedRange.oldestSeq : undefined;
    return {
      sessionId: initial.sessionId,
      ...(initial.subagentChildId === undefined ? {} : { subagentChildId: initial.subagentChildId }),
      cursor: initial.cursor,
      running: initial.running,
      pendingInput: initial.pendingInput,
      ...(initial.activity === undefined ? {} : { activity: initial.activity }),
      totalTurns: initial.totalTurns,
      returnedRange,
      hasMoreBefore: baseHasMoreBefore || hasOmittedOlder,
      ...(baseHasMoreAfter || hasOmittedNewer ? { hasMoreAfter: true } : {}),
      turns: cleanedTurns,
      ...(standalone.length === 0 ? {} : { standaloneItems: standalone }),
      ...(omitted > 0 || shrunk
        ? {
            truncated: true as const,
            ...(omitted > 0 ? { omittedItems: omitted } : {}),
            ...(nextBeforeSeq === null || nextBeforeSeq === undefined ? {} : { nextBeforeSeq }),
            hint:
              nextBeforeSeq !== null && nextBeforeSeq !== undefined
                ? `Response limited by the context budget (${totalNow} of ${totalBefore} items kept). Pass beforeSeq=${nextBeforeSeq} to read older items.`
                : shrunk
                  ? 'Response text was shortened to fit the context budget.'
                  : 'Response limited by the context budget; narrow the request.',
          }
        : {}),
      ...(initial.historyTruncated === true ? { historyTruncated: true as const } : {}),
    };
  };

  while (true) {
    const refs = collectItemRefs(turns, standalone);
    if (refs.length === 0) break;
    if (refs.length <= maxItems && fitsBudget(makeResult(), maxResponseChars)) break;
    if (refs.length === 1) {
      if (!fitsBudget(makeResult(), maxResponseChars)) {
        if (shrinkSingleItemToBudget(turns, standalone, makeResult, maxResponseChars)) shrunk = true;
      }
      break;
    }
    const removed = removeRef(refs, turns, standalone);
    if (removed) {
      omittedItems += 1;
      omittedSeqs.push(effectiveSeq(removed));
    }
  }

  return makeResult();
}

export function deriveSubagentRuntimeState(events: readonly DshSessionEvent[]): {
  readonly cursor: number;
  readonly running: boolean;
  readonly pendingInput: readonly string[];
} {
  let cursor = -1;
  let running = false;
  for (const ev of events) {
    cursor = Math.max(cursor, ev.seq);
    if (ev.type === 'turn/start') running = true;
    else if (ev.type === 'turn/end') running = false;
  }
  return { cursor, running, pendingInput: [] };
}

export function projectSessionRead(
  events: readonly DshSessionEvent[],
  params: SessionReadParams,
  runtimeState: {
    readonly cursor: number;
    readonly running: boolean;
    readonly pendingInput: readonly string[];
    readonly historyTruncated?: true;
    readonly omitUserRpcIds?: readonly string[];
  },
): SessionReadResult {
  const detail: TranscriptDetailLevel = params.detail ?? 'compact';
  const includeSystemInjections = params.includeSystemInjections ?? false;
  const maxTextChars = clampInteger(params.maxTextChars, 12_000, 500, 100_000);
  const limitTurns = clampInteger(params.limitTurns, 20, 1, 100);
  const maxItems = clampInteger(params.maxItems, DEFAULT_MAX_ITEMS, 1, 500);
  const maxResponseChars = clampInteger(params.maxResponseChars, DEFAULT_RESPONSE_CHARS, 1_000, MAX_RESPONSE_CHARS);
  const indexed = buildIndexedSession(events, includeSystemInjections, maxTextChars);
  const totalTurns = indexed.turns.length;

  let filteredTurns = indexed.turns.filter((turn) => {
    if (params.fromTurn !== undefined && turn.turn < params.fromTurn) return false;
    if (params.toTurn !== undefined && turn.turn > params.toTurn) return false;
    return true;
  });
  let filteredStandalone = [...indexed.standaloneItems];

  if (runtimeState.omitUserRpcIds && runtimeState.omitUserRpcIds.length > 0) {
    const omittedRpcIds = new Set(runtimeState.omitUserRpcIds);
    const keepItem = (item: TranscriptItem): boolean =>
      !(item.kind === 'user' && omittedRpcIds.has(indexed.userRpcIds.get(item.seq) ?? ''));
    filteredTurns = filteredTurns
      .map((turn) => ({ ...turn, items: turn.items.filter(keepItem) }))
      .filter((turn) => turn.items.length > 0);
    filteredStandalone = filteredStandalone.filter(keepItem);
  }

  if (params.fromTurn !== undefined || params.toTurn !== undefined) {
    filteredStandalone = filteredStandalone.filter((item) => {
      const turn = indexed.standaloneTurns.get(item);
      if (turn === undefined) return false;
      if (params.fromTurn !== undefined && turn < params.fromTurn) return false;
      if (params.toTurn !== undefined && turn > params.toTurn) return false;
      return true;
    });
  }

  if (params.afterSeq !== undefined) {
    const afterSeq = params.afterSeq;
    filteredTurns = filteredTurns
      .map((turn) => ({ ...turn, items: turn.items.filter((item) => effectiveSeq(item) > afterSeq) }))
      .filter((turn) => turn.items.length > 0);
    filteredStandalone = filteredStandalone.filter((item) => effectiveSeq(item) > afterSeq);
  }

  if (params.beforeSeq !== undefined) {
    const beforeSeq = params.beforeSeq;
    filteredTurns = filteredTurns
      .map((turn) => ({ ...turn, items: turn.items.filter((item) => effectiveSeq(item) < beforeSeq) }))
      .filter((turn) => turn.items.length > 0);
    filteredStandalone = filteredStandalone.filter((item) => effectiveSeq(item) < beforeSeq);
  }

  let hasMoreBefore = false;
  let hasMoreAfter = false;
  if (filteredTurns.length > limitTurns) {
    if (params.fromTurn !== undefined) {
      filteredTurns = filteredTurns.slice(0, limitTurns);
      hasMoreAfter = true;
    } else {
      filteredTurns = filteredTurns.slice(-limitTurns);
      hasMoreBefore = true;
    }
  } else if (params.beforeSeq !== undefined) {
    const firstReturned = filteredTurns[0];
    const firstOverall = indexed.turns[0];
    if (firstReturned && firstOverall && firstReturned.startSeq > firstOverall.startSeq) {
      hasMoreBefore = true;
    } else if (!firstReturned && indexed.turns.some((turn) => turn.startSeq < params.beforeSeq!)) {
      hasMoreBefore = true;
    }
  }

  const activity = detail === 'final_only'
    ? summarizeActivity(filteredTurns, filteredStandalone)
    : undefined;
  let projectedTurns: TranscriptTurn[];
  let projectedStandalone: TranscriptItem[];
  if (detail === 'final_only') {
    const finalOnly = finalAssistantOnly(filteredTurns, filteredStandalone);
    projectedTurns = finalOnly.turns;
    projectedStandalone = finalOnly.standalone;
  } else {
    projectedTurns = filteredTurns
      .map((turn) => ({ ...turn, items: transformItemsForDetail(turn.items, detail, indexed) }))
      .filter((turn) => turn.items.length > 0);
    projectedStandalone = transformItemsForDetail(filteredStandalone, detail, indexed);
  }
  const returnedRange = computeReturnedRange(projectedTurns, projectedStandalone);

  const initial: SessionReadResult = {
    sessionId: params.sessionId,
    ...(params.subagentChildId === undefined ? {} : { subagentChildId: params.subagentChildId }),
    cursor: runtimeState.cursor,
    running: runtimeState.running,
    pendingInput: runtimeState.pendingInput,
    ...(activity === undefined ? {} : { activity }),
    totalTurns,
    returnedRange,
    hasMoreBefore,
    ...(hasMoreAfter ? { hasMoreAfter: true } : {}),
    turns: projectedTurns,
    ...(projectedStandalone.length > 0 ? { standaloneItems: projectedStandalone } : {}),
    ...(runtimeState.historyTruncated === true ? { historyTruncated: true as const } : {}),
  };

  return applyReadBudget(initial, maxItems, maxResponseChars);
}

function sliceTextPayload(
  text: string,
  params: SessionInspectParams,
  overrideLimitChars?: number,
): {
  readonly text: string;
  readonly totalChars: number;
  readonly totalLines: number;
  readonly truncated: boolean;
  readonly nextOffsetChars?: number;
} {
  const limitChars = clampInteger(
    overrideLimitChars ?? params.limitChars,
    8_000,
    200,
    60_000,
  );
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
    if (head > 0 && tail > 0) {
      if (head + tail < allLines.length) {
        working = [
          ...allLines.slice(0, head),
          `... [${allLines.length - head - tail} lines omitted] ...`,
          ...allLines.slice(allLines.length - tail),
        ].join('\n');
      } else {
        working = allLines.join('\n');
      }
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

const SHRINKABLE_KEYS = new Set([
  'text',
  'preview',
  'summary',
  'errorPreview',
  'errorMessage',
]);

function shrinkKnownTextFields(value: unknown, budget: number): void {
  for (let guard = 0; guard < 120; guard++) {
    if (fitsBudget(value, budget)) return;
    let best: { holder: Record<string, unknown>; key: string; length: number } | undefined;
    const visit = (node: unknown, depth: number): void => {
      if (depth > 12 || node === null || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const entry of node) visit(entry, depth + 1);
        return;
      }
      const rec = node as Record<string, unknown>;
      for (const [key, entry] of Object.entries(rec)) {
        if (typeof entry === 'string' && SHRINKABLE_KEYS.has(key)) {
          if (!best || entry.length > best.length) best = { holder: rec, key, length: entry.length };
        } else if (typeof entry === 'object' && entry !== null) {
          visit(entry, depth + 1);
        }
      }
    };
    visit(value, 0);
    if (!best || best.length <= 40) return;
    const step = Math.max(32, Math.min(512, Math.floor(best.length / 4)));
    const nextLength = Math.max(0, best.length - step);
    best.holder[best.key] = `${(best.holder[best.key] as string).slice(0, nextLength)}...`;
  }
}

function fitsOrShrink(result: Record<string, unknown>, budget: number): void {
  if (!fitsBudget(result, budget)) shrinkKnownTextFields(result, budget);
}

function boundedJson(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

function sliceParamsForBudget(
  params: SessionInspectParams,
  maxResponseChars: number,
): SessionInspectParams {
  const requested = clampInteger(params.limitChars, 8_000, 200, 60_000);
  const limitChars = Math.max(200, Math.min(requested, maxResponseChars - 512));
  return { ...params, limitChars };
}

/**
 * Surgical on-demand drill-down for collapsed cards, thinking blocks,
 * truncated messages, commands, seq ranges, or filtered searches.
 */
export function inspectSessionItems(
  events: readonly DshSessionEvent[],
  params: SessionInspectParams,
): Record<string, unknown> {
  const indexed = buildIndexedSession(events, true, Number.MAX_SAFE_INTEGER);
  const section = params.section ?? 'both';
  const maxResponseChars = clampInteger(
    params.maxResponseChars,
    DEFAULT_RESPONSE_CHARS,
    1_000,
    MAX_RESPONSE_CHARS,
  );
  const sliceParams = sliceParamsForBudget(params, maxResponseChars);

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
      ...(tool.errorMessage === undefined
        ? {}
        : {
            errorMessage: clipInline(tool.errorMessage, 500),
            ...(tool.errorMessage.length > 500 ? { errorMessageChars: tool.errorMessage.length } : {}),
          }),
      ...(tool.childSessionId === undefined ? {} : { childSessionId: tool.childSessionId }),
      ...(tool.subagentMode === undefined ? {} : { subagentMode: tool.subagentMode }),
    };

    if (section === 'args' || section === 'both') {
      out.arguments = sliceTextPayload(
        boundedJson(tool.parsedArguments ?? tool.rawArguments),
        sliceParams,
      );
    }
    if ((section === 'result' || section === 'both') && tool.resultText !== undefined) {
      out.result = sliceTextPayload(tool.resultText, sliceParams);
    }
    if ((section === 'meta' || section === 'both') && tool.meta !== undefined) {
      out.meta = sliceTextPayload(boundedJson(tool.meta), sliceParams);
    }
    return out;
  };

  // Mode 1: Batch lookup by itemIds
  if (params.itemIds && params.itemIds.length > 0) {
    const maxLookupIds = 100;
    const selectedIds = params.itemIds.slice(0, maxLookupIds);
    const items: Record<string, unknown>[] = [];
    const missing: string[] = [];
    let omitted = Math.max(0, params.itemIds.length - selectedIds.length);

    for (const rawId of selectedIds) {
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
            ...sliceTextPayload(thought.text, sliceParams),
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
            ...sliceTextPayload(msg.text, sliceParams),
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
            ...(cmd.args === undefined
              ? {}
              : {
                  args: clipInline(cmd.args, 500),
                  ...(cmd.args.length > 500 ? { argsChars: cmd.args.length } : {}),
                }),
            status: cmd.status,
            ...(cmd.text === undefined ? {} : { output: sliceTextPayload(cmd.text, sliceParams) }),
          });
        } else {
          missing.push(rawId);
        }
      } else {
        const tool = indexed.toolsByCallId.get(rawId);
        if (tool) items.push(formatTool(tool));
        else missing.push(rawId);
      }
    }

    const result: Record<string, unknown> = {
      sessionId: params.sessionId,
      items,
      ...(missing.length > 0 ? { missing } : {}),
    };
    while (items.length > 1 && !fitsBudget(result, maxResponseChars)) {
      items.pop();
      omitted += 1;
    }
    if (!fitsBudget(result, maxResponseChars)) fitsOrShrink(result, maxResponseChars);
    if (omitted > 0) {
      result.truncated = true;
      result.omittedItems = omitted;
      result.hint = 'Batch response was limited by the context budget; request fewer itemIds.';
    }
    fitsOrShrink(result, maxResponseChars);
    return result;
  }

  // Mode 2: Filter/search across all tool calls in session
  if (params.filter) {
    const f = params.filter;
    const maxItems = clampInteger(f.limit, 20, 1, 100);
    const needle = f.grep?.toLowerCase();
    const matched: Record<string, unknown>[] = [];
    let totalMatches = 0;

    for (const tool of indexed.toolsByCallId.values()) {
      if (f.toolName && tool.name.toLowerCase() !== f.toolName.toLowerCase()) continue;
      if (f.onlyErrors && !tool.isError) continue;
      if (needle) {
        const haystack = `${tool.name}\n${tool.rawArguments}\n${tool.resultText ?? ''}\n${tool.errorMessage ?? ''}`.toLowerCase();
        if (!haystack.includes(needle)) continue;
      }
      totalMatches += 1;
      if (matched.length < maxItems) matched.push(formatTool(tool));
    }

    const result: Record<string, unknown> = {
      sessionId: params.sessionId,
      matchedCount: totalMatches,
      returnedCount: matched.length,
      items: matched,
    };
    while (matched.length > 1 && !fitsBudget(result, maxResponseChars)) {
      matched.pop();
    }
    if (!fitsBudget(result, maxResponseChars)) fitsOrShrink(result, maxResponseChars);
    result.returnedCount = matched.length;
    if (totalMatches > matched.length) {
      result.hasMore = true;
      result.truncated = true;
      result.omittedItems = totalMatches - matched.length;
      result.hint = 'Search results were capped; narrow the filter or raise limit.';
    }
    fitsOrShrink(result, maxResponseChars);
    return result;
  }

  // Mode 3: Explicit sequence range inspection (bounded & excluding raw stream noise)
  if (params.seqRange) {
    const { startSeq, endSeq } = params.seqRange;
    const inRange = events.filter((ev) => ev.seq >= startSeq && ev.seq <= endSeq);
    const rawEvents: Record<string, unknown>[] = [];
    let totalEvents = 0;

    for (const ev of inRange) {
      totalEvents += 1;
      if (rawEvents.length >= 100) continue;
      if (ev.type === 'request/header' || ev.type === 'assistant/attempt') {
        rawEvents.push({
          seq: ev.seq,
          type: ev.type,
          time: ev.time,
          omitted: 'internal_protocol_frame',
        });
        continue;
      }
      let data: unknown = ev.data;
      if (ev.type === 'assistant/message') {
        const { stream: _stream, ...rest } = ev.data;
        data = rest;
      }
      rawEvents.push({
        seq: ev.seq,
        type: ev.type,
        time: ev.time,
        data: sliceTextPayload(boundedJson(data), sliceParams),
      });
    }

    const result: Record<string, unknown> = {
      sessionId: params.sessionId,
      seqRange: { startSeq, endSeq },
      events: rawEvents,
    };
    let omitted = 0;
    while (rawEvents.length > 1 && !fitsBudget(result, maxResponseChars)) {
      const removed = rawEvents.pop();
      if (removed) omitted += 1;
    }
    if (!fitsBudget(result, maxResponseChars)) fitsOrShrink(result, maxResponseChars);
    const returnedSeqs = new Set(rawEvents.map((entry) => entry.seq));
    const omittedEvents = inRange.filter((ev) => !returnedSeqs.has(ev.seq));
    if (omitted > 0 || totalEvents > 100) {
      result.truncated = true;
      const firstOmitted = omittedEvents[0];
      if (firstOmitted) result.nextStartSeq = firstOmitted.seq;
      result.omittedEvents = totalEvents - rawEvents.length;
      result.hint = 'Raw event window was limited; pass seqRange with nextStartSeq to continue.';
    }
    fitsOrShrink(result, maxResponseChars);
    return result;
  }

  return {
    sessionId: params.sessionId,
    error: 'Provide at least one of: itemIds, filter, or seqRange.',
  };
}
