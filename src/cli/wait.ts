#!/usr/bin/env node
/**
 * Zero-dependency background wait CLI for `dsh-agy-bridge`.
 *
 * Polls the DSH host over its existing Named Pipe (or Unix socket) with bounded
 * internal hops, so a single shell invocation can wait beyond the MCP 180s
 * transport limit without holding a foreground MCP tool call open.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { clipInline } from '../shared/budget.ts';
import { BridgePipeClient, BridgeRpcError } from '../shared/protocol.ts';

export type WaitDetail = 'final_only' | 'digest' | 'compact' | 'text_only';
export type WaitStatus = 'idle' | 'input-required' | 'timeout';
export type WaitCliExitCode = 0 | 1 | 2 | 3;

export interface WaitCliActivity {
  readonly toolCalls: number;
  readonly errors: number;
  readonly thinkingSteps: number;
  readonly subagentRelays: number;
  readonly errorTools?: readonly string[];
}

export interface PendingApprovalSummary {
  readonly eventId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly reason?: string;
}

export interface PendingQuestionSummary {
  readonly eventId?: string;
  readonly sessionId: string;
  readonly callId?: string;
  readonly source?: string;
  readonly questionCount: number;
  readonly firstQuestion?: string;
}

export interface WaitRpcClient {
  call(method: 'dsh_session_wait', params: unknown, timeoutMs: number): Promise<unknown>;
}

export interface WaitCliStream {
  write(text: string): unknown;
}

export type WaitCliWriter = WaitCliStream | ((text: string) => void);

export interface WaitCliOptions {
  readonly stdout?: WaitCliWriter;
  readonly stderr?: WaitCliWriter;
  readonly now?: () => number;
  readonly createClient?: (discoveryPath: string | undefined) => WaitRpcClient;
  readonly env?: NodeJS.ProcessEnv;
}

const DEFAULT_DETAIL: WaitDetail = 'final_only';
const DEFAULT_MAX_WAIT_MS = 1_800_000;
const DEFAULT_POLL_TIMEOUT_MS = 120_000;
const MIN_POLL_TIMEOUT_MS = 500;
const MAX_POLL_TIMEOUT_MS = 150_000;
const CLIENT_TIMEOUT_GRACE_MS = 15_000;

const VALID_DETAILS: readonly WaitDetail[] = ['final_only', 'digest', 'compact', 'text_only'];
const VALID_REASONS: readonly WaitStatus[] = ['idle', 'input-required', 'timeout'];

const SUMMARY_EVENT_ID_MAX = 96;
const SUMMARY_SESSION_ID_MAX = 96;
const SUMMARY_TOOL_MAX = 80;
const SUMMARY_REASON_MAX = 200;
const SUMMARY_SOURCE_MAX = 48;
const SUMMARY_QUESTION_MAX = 180;
const SUMMARY_ERROR_TOOL_MAX = 120;
const CLI_ERROR_MAX = 1_200;

const HELP_TEXT = [
  'Usage: dsh-agy-wait --session <id> [options]',
  '',
  'Wait for a DSH session to become idle, pause for input, or reach a total timeout.',
  '',
  'Options:',
  '  --session <id>                 Session ID to wait on (required, non-empty)',
  '  --after-seq <n>                Return only events after this sequence (integer >= -1)',
  '  --detail <level>               final_only (default), digest, compact, or text_only',
  `  --max-wait-ms <ms>             Total wait budget (default ${DEFAULT_MAX_WAIT_MS}; 0 = unlimited)`,
  `  --poll-timeout-ms <ms>         Per-hop wait timeout (default ${DEFAULT_POLL_TIMEOUT_MS}; ${MIN_POLL_TIMEOUT_MS}..${MAX_POLL_TIMEOUT_MS})`,
  '  --discovery <path>             Bridge discovery file (defaults to DSH_AGY_BRIDGE_DISCOVERY)',
  '  --label <name>                 Optional worker label for parallel multi-session runs',
  '  --json                         Print one compact JSON result object',
  '  --help                         Show this help',
  '',
  'Exit codes: 0 idle, 1 usage/connection/protocol error, 2 input-required, 3 timeout',
].join('\n');

class CliUsageError extends Error {}

interface ParsedArgs {
  readonly sessionId: string;
  readonly afterSeq?: number;
  readonly detail: WaitDetail;
  readonly maxWaitMs: number;
  readonly pollTimeoutMs: number;
  readonly discoveryPath?: string;
  readonly label?: string;
  readonly json: boolean;
}

interface ParsedWaitResponse {
  readonly reason: WaitStatus;
  readonly cursor: number;
  readonly report: string | undefined;
  readonly notice: string | undefined;
  readonly activity: unknown;
  readonly pendingApprovals: unknown;
  readonly pendingQuestions: unknown;
}

type ActivityCountKey = 'toolCalls' | 'errors' | 'thinkingSteps' | 'subagentRelays';
const ACTIVITY_COUNT_KEYS: readonly ActivityCountKey[] = [
  'toolCalls',
  'errors',
  'thinkingSteps',
  'subagentRelays',
];

interface ActivityAccumulator {
  readonly counts: Record<ActivityCountKey, number>;
  readonly errorTools: Set<string>;
}

interface WaitResultData {
  readonly status: WaitStatus;
  readonly cursor: number;
  readonly report?: string;
  readonly notice?: string;
  readonly activity?: WaitCliActivity;
  readonly pendingApprovals?: readonly PendingApprovalSummary[];
  readonly pendingQuestions?: readonly PendingQuestionSummary[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function writeOutput(target: WaitCliWriter, text: string): void {
  if (typeof target === 'function') {
    target(text);
    return;
  }
  target.write(text);
}

function parseStrictInteger(raw: string): number | undefined {
  if (!/^[+-]?\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let sessionId: string | undefined;
  let afterSeq: number | undefined;
  let detail: WaitDetail | undefined;
  let maxWaitMs: number | undefined;
  let pollTimeoutMs: number | undefined;
  let discoveryPath: string | undefined;
  let label: string | undefined;
  let json = false;

  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;

    if (token === '--json') {
      json = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new CliUsageError(
        token.startsWith('-') ? `unknown option '${token}'` : `unexpected argument '${token}'`,
      );
    }

    const equalsIndex = token.indexOf('=');
    const name = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    let value: string;
    if (equalsIndex !== -1) {
      value = token.slice(equalsIndex + 1);
    } else {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new CliUsageError(`missing value for ${name}`);
      }
      value = next;
      index += 1;
    }

    switch (name) {
      case '--session': {
        if (value.trim().length === 0) {
          throw new CliUsageError('--session must be non-empty');
        }
        sessionId = value;
        break;
      }
      case '--after-seq': {
        const parsed = parseStrictInteger(value);
        if (parsed === undefined) {
          throw new CliUsageError('--after-seq must be an integer >= -1');
        }
        if (parsed < -1) {
          throw new CliUsageError('--after-seq must be an integer >= -1');
        }
        afterSeq = parsed;
        break;
      }
      case '--detail': {
        if (!VALID_DETAILS.includes(value as WaitDetail)) {
          throw new CliUsageError(`--detail must be one of: ${VALID_DETAILS.join(', ')}`);
        }
        detail = value as WaitDetail;
        break;
      }
      case '--max-wait-ms': {
        const parsed = parseStrictInteger(value);
        if (parsed === undefined || parsed < 0) {
          throw new CliUsageError('--max-wait-ms must be 0 or a positive integer');
        }
        maxWaitMs = parsed;
        break;
      }
      case '--poll-timeout-ms': {
        const parsed = parseStrictInteger(value);
        if (
          parsed === undefined ||
          parsed < MIN_POLL_TIMEOUT_MS ||
          parsed > MAX_POLL_TIMEOUT_MS
        ) {
          throw new CliUsageError(
            `--poll-timeout-ms must be an integer between ${MIN_POLL_TIMEOUT_MS} and ${MAX_POLL_TIMEOUT_MS}`,
          );
        }
        pollTimeoutMs = parsed;
        break;
      }
      case '--discovery': {
        if (value.trim().length === 0) {
          throw new CliUsageError('--discovery must be non-empty');
        }
        discoveryPath = value;
        break;
      }
      case '--label': {
        if (value.trim().length === 0) {
          throw new CliUsageError('--label must be non-empty');
        }
        label = clipInline(value, 80);
        break;
      }
      default:
        throw new CliUsageError(`unknown option '${name}'`);
    }
  }

  if (sessionId === undefined) {
    throw new CliUsageError('missing required option --session <id>');
  }

  return {
    sessionId,
    ...(afterSeq === undefined ? {} : { afterSeq }),
    detail: detail ?? DEFAULT_DETAIL,
    maxWaitMs: maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
    pollTimeoutMs: pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS,
    ...(discoveryPath === undefined ? {} : { discoveryPath }),
    ...(label === undefined ? {} : { label }),
    json,
  };
}

function protocolError(message: string): Error {
  return new Error(`protocol error: ${message}`);
}

function readReportAndNoticeFromDelta(delta: Record<string, unknown>): {
  readonly report: string | undefined;
  readonly notice: string | undefined;
} {
  let bestText: string | undefined;
  let bestTextSeq = Number.NEGATIVE_INFINITY;
  let bestNotice: string | undefined;
  let bestNoticeSeq = Number.NEGATIVE_INFINITY;

  const visit = (rawItem: unknown): void => {
    const item = asRecord(rawItem);
    if (!item) return;
    const seq =
      typeof item.seq === 'number' && Number.isFinite(item.seq)
        ? item.seq
        : Number.NEGATIVE_INFINITY;
    if (
      item.kind === 'assistant' &&
      typeof item.text === 'string' &&
      item.text.trim().length > 0
    ) {
      if (bestText === undefined || seq >= bestTextSeq) {
        bestText = item.text;
        bestTextSeq = seq;
      }
    } else if (
      item.kind === 'notice' &&
      item.eventType === 'turn/end' &&
      typeof item.summary === 'string' &&
      item.summary.trim().length > 0
    ) {
      if (bestNotice === undefined || seq >= bestNoticeSeq) {
        bestNotice = item.summary.trim();
        bestNoticeSeq = seq;
      }
    }
  };

  if (Array.isArray(delta.turns)) {
    for (const rawTurn of delta.turns) {
      const turn = asRecord(rawTurn);
      if (turn === undefined || !Array.isArray(turn.items)) continue;
      for (const item of turn.items) visit(item);
    }
  }
  if (Array.isArray(delta.standaloneItems)) {
    for (const item of delta.standaloneItems) visit(item);
  }
  return {
    report: bestText,
    notice: bestNotice !== undefined && bestNoticeSeq > bestTextSeq ? bestNotice : undefined,
  };
}

function parseWaitResponse(raw: unknown): ParsedWaitResponse {
  const response = asRecord(raw);
  if (response === undefined) {
    throw protocolError('dsh_session_wait returned a non-object response');
  }

  const rawReason = response.reason;
  if (typeof rawReason !== 'string' || !VALID_REASONS.includes(rawReason as WaitStatus)) {
    throw protocolError('dsh_session_wait returned an invalid reason');
  }

  const state = asRecord(response.state);
  const delta = asRecord(response.delta);
  const rawCursor = state?.cursor !== undefined ? state.cursor : delta?.cursor;
  if (
    typeof rawCursor !== 'number' ||
    !Number.isSafeInteger(rawCursor) ||
    rawCursor < -1
  ) {
    throw protocolError('dsh_session_wait response is missing a valid cursor');
  }

  const fromDelta = delta !== undefined
    ? readReportAndNoticeFromDelta(delta)
    : { report: undefined, notice: undefined };
  let report: string | undefined;
  if (typeof response.report === 'string' && response.report.trim().length > 0) {
    report = response.report;
  } else if (
    typeof delta?.report === 'string' &&
    delta.report.trim().length > 0
  ) {
    report = delta.report;
  } else {
    report = fromDelta.report;
  }

  const activity =
    delta !== undefined && delta.activity !== undefined
      ? delta.activity
      : response.activity;

  return {
    reason: rawReason as WaitStatus,
    cursor: rawCursor,
    report,
    notice: fromDelta.notice,
    activity,
    pendingApprovals: response.pendingApprovals,
    pendingQuestions: response.pendingQuestions,
  };
}

function accumulateActivity(
  accumulator: ActivityAccumulator | undefined,
  rawActivity: unknown,
): ActivityAccumulator {
  const activity = asRecord(rawActivity);
  if (activity === undefined) {
    throw protocolError('delta.activity must be an object');
  }

  const target: ActivityAccumulator =
    accumulator ?? {
      counts: { toolCalls: 0, errors: 0, thinkingSteps: 0, subagentRelays: 0 },
      errorTools: new Set<string>(),
    };

  for (const key of ACTIVITY_COUNT_KEYS) {
    const value = activity[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw protocolError(`delta.activity.${key} must be a non-negative number`);
    }
    target.counts[key] += value;
  }

  if (activity.errorTools !== undefined) {
    if (!Array.isArray(activity.errorTools)) {
      throw protocolError('delta.activity.errorTools must be an array');
    }
    for (const rawName of activity.errorTools) {
      if (typeof rawName !== 'string') {
        throw protocolError('delta.activity.errorTools must contain strings');
      }
      const name = clipInline(rawName, SUMMARY_ERROR_TOOL_MAX);
      if (name.length > 0) target.errorTools.add(name);
    }
  }

  return target;
}

function activitySnapshot(
  accumulator: ActivityAccumulator | undefined,
): WaitCliActivity | undefined {
  if (accumulator === undefined) return undefined;
  return {
    toolCalls: accumulator.counts.toolCalls,
    errors: accumulator.counts.errors,
    thinkingSteps: accumulator.counts.thinkingSteps,
    subagentRelays: accumulator.counts.subagentRelays,
    ...(accumulator.errorTools.size === 0
      ? {}
      : { errorTools: [...accumulator.errorTools] }),
  };
}

function resultDetails(
  report: string | undefined,
  notice: string | undefined,
  activity: ActivityAccumulator | undefined,
): { readonly report?: string; readonly notice?: string; readonly activity?: WaitCliActivity } {
  const snapshot = activitySnapshot(activity);
  return {
    ...(report === undefined ? {} : { report }),
    ...(notice === undefined ? {} : { notice }),
    ...(snapshot === undefined ? {} : { activity: snapshot }),
  };
}

function clipOptional(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clipped = clipInline(value, maxChars);
  return clipped.length === 0 ? undefined : clipped;
}

function summarizeApprovals(raw: unknown): PendingApprovalSummary[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw protocolError('pendingApprovals must be an array');
  }

  const summaries: PendingApprovalSummary[] = [];
  for (const rawItem of raw) {
    const item = asRecord(rawItem);
    if (item === undefined) continue;
    const reason = clipOptional(item.reason, SUMMARY_REASON_MAX);
    summaries.push({
      eventId: clipOptional(item.eventId, SUMMARY_EVENT_ID_MAX) ?? '',
      sessionId: clipOptional(item.sessionId, SUMMARY_SESSION_ID_MAX) ?? '',
      toolName: clipOptional(item.toolName, SUMMARY_TOOL_MAX) ?? '',
      ...(reason === undefined ? {} : { reason }),
    });
  }
  return summaries;
}

function summarizeFirstQuestion(raw: unknown): string | undefined {
  if (typeof raw === 'string') return clipOptional(raw, SUMMARY_QUESTION_MAX);
  const question = asRecord(raw);
  if (question === undefined) return undefined;
  for (const key of ['question', 'prompt', 'text', 'header', 'title', 'label']) {
    const candidate = clipOptional(question[key], SUMMARY_QUESTION_MAX);
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

function summarizeQuestions(raw: unknown): PendingQuestionSummary[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw protocolError('pendingQuestions must be an array');
  }

  const summaries: PendingQuestionSummary[] = [];
  for (const rawItem of raw) {
    const item = asRecord(rawItem);
    if (item === undefined) continue;
    const eventId = clipOptional(item.eventId, SUMMARY_EVENT_ID_MAX);
    const callId = clipOptional(item.callId, SUMMARY_EVENT_ID_MAX);
    const source = clipOptional(item.source, SUMMARY_SOURCE_MAX);
    const questions = Array.isArray(item.questions) ? item.questions : [];
    const firstQuestion =
      questions.length > 0 ? summarizeFirstQuestion(questions[0]) : undefined;
    summaries.push({
      ...(eventId === undefined ? {} : { eventId }),
      sessionId: clipOptional(item.sessionId, SUMMARY_SESSION_ID_MAX) ?? '',
      ...(callId === undefined ? {} : { callId }),
      ...(source === undefined ? {} : { source }),
      questionCount: questions.length,
      ...(firstQuestion === undefined ? {} : { firstQuestion }),
    });
  }
  return summaries;
}

async function waitForSession(
  args: ParsedArgs,
  client: WaitRpcClient,
  now: () => number,
): Promise<WaitResultData> {
  const startedAt = now();
  const deadline = args.maxWaitMs === 0 ? undefined : startedAt + args.maxWaitMs;

  let afterSeq = args.afterSeq;
  let cursor = args.afterSeq ?? -1;
  let report: string | undefined;
  let notice: string | undefined;
  let activity: ActivityAccumulator | undefined;

  while (true) {
    let hopTimeoutMs: number;
    if (deadline === undefined) {
      hopTimeoutMs = args.pollTimeoutMs;
    } else {
      const remainingMs = deadline - now();
      if (remainingMs <= 0) {
        return { status: 'timeout', cursor, ...resultDetails(report, notice, activity) };
      }
      if (remainingMs < MIN_POLL_TIMEOUT_MS) {
        return { status: 'timeout', cursor, ...resultDetails(report, notice, activity) };
      }
      const boundedRemainingMs = Math.max(1, Math.min(MAX_POLL_TIMEOUT_MS, Math.floor(remainingMs)));
      hopTimeoutMs = Math.min(args.pollTimeoutMs, boundedRemainingMs);
    }

    const params = {
      sessionId: args.sessionId,
      ...(afterSeq === undefined ? {} : { afterSeq }),
      detail: args.detail,
      timeoutMs: hopTimeoutMs,
    };

    const rawResponse = await client.call(
      'dsh_session_wait',
      params,
      hopTimeoutMs + CLIENT_TIMEOUT_GRACE_MS,
    );
    const response = parseWaitResponse(rawResponse);

    cursor = response.cursor;
    afterSeq = response.cursor;
    if (response.report !== undefined) {
      report = response.report;
      notice = undefined;
    }
    if (response.notice !== undefined) {
      notice = response.notice;
    }
    if (response.activity !== undefined) {
      activity = accumulateActivity(activity, response.activity);
    }

    if (response.reason === 'idle') {
      return { status: 'idle', cursor, ...resultDetails(report, notice, activity) };
    }
    if (response.reason === 'input-required') {
      const pendingApprovals = summarizeApprovals(response.pendingApprovals);
      const pendingQuestions = summarizeQuestions(response.pendingQuestions);
      return {
        status: 'input-required',
        cursor,
        ...resultDetails(report, notice, activity),
        pendingApprovals,
        pendingQuestions,
      };
    }

    // A timeout hop only ends the CLI when the total budget has been reached.
    if (deadline !== undefined && now() >= deadline) {
      return { status: 'timeout', cursor, ...resultDetails(report, notice, activity) };
    }
  }
}

function exitCodeForStatus(status: WaitStatus): WaitCliExitCode {
  if (status === 'idle') return 0;
  if (status === 'input-required') return 2;
  return 3;
}

function ensureTrailingNewline(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`;
}

function formatApprovalLine(summary: PendingApprovalSummary): string {
  const fields = [
    `eventId=${summary.eventId}`,
    `sessionId=${summary.sessionId}`,
    `toolName=${summary.toolName}`,
  ];
  if (summary.reason !== undefined) {
    fields.push(`reason=${JSON.stringify(summary.reason)}`);
  }
  return `- ${fields.join(' ')}`;
}

function formatQuestionLine(summary: PendingQuestionSummary): string {
  const fields: string[] = [];
  if (summary.eventId !== undefined) fields.push(`eventId=${summary.eventId}`);
  fields.push(`sessionId=${summary.sessionId}`);
  if (summary.callId !== undefined) fields.push(`callId=${summary.callId}`);
  if (summary.source !== undefined) fields.push(`source=${summary.source}`);
  fields.push(`questions=${summary.questionCount}`);
  if (summary.firstQuestion !== undefined) {
    fields.push(`first=${JSON.stringify(summary.firstQuestion)}`);
  }
  return `- ${fields.join(' ')}`;
}

function emitResult(
  result: WaitResultData,
  args: ParsedArgs,
  stdout: WaitCliWriter,
): WaitCliExitCode {
  const exitCode = exitCodeForStatus(result.status);

  if (args.json) {
    const payload: Record<string, unknown> = {
      status: result.status,
      sessionId: args.sessionId,
      ...(args.label === undefined ? {} : { label: args.label }),
      cursor: result.cursor,
    };
    if (result.report !== undefined) payload.report = result.report;
    if (result.notice !== undefined) payload.notice = result.notice;
    if (result.activity !== undefined) payload.activity = result.activity;
    if (result.status === 'input-required') {
      payload.pendingApprovals = result.pendingApprovals ?? [];
      payload.pendingQuestions = result.pendingQuestions ?? [];
    }
    writeOutput(stdout, `${JSON.stringify(payload)}\n`);
    return exitCode;
  }

  const labelPrefix = args.label === undefined ? '' : `[${args.label}] `;

  if (result.status === 'idle') {
    const header = args.label === undefined ? '' : `[${args.label}]\n`;
    // Idle stdout is ONLY the final assistant report (or terminal turn error/cancel notice if present).
    if (result.report !== undefined && result.notice !== undefined) {
      writeOutput(stdout, `${header}${ensureTrailingNewline(result.report)}[${result.notice}]\n`);
    } else if (result.report !== undefined) {
      writeOutput(stdout, `${header}${ensureTrailingNewline(result.report)}`);
    } else if (result.notice !== undefined) {
      writeOutput(stdout, `${header}${ensureTrailingNewline(`[${result.notice}]`)}`);
    } else {
      writeOutput(stdout, header || '\n');
    }
    return exitCode;
  }

  if (result.status === 'input-required') {
    const lines = [`${labelPrefix}input-required at cursor ${result.cursor}`];
    const approvals = result.pendingApprovals ?? [];
    const questions = result.pendingQuestions ?? [];
    if (approvals.length > 0) {
      lines.push(`pending approvals (${approvals.length}):`);
      for (const approval of approvals) lines.push(formatApprovalLine(approval));
    }
    if (questions.length > 0) {
      lines.push(`pending questions (${questions.length}):`);
      for (const question of questions) lines.push(formatQuestionLine(question));
    }
    writeOutput(stdout, `${lines.join('\n')}\n`);
    return exitCode;
  }

  const lines = [`${labelPrefix}timeout at cursor ${result.cursor}`];
  if (result.activity !== undefined) {
    lines.push(`activity: ${JSON.stringify(result.activity)}`);
  }
  const header = `${lines.join('\n')}\n`;
  if (result.report !== undefined) {
    writeOutput(stdout, `${header}${ensureTrailingNewline(result.report)}`);
  } else {
    writeOutput(stdout, header);
  }
  return exitCode;
}

function writeError(stderr: WaitCliWriter, error: unknown): void {
  let message: string;
  if (error instanceof BridgeRpcError) {
    message = `${error.code}: ${error.message}`;
  } else if (error instanceof Error) {
    message = error.message.length > 0 ? error.message : error.name;
  } else {
    message = String(error);
  }
  const concise = clipInline(message, CLI_ERROR_MAX) || 'unknown error';
  writeOutput(stderr, `dsh-agy-wait: ${concise}\n`);
}

function defaultCreateClient(discoveryPath: string | undefined): WaitRpcClient {
  const client = new BridgePipeClient(
    discoveryPath === undefined ? {} : { discoveryPath },
  );
  return {
    call(method, params, timeoutMs) {
      return client.call(method, params, timeoutMs);
    },
  };
}

/**
 * Run the wait CLI without touching `process.exitCode` (useful in tests).
 * Returns 0 for idle, 2 for input-required, 3 for total timeout, and 1 for
 * usage, connection, or protocol errors. Errors go only to stderr.
 */
export async function runWaitCli(
  argv: readonly string[],
  options: WaitCliOptions = {},
): Promise<WaitCliExitCode> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  if (argv.includes('--help') || argv.includes('-h')) {
    writeOutput(stdout, `${HELP_TEXT}\n`);
    return 0;
  }

  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    writeError(stderr, error);
    return 1;
  }

  try {
    const env = options.env ?? process.env;
    const envDiscovery = env.DSH_AGY_BRIDGE_DISCOVERY?.trim();
    const discoveryPath =
      args.discoveryPath ??
      (envDiscovery !== undefined && envDiscovery.length > 0 ? envDiscovery : undefined);
    const now = options.now ?? Date.now;
    const createClient = options.createClient ?? defaultCreateClient;
    const client = createClient(discoveryPath);
    const result = await waitForSession(args, client, now);
    return emitResult(result, args, stdout);
  } catch (error) {
    writeError(stderr, error);
    return 1;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  void runWaitCli(process.argv.slice(2)).then(
    (exitCode) => {
      process.exitCode = exitCode;
    },
    (error: unknown) => {
      writeError(process.stderr, error);
      process.exitCode = 1;
    },
  );
}
