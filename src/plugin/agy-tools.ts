/**
 * Five native DSH tools for DSH -> AGY reverse collaboration.
 *
 * Definitions are hand-written plain objects using raw JSON Schema so the
 * plugin keeps zero runtime dependencies on @deepseek-ai/*. They declare the
 * output schema/render contract required by DSH 0.3.x–0.4.x (verified on
 * 0.4.0-rc.2) and reuse the same in-memory AgyReverseService that backs the
 * Pipe endpoint.
 */

import { clampInteger } from '../shared/budget.ts';
import {
  AgyReverseError,
  summarizeAgyConversation,
  type AgyConversation,
  type AgyConversationSummary,
  type AgyReverseService,
  type AgyUpdateConversationAnnotations,
} from './agy-client.ts';
import {
  AGY_TRANSCRIPT_DEFAULT_MAX_CHARS,
  AGY_TRANSCRIPT_MAX_CHARS,
  AGY_TRANSCRIPT_MIN_CHARS,
  isValidAgyConversationId,
  type AgyTranscriptDetail,
  type AgyTranscriptResult,
} from './agy-transcript.ts';

export const AGY_DEFAULT_WAIT_TIMEOUT_MS = 120_000;
export const AGY_MAX_WAIT_TIMEOUT_MS = 600_000;
export const AGY_TOOL_TIMEOUT_MS = 600_000;
export const AGY_DEFAULT_POLL_INTERVAL_MS = 1_000;
const AGY_TOOL_REQUEST_TIMEOUT_MS = 30_000;
export const AGY_TOOL_NAMES = [
  'agy_conversation_create',
  'agy_conversation_list',
  'agy_conversation_wait',
  'agy_conversation_read',
  'agy_conversation_manage',
] as const;

const TERMINAL_RUN_STATES = new Set(['RUN_STATE_IDLE', 'RUN_STATE_CANCELLING']);
const DETAIL_VALUES: readonly AgyTranscriptDetail[] = ['final_only', 'compact', 'turns'];

export interface AgyToolExec {
  readonly signal?: AbortSignal;
}

export interface AgyToolContentBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface AgyToolOutputDefinition {
  readonly schema: Record<string, unknown>;
  readonly render: (args: unknown, value: unknown) => readonly AgyToolContentBlock[];
  /** Compatibility metadata; DSH 0.3.x–0.4.x reads the sibling top-level timeoutMs. */
  readonly timeoutMs?: number;
}

export interface AgyToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: AgyToolOutputDefinition;
  /** Cooperative DSH timeout budget (actual field read by 0.3.x–0.4.x). */
  readonly timeoutMs?: number;
  /**
   * Execution-host placement in DSH 0.4+: `independent` keeps these loopback
   * tools callable even inside sessions targeting a remote SSH execution host.
   */
  readonly host?: 'bound' | 'explicit' | 'independent';
  execute(args: unknown, exec?: AgyToolExec): Promise<unknown>;
}

export interface CreateAgyToolsOptions {
  /** Polling interval for wait/create(wait=true); tests may set a small value. */
  readonly pollIntervalMs?: number;
  /** Optional best-effort audit hook; receives only bounded metadata (never prompts or tokens). */
  readonly onAudit?: (record: Record<string, unknown>) => void;
}

/** Minimal host surface needed by registerAgyTools(); compatible with DshContext. */
export interface AgyToolHost {
  readonly tools?: {
    readonly register?: (tool: AgyToolDefinition) => unknown;
  };
  effect?(
    callback: () => void | (() => void | Promise<void>),
    label?: string,
  ): unknown;
}

const PERMISSIVE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: true,
};

const CONVERSATION_ID_PROPERTY: Record<string, unknown> = {
  type: 'string',
  description: 'AGY conversation id. Defaults to ANTIGRAVITY_CONVERSATION_ID / the hook registration.',
};
const DETAIL_PROPERTY: Record<string, unknown> = {
  type: 'string',
  enum: [...DETAIL_VALUES],
  description: 'final_only (default): last assistant reply; compact: clipped user/assistant steps; turns: full user/assistant turns.',
};
const MAX_CHARS_PROPERTY: Record<string, unknown> = {
  type: 'integer',
  minimum: AGY_TRANSCRIPT_MIN_CHARS,
  maximum: AGY_TRANSCRIPT_MAX_CHARS,
  description: `Character and UTF-8 byte ceiling for the transcript JSON (default ${AGY_TRANSCRIPT_DEFAULT_MAX_CHARS}).`,
};
const AFTER_STEP_INDEX_PROPERTY: Record<string, unknown> = {
  type: 'integer',
  minimum: -1,
  description: 'Exclusive lower bound over transcript step_index (default: all steps).',
};
const TIMEOUT_PROPERTY: Record<string, unknown> = {
  type: 'integer',
  minimum: 1,
  maximum: AGY_MAX_WAIT_TIMEOUT_MS,
  description: `Wait budget in ms (default ${AGY_DEFAULT_WAIT_TIMEOUT_MS}, max ${AGY_MAX_WAIT_TIMEOUT_MS}).`,
};
const TAGS_PROPERTY: Record<string, unknown> = {
  type: 'array',
  items: { type: 'string' },
  maxItems: 100,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function badParams(message: string): AgyReverseError {
  return new AgyReverseError('agy/bad-params', message);
}

function parseArgs(args: unknown): Record<string, unknown> {
  if (args === undefined) return {};
  if (!isRecord(args)) throw badParams('Tool arguments must be an object.');
  return args;
}

function renderJson(_args: unknown, value: unknown): readonly AgyToolContentBlock[] {
  try {
    return [{ type: 'text', text: JSON.stringify(value) }];
  } catch {
    return [{ type: 'text', text: '{}' }];
  }
}

function normalizeDetail(value: unknown): AgyTranscriptDetail {
  if (value === undefined) return 'final_only';
  if (typeof value === 'string' && DETAIL_VALUES.includes(value as AgyTranscriptDetail)) {
    return value as AgyTranscriptDetail;
  }
  throw badParams('detail must be one of: final_only, compact, turns.');
}

function normalizeAfterStepIndex(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -1) {
    throw badParams('afterStepIndex must be a finite number greater than or equal to -1.');
  }
  return Math.trunc(value);
}

function resolveConversationId(
  reverse: AgyReverseService,
  value: unknown,
): string {
  let candidate: string | undefined;
  if (value !== undefined) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw badParams('conversationId must be a non-empty string when provided.');
    }
    candidate = value.trim();
  } else {
    candidate = reverse.agyConversationId;
  }
  if (candidate === undefined) {
    throw badParams(
      'conversationId is required (or register ANTIGRAVITY_CONVERSATION_ID / let the AGY hook register it).',
    );
  }
  if (!isValidAgyConversationId(candidate)) {
    throw new AgyReverseError(
      'agy/bad-conversation-id',
      'Invalid AGY conversation id. Only alphanumeric letters, digits, and hyphens are accepted.',
    );
  }
  return candidate;
}

function requireSummary(raw: unknown, context: string): AgyConversationSummary {
  const summary = summarizeAgyConversation(raw);
  if (summary.id.length === 0) {
    throw new AgyReverseError('agy/invalid-response', `${context} did not include a conversation id.`);
  }
  return summary;
}

function getRunState(conversation: AgyConversation): string | undefined {
  return summarizeAgyConversation(conversation).runState;
}

export function isAgyTerminalRunState(runState: unknown): boolean {
  return typeof runState === 'string' && TERMINAL_RUN_STATES.has(runState);
}

function abortError(): AgyReverseError {
  return new AgyReverseError('agy/aborted', 'AGY conversation wait was cancelled.');
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(1, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface WaitOutcome {
  readonly conversation: AgyConversation | undefined;
  readonly timedOut: boolean;
}

async function waitForTerminal(
  reverse: AgyReverseService,
  conversationId: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  pollIntervalMs: number,
): Promise<WaitOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  const combined = signal === undefined
    ? controller.signal
    : AbortSignal.any([signal, controller.signal]);
  let conversation: AgyConversation | undefined;
  try {
    while (true) {
      if (combined.aborted) {
        if (signal?.aborted) throw abortError();
        return { conversation, timedOut: true };
      }
      try {
        conversation = await reverse.getConversation(
          { conversationId },
          {
            signal: combined,
            // The controller timer is the authoritative wait bound. Keep the
            // per-request timeout slightly longer so the wait path can report
            // a structured timeout instead of an upstream request timeout.
            timeoutMs: Math.min(AGY_TOOL_TIMEOUT_MS, timeoutMs + 5_000),
          },
        );
      } catch (error) {
        if (signal?.aborted) throw abortError();
        if (controller.signal.aborted) return { conversation, timedOut: true };
        throw error;
      }
      if (isAgyTerminalRunState(getRunState(conversation))) {
        return { conversation, timedOut: false };
      }
      if (controller.signal.aborted) return { conversation, timedOut: true };
      await sleep(pollIntervalMs, combined);
    }
  } catch (error) {
    if (signal?.aborted) throw abortError();
    if (controller.signal.aborted) return { conversation, timedOut: true };
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

interface ReadProjectionInput {
  readonly conversationId: string;
  readonly detail: AgyTranscriptDetail;
  readonly afterStepIndex?: number;
  readonly maxChars?: number;
}

async function readProjection(
  reverse: AgyReverseService,
  input: ReadProjectionInput,
  signal: AbortSignal | undefined,
): Promise<AgyTranscriptResult> {
  return reverse.readTranscript({
    conversationId: input.conversationId,
    detail: input.detail,
    ...(input.afterStepIndex === undefined ? {} : { afterStepIndex: input.afterStepIndex }),
    ...(input.maxChars === undefined ? {} : { maxChars: input.maxChars }),
    ...(signal === undefined ? {} : { signal }),
  });
}

function withTranscript(
  summary: AgyConversationSummary,
  transcript: AgyTranscriptResult,
): Record<string, unknown> {
  return {
    conversation: summary,
    runState: summary.runState,
    ...transcript,
  };
}

function createOutput(extra: { readonly timeoutMs?: number } = {}): AgyToolOutputDefinition {
  return {
    schema: PERMISSIVE_OUTPUT_SCHEMA,
    render: renderJson,
    ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
  };
}

function buildTools(
  reverse: AgyReverseService,
  options: CreateAgyToolsOptions,
): AgyToolDefinition[] {
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? AGY_DEFAULT_POLL_INTERVAL_MS);

  const createTool: AgyToolDefinition = {
    name: 'agy_conversation_create',
    description:
      'Create a local Antigravity conversation, optionally with an initial prompt, and (wait=true) wait for it to become idle before returning the final reply and artifact names. Never deletes conversations; archive separately via agy_conversation_manage.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', description: 'Optional initial user prompt text.' },
        title: { type: 'string', description: 'Optional user-visible title.' },
        model: {
          type: 'string',
          description: 'Model tier alias (flash_lite, flash, pro) or model id (default "flash").',
        },
        tags: TAGS_PROPERTY,
        projectId: { type: 'string', description: 'Project id; defaults to the registered/env ANTIGRAVITY_PROJECT_ID.' },
        wait: { type: 'boolean', description: 'Wait until the new conversation run state is IDLE/CANCELLING (default false).' },
        timeoutMs: TIMEOUT_PROPERTY,
        detail: DETAIL_PROPERTY,
        maxChars: MAX_CHARS_PROPERTY,
      },
    },
    output: createOutput({ timeoutMs: AGY_TOOL_TIMEOUT_MS }),
    timeoutMs: AGY_TOOL_TIMEOUT_MS,
    host: 'independent',
    async execute(args, exec) {
      const params = parseArgs(args);
      const prompt = params.prompt;
      if (prompt !== undefined && typeof prompt !== 'string') {
        throw badParams('prompt must be a string.');
      }
      if (params.title !== undefined && typeof params.title !== 'string') {
        throw badParams('title must be a string.');
      }
      if (params.model !== undefined && (typeof params.model !== 'string' || params.model.trim().length === 0)) {
        throw badParams('model must be a non-empty string.');
      }
      if (params.projectId !== undefined && typeof params.projectId !== 'string') {
        throw badParams('projectId must be a string.');
      }
      if (params.tags !== undefined && !Array.isArray(params.tags)) {
        throw badParams('tags must be an array of strings.');
      }
      const wait = params.wait === true;
      const timeoutMs = clampInteger(
        params.timeoutMs,
        AGY_DEFAULT_WAIT_TIMEOUT_MS,
        1,
        AGY_MAX_WAIT_TIMEOUT_MS,
      );
      const detail = normalizeDetail(params.detail);
      const maxChars = params.maxChars === undefined
        ? undefined
        : clampInteger(params.maxChars, AGY_TRANSCRIPT_DEFAULT_MAX_CHARS, AGY_TRANSCRIPT_MIN_CHARS, AGY_TRANSCRIPT_MAX_CHARS);
      const created = await reverse.createConversation(
        {
          ...(prompt === undefined ? {} : { prompt: [{ text: prompt }] }),
          ...(params.title === undefined ? {} : { title: params.title }),
          ...(params.model === undefined ? {} : { model: params.model }),
          ...(params.tags === undefined ? {} : { tags: params.tags as string[] }),
          ...(params.projectId === undefined ? {} : { projectId: params.projectId }),
        },
        {
          ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
          timeoutMs: AGY_TOOL_REQUEST_TIMEOUT_MS,
        },
      );
      const createdSummary = requireSummary(created.conversation, 'CreateConversation');
      if (!wait) {
        return reverse.scrub({
          conversation: createdSummary,
          conversationId: createdSummary.id,
          runState: createdSummary.runState,
          waited: false,
        });
      }
      const outcome = await waitForTerminal(
        reverse,
        createdSummary.id,
        timeoutMs,
        exec?.signal,
        pollIntervalMs,
      );
      const finalSummary = outcome.conversation === undefined
        ? createdSummary
        : requireSummary(outcome.conversation, 'GetConversation');
      const transcript = await readProjection(
        reverse,
        {
          conversationId: createdSummary.id,
          detail,
          ...(maxChars === undefined ? {} : { maxChars }),
        },
        exec?.signal,
      );
      return reverse.scrub({
        ...withTranscript(finalSummary, transcript),
        waited: true,
        timedOut: outcome.timedOut,
      });
    },
  };

  const listTool: AgyToolDefinition = {
    name: 'agy_conversation_list',
    description:
      'List compact Antigravity conversation summaries (id, title, state, tags, pin/archive flags) with optional project/tag/archived filters. Returns nextPageToken when more results exist.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        pageSize: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum conversations (default 20, max 100).' },
        pageToken: { type: 'string', description: 'nextPageToken from a prior call.' },
        projectId: { type: 'string', description: 'Filter by project id; defaults to the registered project.' },
        tags: TAGS_PROPERTY,
        includeArchived: { type: 'boolean', description: 'Include archived conversations (default false).' },
      },
    },
    output: createOutput(),
    host: 'independent',
    async execute(args, exec) {
      const params = parseArgs(args);
      if (params.pageToken !== undefined && typeof params.pageToken !== 'string') {
        throw badParams('pageToken must be a string.');
      }
      if (params.projectId !== undefined && typeof params.projectId !== 'string') {
        throw badParams('projectId must be a string.');
      }
      if (params.tags !== undefined && !Array.isArray(params.tags)) {
        throw badParams('tags must be an array of strings.');
      }
      if (params.includeArchived !== undefined && typeof params.includeArchived !== 'boolean') {
        throw badParams('includeArchived must be a boolean.');
      }
      const listed = await reverse.listConversations(
        {
          pageSize: clampInteger(params.pageSize, 20, 1, 100),
          ...(params.pageToken === undefined ? {} : { pageToken: params.pageToken }),
          ...(params.projectId === undefined ? {} : { projectId: params.projectId }),
          ...(params.tags === undefined ? {} : { tags: params.tags as string[] }),
          ...(params.includeArchived === undefined ? {} : { includeArchived: params.includeArchived }),
        },
        {
          ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
          timeoutMs: AGY_TOOL_REQUEST_TIMEOUT_MS,
        },
      );
      const conversations = listed.conversations
        .map((conversation) => summarizeAgyConversation(conversation))
        .filter((conversation) => conversation.id.length > 0);
      return reverse.scrub({
        count: conversations.length,
        conversations,
        ...(listed.nextPageToken === undefined
          ? {}
          : { nextPageToken: listed.nextPageToken, hasMore: true }),
      });
    },
  };

  const waitTool: AgyToolDefinition = {
    name: 'agy_conversation_wait',
    description:
      'Poll one AGY conversation until runState is IDLE or CANCELLING, or until timeoutMs elapses (returns timedOut=true). On completion returns the final reply and artifact names by default; cancellation through exec.signal stops polling immediately.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        conversationId: CONVERSATION_ID_PROPERTY,
        timeoutMs: TIMEOUT_PROPERTY,
        detail: DETAIL_PROPERTY,
        afterStepIndex: AFTER_STEP_INDEX_PROPERTY,
        maxChars: MAX_CHARS_PROPERTY,
      },
    },
    output: createOutput({ timeoutMs: AGY_TOOL_TIMEOUT_MS }),
    timeoutMs: AGY_TOOL_TIMEOUT_MS,
    host: 'independent',
    async execute(args, exec) {
      const params = parseArgs(args);
      const conversationId = resolveConversationId(reverse, params.conversationId);
      const timeoutMs = clampInteger(
        params.timeoutMs,
        AGY_DEFAULT_WAIT_TIMEOUT_MS,
        1,
        AGY_MAX_WAIT_TIMEOUT_MS,
      );
      const detail = normalizeDetail(params.detail);
      const afterStepIndex = normalizeAfterStepIndex(params.afterStepIndex);
      const maxChars = params.maxChars === undefined
        ? undefined
        : clampInteger(params.maxChars, AGY_TRANSCRIPT_DEFAULT_MAX_CHARS, AGY_TRANSCRIPT_MIN_CHARS, AGY_TRANSCRIPT_MAX_CHARS);
      const outcome = await waitForTerminal(
        reverse,
        conversationId,
        timeoutMs,
        exec?.signal,
        pollIntervalMs,
      );
      let summary: AgyConversationSummary;
      if (outcome.conversation !== undefined) {
        summary = requireSummary(outcome.conversation, 'GetConversation');
      } else {
        // A timeout before the first response: return a truthful timed-out
        // envelope rather than fabricating a state. A best-effort read avoids
        // making a failed wait unusable when the endpoint is merely slow.
        summary = { id: conversationId };
      }
      const transcript = await readProjection(
        reverse,
        {
          conversationId,
          detail,
          ...(afterStepIndex === undefined ? {} : { afterStepIndex }),
          ...(maxChars === undefined ? {} : { maxChars }),
        },
        exec?.signal,
      );
      return reverse.scrub({
        ...withTranscript(summary, transcript),
        timedOut: outcome.timedOut,
      });
    },
  };

  const readTool: AgyToolDefinition = {
    name: 'agy_conversation_read',
    description:
      "Read one AGY conversation's metadata plus a bounded transcript projection and artifact filenames. detail defaults to final_only; compact clips messages; turns returns user/assistant turns. afterStepIndex and maxChars paginate/bound the result.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        conversationId: CONVERSATION_ID_PROPERTY,
        detail: DETAIL_PROPERTY,
        afterStepIndex: AFTER_STEP_INDEX_PROPERTY,
        maxChars: MAX_CHARS_PROPERTY,
      },
    },
    output: createOutput(),
    host: 'independent',
    async execute(args, exec) {
      const params = parseArgs(args);
      const conversationId = resolveConversationId(reverse, params.conversationId);
      const detail = normalizeDetail(params.detail);
      const afterStepIndex = normalizeAfterStepIndex(params.afterStepIndex);
      const maxChars = params.maxChars === undefined
        ? undefined
        : clampInteger(params.maxChars, AGY_TRANSCRIPT_DEFAULT_MAX_CHARS, AGY_TRANSCRIPT_MIN_CHARS, AGY_TRANSCRIPT_MAX_CHARS);
      const [conversation, transcript] = await Promise.all([
        reverse.getConversation(
          { conversationId },
          {
            ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
            timeoutMs: AGY_TOOL_REQUEST_TIMEOUT_MS,
          },
        ),
        readProjection(
          reverse,
          {
            conversationId,
            detail,
            ...(afterStepIndex === undefined ? {} : { afterStepIndex }),
            ...(maxChars === undefined ? {} : { maxChars }),
          },
          exec?.signal,
        ),
      ]);
      const summary = requireSummary(conversation, 'GetConversation');
      return reverse.scrub(withTranscript(summary, transcript));
    },
  };

  const manageTool: AgyToolDefinition = {
    name: 'agy_conversation_manage',
    description:
      'Update only user-editable AGY conversation annotations: title, archived, pinned, starred, or tags. This never calls the destructive DeleteConversation API; archive=true hides a conversation while preserving its transcript.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        conversationId: CONVERSATION_ID_PROPERTY,
        title: { type: 'string', description: 'New custom title.' },
        archived: { type: 'boolean', description: 'Archive (true) or unarchive (false).' },
        pinned: { type: 'boolean', description: 'Pin (true) or unpin (false).' },
        starred: { type: 'boolean', description: 'Star (true) or unstar (false).' },
        tags: TAGS_PROPERTY,
      },
    },
    output: createOutput(),
    host: 'independent',
    async execute(args, exec) {
      const params = parseArgs(args);
      const conversationId = resolveConversationId(reverse, params.conversationId);
      const annotations: Record<string, unknown> = {};
      if (params.title !== undefined) {
        if (typeof params.title !== 'string') throw badParams('title must be a string.');
        annotations.title = params.title;
      }
      for (const key of ['archived', 'pinned', 'starred'] as const) {
        if (params[key] !== undefined) {
          if (typeof params[key] !== 'boolean') throw badParams(`${key} must be a boolean.`);
          annotations[key] = params[key];
        }
      }
      if (params.tags !== undefined) {
        if (!Array.isArray(params.tags) || params.tags.some((tag) => typeof tag !== 'string')) {
          throw badParams('tags must be an array of strings.');
        }
        annotations.tags = params.tags;
      }
      if (Object.keys(annotations).length === 0) {
        throw badParams('Provide at least one of: title, archived, pinned, starred, tags.');
      }
      const updated = await reverse.updateConversation(
        {
          conversationId,
          annotations: annotations as AgyUpdateConversationAnnotations,
        },
        {
          ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
          timeoutMs: AGY_TOOL_REQUEST_TIMEOUT_MS,
        },
      );
      return reverse.scrub({
        conversation: requireSummary(updated, 'UpdateConversation'),
      });
    },
  };

  const tools = [createTool, listTool, waitTool, readTool, manageTool];
  const onAudit = options.onAudit;
  if (typeof onAudit !== 'function') return tools;
  return tools.map((tool) => wrapToolWithAudit(tool, onAudit));
}

function extractSafeConversationId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const direct = value.conversationId;
  if (typeof direct === 'string' && isValidAgyConversationId(direct.trim())) {
    return direct.trim();
  }
  const nested = isRecord(value.conversation) ? value.conversation.id : undefined;
  if (typeof nested === 'string' && isValidAgyConversationId(nested.trim())) {
    return nested.trim();
  }
  return undefined;
}

function extractSafeErrorCode(error: unknown): string {
  if (error instanceof AgyReverseError) return error.code;
  if (typeof error === 'object' && error !== null) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9_.:/-]{1,80}$/.test(code)) return code;
  }
  return 'agy/error';
}

function wrapToolWithAudit(
  tool: AgyToolDefinition,
  onAudit: (record: Record<string, unknown>) => void,
): AgyToolDefinition {
  return {
    ...tool,
    async execute(args, exec) {
      const startedAt = Date.now();
      const inputConversationId = extractSafeConversationId(args);
      try {
        const result = await tool.execute(args, exec);
        const conversationId = extractSafeConversationId(result) ?? inputConversationId;
        try {
          onAudit({
            method: tool.name,
            durationMs: Date.now() - startedAt,
            ok: true,
            ...(conversationId === undefined ? {} : { conversationId }),
          });
        } catch {
          // Audit callbacks must never break tool execution.
        }
        return result;
      } catch (error) {
        try {
          onAudit({
            method: tool.name,
            durationMs: Date.now() - startedAt,
            ok: false,
            code: extractSafeErrorCode(error),
            ...(inputConversationId === undefined ? {} : { conversationId: inputConversationId }),
          });
        } catch {
          // Audit callbacks must never break tool execution.
        }
        throw error;
      }
    },
  };
}

/**
 * Create the five AGY reverse tools. The caller should register each returned
 * definition inside `ctx.effect(() => ctx.tools.register(tool), ...)`.
 */
export function createAgyTools(
  reverse: AgyReverseService,
  options: CreateAgyToolsOptions = {},
): AgyToolDefinition[] {
  return buildTools(reverse, options);
}

/**
 * Register AGY tools through the DSH effect lifecycle when tools.register is
 * available, otherwise silently skip (older/partial hosts remain unaffected).
 * The coordinator calls this from the plugin apply() once the reverse service
 * exists.
 */
export function registerAgyTools(
  host: AgyToolHost,
  reverse: AgyReverseService,
  options: CreateAgyToolsOptions = {},
): AgyToolDefinition[] {
  const tools = createAgyTools(reverse, options);
  const toolsService = host.tools;
  if (typeof toolsService?.register !== 'function') return tools;
  for (const tool of tools) {
    if (typeof host.effect === 'function') {
      host.effect(
        () => toolsService.register!(tool) as void | (() => void | Promise<void>),
        `dsh-agy-bridge: ${tool.name}`,
      );
    } else {
      toolsService.register(tool);
    }
  }
  return tools;
}
