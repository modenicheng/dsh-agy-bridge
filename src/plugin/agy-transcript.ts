/**
 * Safe, bounded reader for Antigravity conversation transcripts.
 *
 * Antigravity keeps the public conversation log at:
 *   <appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *
 * Only a validated alphanumeric/hyphen conversation id is ever joined into a
 * path.  User-facing artifacts are names (never absolute paths) and all text is
 * passed through the shared BridgeTokenScrubber before it can be returned.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clampInteger, serializedSize } from '../shared/budget.ts';
import { BridgeTokenScrubber } from '../shared/redact.ts';

export const AGY_TRANSCRIPT_DEFAULT_MAX_CHARS = 12_000;
export const AGY_TRANSCRIPT_MIN_CHARS = 500;
export const AGY_TRANSCRIPT_MAX_CHARS = 200_000;
export const AGY_TRANSCRIPT_DETAILS = ['final_only', 'compact', 'turns'] as const;
export type AgyTranscriptDetail = (typeof AGY_TRANSCRIPT_DETAILS)[number];
export type AgyTranscriptRole = 'user' | 'assistant' | 'tool' | 'system' | 'other';

export class AgyTranscriptError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AgyTranscriptError';
    this.code = code;
  }
}

export interface AgyTranscriptStep {
  readonly stepIndex: number;
  readonly type: string;
  readonly role: AgyTranscriptRole;
  readonly status?: string;
  readonly createdAt?: string | number;
  readonly text: string;
  readonly truncated?: true;
  readonly totalChars?: number;
}

export interface AgyTranscriptReadOptions {
  /** Defaults to ANTIGRAVITY_APP_DATA_DIR or ~/.gemini/antigravity. */
  readonly appDataDir?: string;
  readonly conversationId: string;
  readonly detail?: AgyTranscriptDetail;
  /** Exclusive lower bound over step_index. */
  readonly afterStepIndex?: number;
  /** Character AND UTF-8 byte ceiling, measured on compact JSON (default 12000). */
  readonly maxChars?: number;
  readonly scrubber?: BridgeTokenScrubber;
  readonly signal?: AbortSignal;
}

export interface AgyTranscriptResult {
  readonly conversationId: string;
  readonly detail: AgyTranscriptDetail;
  readonly transcriptAvailable: boolean;
  readonly totalSteps: number;
  readonly returnedSteps: number;
  readonly omittedSteps: number;
  readonly artifacts: readonly string[];
  readonly artifactsTruncated?: true;
  readonly finalResponse?: string;
  readonly finalStepIndex?: number;
  readonly steps?: readonly AgyTranscriptStep[];
  readonly truncated?: true;
  readonly nextAfterStepIndex?: number;
  readonly afterStepIndex?: number;
  readonly maxChars: number;
  readonly hint?: string;
}

export interface ParsedAgyStep {
  readonly stepIndex: number;
  readonly type: string;
  readonly role: AgyTranscriptRole;
  readonly status?: string;
  readonly createdAt?: string | number;
  readonly text: string;
}

interface ArtifactListing {
  readonly artifacts: readonly string[];
  readonly truncated: boolean;
}

const SAFE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const MAX_ARTIFACTS = 200;
const MAX_ARTIFACT_NAME_CHARS = 240;
const COMPACT_STEP_CHARS = 400;
const TRUNCATION_MARKER = '\n… [truncated]';
const SKIPPED_ARTIFACT_NAMES = new Set(['.system_generated', 'scratch']);
const INTERRUPTED_CODES = new Set(['ENOENT', 'ENOTDIR']);

export function isValidAgyConversationId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_CONVERSATION_ID.test(value) && value !== '.' && value !== '..';
}

export function assertAgyConversationId(value: unknown): string {
  if (!isValidAgyConversationId(value)) {
    throw new AgyTranscriptError(
      'agy/bad-conversation-id',
      'Invalid AGY conversation id. Only alphanumeric letters, digits, and hyphens are accepted.',
    );
  }
  return value;
}

export function resolveAgyAppDataDir(input?: string): string {
  const raw = typeof input === 'string' && input.trim().length > 0
    ? input.trim()
    : path.join(os.homedir(), '.gemini', 'antigravity');
  const expanded = raw === '~'
    ? os.homedir()
    : raw.startsWith('~/') || raw.startsWith('~\\')
      ? path.join(os.homedir(), raw.slice(2))
      : raw;
  return path.resolve(expanded);
}

export function defaultAgyAppDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  return resolveAgyAppDataDir(configured && configured.length > 0 ? configured : undefined);
}

function conversationDirectory(appDataDir: string, conversationId: string): string {
  const id = assertAgyConversationId(conversationId);
  const root = resolveAgyAppDataDir(appDataDir);
  const brain = path.resolve(root, 'brain');
  const candidate = path.resolve(brain, id);
  const relative = path.relative(brain, candidate);
  if (
    relative.length === 0 ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    relative.includes('/') ||
    relative.includes('\\')
  ) {
    // Defence in depth: the regex above already forbids separators.
    throw new AgyTranscriptError('agy/bad-conversation-id', 'Invalid AGY conversation id.');
  }
  return candidate;
}

export function agyTranscriptPath(appDataDir: string, conversationId: string): string {
  return path.join(
    conversationDirectory(appDataDir, conversationId),
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new AgyTranscriptError('agy/aborted', 'The AGY transcript read was cancelled.');
  }
}

function contentText(value: unknown, depth = 0): string {
  if (depth > 6) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => contentText(part, depth + 1))
      .filter((part) => part.length > 0)
      .join('\n');
  }
  if (!isRecord(value)) return '';
  for (const key of ['text', 'content', 'parts', 'message']) {
    if (key in value) {
      const text = contentText(value[key], depth + 1);
      if (text.length > 0) return text;
    }
  }
  return '';
}

function cleanUserInputText(text: string): string {
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match?.[1] !== undefined) return match[1].trim();
  return text.trim();
}

function roleForType(type: string): AgyTranscriptRole {
  const normalized = type.toUpperCase();
  if (normalized === 'USER_INPUT' || normalized === 'USER_MESSAGE') return 'user';
  if (
    normalized === 'PLANNER_RESPONSE' ||
    normalized === 'ASSISTANT_MESSAGE' ||
    normalized.includes('ASSISTANT')
  ) {
    return 'assistant';
  }
  if (normalized === 'SYSTEM_MESSAGE' || normalized === 'CONVERSATION_HISTORY') {
    return 'system';
  }
  if (normalized === 'GENERIC' || normalized.startsWith('RUN_') || normalized.includes('TOOL')) {
    return 'tool';
  }
  return 'other';
}

function parseStepIndex(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** Parse JSONL into deduplicated, step-index-sorted entries. Malformed lines are ignored. */
export function parseAgyTranscript(raw: string): ParsedAgyStep[] {
  const byIndex = new Map<number, ParsedAgyStep>();
  for (const rawLine of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (rawLine.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const stepIndex = parseStepIndex(parsed.step_index);
    if (stepIndex === undefined) continue;
    const rawType = typeof parsed.type === 'string' && parsed.type.length > 0
      ? parsed.type
      : 'UNKNOWN';
    const role = roleForType(rawType);
    let text = contentText(parsed.content);
    if (text.length === 0 && 'message' in parsed) text = contentText(parsed.message);
    if (role === 'user' && text.length > 0) text = cleanUserInputText(text);
    const status = typeof parsed.status === 'string' ? parsed.status : undefined;
    const createdAt = typeof parsed.created_at === 'string' || typeof parsed.created_at === 'number'
      ? parsed.created_at
      : undefined;
    byIndex.set(stepIndex, {
      stepIndex,
      type: rawType,
      role,
      text,
      ...(status === undefined ? {} : { status }),
      ...(createdAt === undefined ? {} : { createdAt }),
    });
  }
  return [...byIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex);
}

function clipStepSummary(step: ParsedAgyStep): AgyTranscriptStep {
  const totalChars = step.text.length;
  let text = step.text;
  let truncated = false;
  if (text.length > COMPACT_STEP_CHARS) {
    text = `${text.slice(0, COMPACT_STEP_CHARS - 3).trimEnd()}...`;
    truncated = true;
  }
  return {
    stepIndex: step.stepIndex,
    type: step.type,
    role: step.role,
    text,
    ...(step.status === undefined ? {} : { status: step.status }),
    ...(step.createdAt === undefined ? {} : { createdAt: step.createdAt }),
    ...(truncated ? { truncated: true as const, totalChars } : {}),
  };
}

function toStep(step: ParsedAgyStep, text: string, truncated = false): AgyTranscriptStep {
  return {
    stepIndex: step.stepIndex,
    type: step.type,
    role: step.role,
    text,
    ...(step.status === undefined ? {} : { status: step.status }),
    ...(step.createdAt === undefined ? {} : { createdAt: step.createdAt }),
    ...(truncated ? { truncated: true as const, totalChars: step.text.length } : {}),
  };
}

async function readTranscriptFile(
  transcriptPath: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  throwIfAborted(signal);
  try {
    const info = await stat(transcriptPath);
    if (!info.isFile()) return undefined;
    const raw = await readFile(transcriptPath, {
      encoding: 'utf8',
      ...(signal === undefined ? {} : { signal }),
    });
    throwIfAborted(signal);
    return raw;
  } catch (error) {
    if (signal?.aborted) {
      throw new AgyTranscriptError('agy/aborted', 'The AGY transcript read was cancelled.');
    }
    if (INTERRUPTED_CODES.has(errorCode(error) ?? '')) return undefined;
    throw new AgyTranscriptError(
      'agy/transcript-unreadable',
      'Unable to read the AGY conversation transcript.',
    );
  }
}

async function listArtifactsWithMeta(
  appDataDir: string,
  conversationId: string,
  signal: AbortSignal | undefined,
): Promise<ArtifactListing> {
  throwIfAborted(signal);
  const dir = conversationDirectory(appDataDir, conversationId);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    throwIfAborted(signal);
    const names = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => !SKIPPED_ARTIFACT_NAMES.has(name.toLowerCase()))
      .sort((a, b) => a.localeCompare(b));
    let truncated = names.length > MAX_ARTIFACTS;
    const kept = names.slice(0, MAX_ARTIFACTS).map((name) => {
      if (name.length <= MAX_ARTIFACT_NAME_CHARS) return name;
      truncated = true;
      return `${name.slice(0, MAX_ARTIFACT_NAME_CHARS - 3)}...`;
    });
    return { artifacts: kept, truncated };
  } catch (error) {
    if (signal?.aborted) {
      throw new AgyTranscriptError('agy/aborted', 'The AGY transcript read was cancelled.');
    }
    if (INTERRUPTED_CODES.has(errorCode(error) ?? '')) {
      return { artifacts: [], truncated: false };
    }
    throw new AgyTranscriptError(
      'agy/transcript-unreadable',
      'Unable to list AGY conversation artifacts.',
    );
  }
}

/**
 * List top-level regular user artifact filenames (never paths). System and
 * scratch entries are skipped. Symlinks are not followed.
 */
export async function listAgyArtifacts(
  appDataDir: string,
  conversationId: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<string[]> {
  const listing = await listArtifactsWithMeta(appDataDir, conversationId, options.signal);
  return [...listing.artifacts];
}

function fitsBudget(value: unknown, maxChars: number): boolean {
  const size = serializedSize(value);
  return size.chars <= maxChars && size.bytes <= maxChars;
}

function safeSlice(text: string, length: number): string {
  let end = Math.min(text.length, Math.max(0, length));
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = entry;
  }
  return out as T;
}

interface ContentSelection {
  readonly detail: AgyTranscriptDetail;
  readonly steps: readonly ParsedAgyStep[];
  readonly finalStep?: ParsedAgyStep;
}

function selectContent(steps: readonly ParsedAgyStep[], detail: AgyTranscriptDetail): ContentSelection {
  const withText = steps.filter((step) => step.text.length > 0);
  if (detail === 'final_only') {
    const finalStep = [...withText].reverse().find((step) => step.role === 'assistant');
    return { detail, steps: [], ...(finalStep === undefined ? {} : { finalStep }) };
  }
  const conversational = withText.filter(
    (step) => step.role === 'user' || step.role === 'assistant',
  );
  return { detail, steps: conversational };
}

function baseFields(options: {
  readonly conversationId: string;
  readonly detail: AgyTranscriptDetail;
  readonly transcriptAvailable: boolean;
  readonly totalSteps: number;
  readonly afterStepIndex?: number;
  readonly maxChars: number;
}): Omit<AgyTranscriptResult, 'returnedSteps' | 'omittedSteps' | 'artifacts'> {
  return {
    conversationId: options.conversationId,
    detail: options.detail,
    transcriptAvailable: options.transcriptAvailable,
    totalSteps: options.totalSteps,
    ...(options.afterStepIndex === undefined ? {} : { afterStepIndex: options.afterStepIndex }),
    maxChars: options.maxChars,
  };
}

function makeFinalResult(
  shared: Omit<AgyTranscriptResult, 'returnedSteps' | 'omittedSteps' | 'artifacts'>,
  finalStep: ParsedAgyStep | undefined,
  finalText: string | undefined,
  finalTruncated: boolean,
  artifacts: readonly string[],
  artifactsTruncated: boolean,
  hint: string | undefined,
): AgyTranscriptResult {
  return withoutUndefined({
    ...shared,
    returnedSteps: finalText === undefined ? 0 : 1,
    omittedSteps: 0,
    artifacts: [...artifacts],
    ...(artifactsTruncated ? { artifactsTruncated: true as const } : {}),
    ...(finalText === undefined ? {} : { finalResponse: finalText }),
    ...(finalStep === undefined ? {} : { finalStepIndex: finalStep.stepIndex }),
    ...(finalTruncated ? { truncated: true as const } : {}),
    ...(hint === undefined ? {} : { hint }),
  }) as AgyTranscriptResult;
}

function makeStepsResult(
  shared: Omit<AgyTranscriptResult, 'returnedSteps' | 'omittedSteps' | 'artifacts'>,
  allSteps: readonly ParsedAgyStep[],
  includedSteps: readonly AgyTranscriptStep[],
  omittedSteps: number,
  artifacts: readonly string[],
  artifactsTruncated: boolean,
  options: {
    readonly truncated: boolean;
    readonly canAdvance: boolean;
    readonly hint?: string;
  },
): AgyTranscriptResult {
  const lastStep = includedSteps[includedSteps.length - 1];
  return withoutUndefined({
    ...shared,
    returnedSteps: includedSteps.length,
    omittedSteps,
    artifacts: [...artifacts],
    steps: [...includedSteps],
    ...(artifactsTruncated ? { artifactsTruncated: true as const } : {}),
    ...(options.truncated ? { truncated: true as const } : {}),
    ...(options.canAdvance && omittedSteps > 0 && lastStep !== undefined
      ? { nextAfterStepIndex: lastStep.stepIndex }
      : {}),
    ...(options.hint === undefined ? {} : { hint: options.hint }),
  }) as AgyTranscriptResult;
}

function fitFinalText(
  shared: Omit<AgyTranscriptResult, 'returnedSteps' | 'omittedSteps' | 'artifacts'>,
  finalStep: ParsedAgyStep | undefined,
  text: string | undefined,
  artifacts: readonly string[],
  artifactsTruncated: boolean,
): AgyTranscriptResult {
  const full = makeFinalResult(
    shared,
    finalStep,
    text,
    false,
    artifacts,
    artifactsTruncated,
    undefined,
  );
  if (fitsBudget(full, shared.maxChars)) return full;
  if (text === undefined) return full;

  const builder = (prefix: string, truncated: boolean) =>
    makeFinalResult(
      shared,
      finalStep,
      `${prefix}${truncated ? TRUNCATION_MARKER : ''}`,
      truncated,
      artifacts,
      artifactsTruncated,
      truncated ? 'AGY response was truncated to the maxChars budget. Increase maxChars for more.' : undefined,
    );
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fitsBudget(builder(safeSlice(text, mid), true), shared.maxChars)) low = mid;
    else high = mid - 1;
  }
  const truncated = low < text.length;
  const candidate = builder(safeSlice(text, low), truncated);
  if (fitsBudget(candidate, shared.maxChars)) return candidate;
  // Very large fixed metadata (or an extremely small custom budget): keep the
  // metadata truthful and drop the text rather than exceed the hard ceiling.
  return makeFinalResult(
    shared,
    finalStep,
    undefined,
    true,
    [],
    artifactsTruncated,
    'Increase maxChars to read the AGY response.',
  );
}

function fitSteps(
  shared: Omit<AgyTranscriptResult, 'returnedSteps' | 'omittedSteps' | 'artifacts'>,
  allSteps: readonly ParsedAgyStep[],
  artifacts: readonly string[],
  artifactsTruncated: boolean,
): AgyTranscriptResult {
  const detail = shared.detail;
  if (allSteps.length === 0) {
    return makeStepsResult(shared, allSteps, [], 0, artifacts, artifactsTruncated, {
      truncated: false,
      canAdvance: false,
    });
  }
  const included: AgyTranscriptStep[] = [];
  for (const step of allSteps) {
    const candidate = detail === 'compact'
      ? clipStepSummary(step)
      : toStep(step, step.text);
    included.push(candidate);
    const result = makeStepsResult(
      shared,
      allSteps,
      included,
      allSteps.length - included.length,
      artifacts,
      artifactsTruncated,
      { truncated: false, canAdvance: true },
    );
    if (!fitsBudget(result, shared.maxChars)) {
      included.pop();
      break;
    }
  }

  if (included.length > 0) {
    const omittedSteps = allSteps.length - included.length;
    const result = makeStepsResult(
      shared,
      allSteps,
      included,
      omittedSteps,
      artifacts,
      artifactsTruncated,
      { truncated: omittedSteps > 0, canAdvance: true },
    );
    if (fitsBudget(result, shared.maxChars)) {
      return omittedSteps > 0
        ? makeStepsResult(shared, allSteps, included, omittedSteps, artifacts, artifactsTruncated, {
            truncated: true,
            canAdvance: true,
            hint: 'Response was truncated to maxChars. Continue with afterStepIndex and/or increase maxChars.',
          })
        : result;
    }
  }

  // No complete step fits. Try a bounded prefix of the first step so a large
  // single message still yields useful context.
  const first = allSteps[0];
  if (first !== undefined) {
    const clipped = detail === 'compact' ? clipStepSummary(first) : first;
    const originalText = detail === 'compact' ? clipped.text : first.text;
    const baseStep = detail === 'compact' ? clipped : toStep(first, '');
    const builder = (prefix: string, truncated: boolean): AgyTranscriptStep =>
      detail === 'compact'
        ? { ...baseStep, text: `${prefix}${truncated ? TRUNCATION_MARKER : ''}`, ...(truncated ? { truncated: true as const, totalChars: first.text.length } : {}) }
        : { ...baseStep, text: `${prefix}${truncated ? TRUNCATION_MARKER : ''}`, ...(truncated ? { truncated: true as const, totalChars: first.text.length } : {}) };
    let low = 0;
    let high = originalText.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const candidate = makeStepsResult(
        shared,
        allSteps,
        [builder(safeSlice(originalText, mid), true)],
        0,
        artifacts,
        artifactsTruncated,
        { truncated: true, canAdvance: false, hint: 'Increase maxChars to read the AGY transcript.' },
      );
      if (fitsBudget(candidate, shared.maxChars)) low = mid;
      else high = mid - 1;
    }
    const partial = builder(safeSlice(originalText, low), low < originalText.length);
    const result = makeStepsResult(
      shared,
      allSteps,
      [partial],
      Math.max(0, allSteps.length - 1),
      artifacts,
      artifactsTruncated,
      {
        truncated: true,
        canAdvance: false,
        hint: 'Response was truncated to maxChars. Increase maxChars to read the AGY transcript.',
      },
    );
    if (fitsBudget(result, shared.maxChars)) return result;
  }

  const empty = makeStepsResult(
    shared,
    allSteps,
    [],
    allSteps.length,
    [],
    artifactsTruncated,
    { truncated: true, canAdvance: false, hint: 'Increase maxChars to read the AGY transcript.' },
  );
  return fitsBudget(empty, shared.maxChars)
    ? empty
    : makeStepsResult(
        { ...shared, totalSteps: shared.totalSteps },
        allSteps,
        [],
        0,
        [],
        false,
        { truncated: true, canAdvance: false },
      );
}

function addArtifactsWithinBudget(
  result: AgyTranscriptResult,
  allArtifacts: readonly string[],
  artifactsInitiallyTruncated: boolean,
): AgyTranscriptResult {
  if (result.artifacts.length > 0) return result;
  const included: string[] = [];
  for (const name of allArtifacts) {
    const candidate: AgyTranscriptResult = {
      ...result,
      artifacts: [...included, name],
      ...(artifactsInitiallyTruncated || included.length + 1 < allArtifacts.length
        ? { artifactsTruncated: true as const }
        : {}),
    };
    if (!fitsBudget(candidate, result.maxChars)) break;
    included.push(name);
  }
  const moreArtifacts = included.length < allArtifacts.length;
  return {
    ...result,
    artifacts: included,
    ...(artifactsInitiallyTruncated || moreArtifacts ? { artifactsTruncated: true as const } : {}),
    ...(moreArtifacts || artifactsInitiallyTruncated ? { truncated: true as const } : {}),
  };
}

/**
 * Read a bounded projection of one AGY conversation transcript plus artifact
 * names. Missing transcript files are not errors: metadata-only results are
 * returned so a just-started conversation can still be inspected.
 */
export async function readAgyTranscript(
  options: AgyTranscriptReadOptions,
): Promise<AgyTranscriptResult> {
  const conversationId = assertAgyConversationId(options.conversationId);
  const detail = options.detail ?? 'final_only';
  if (!AGY_TRANSCRIPT_DETAILS.includes(detail)) {
    throw new AgyTranscriptError(
      'agy/bad-params',
      'detail must be one of: final_only, compact, turns.',
    );
  }
  if (
    options.afterStepIndex !== undefined &&
    (typeof options.afterStepIndex !== 'number' ||
      !Number.isFinite(options.afterStepIndex) ||
      options.afterStepIndex < -1)
  ) {
    throw new AgyTranscriptError(
      'agy/bad-params',
      'afterStepIndex must be a finite number greater than or equal to -1.',
    );
  }
  const afterStepIndex = options.afterStepIndex === undefined
    ? undefined
    : Math.trunc(options.afterStepIndex);
  const maxChars = clampInteger(
    options.maxChars,
    AGY_TRANSCRIPT_DEFAULT_MAX_CHARS,
    AGY_TRANSCRIPT_MIN_CHARS,
    AGY_TRANSCRIPT_MAX_CHARS,
  );
  const appDataDir = resolveAgyAppDataDir(options.appDataDir);
  const scrubber = options.scrubber ?? new BridgeTokenScrubber();
  const transcriptPath = agyTranscriptPath(appDataDir, conversationId);

  const [raw, artifactListing] = await Promise.all([
    readTranscriptFile(transcriptPath, options.signal),
    listArtifactsWithMeta(appDataDir, conversationId, options.signal),
  ]);
  throwIfAborted(options.signal);

  const parsed = raw === undefined ? [] : parseAgyTranscript(raw);
  const scrubbedSteps: ParsedAgyStep[] = parsed.map((step) => ({
    ...step,
    text: scrubber.scrubString(step.text),
  }));
  const artifacts = artifactListing.artifacts.map((name) => scrubber.scrubString(name));
  const after = afterStepIndex ?? -1;
  const afterFiltered = scrubbedSteps.filter((step) => step.stepIndex > after);
  const selection = selectContent(afterFiltered, detail);
  const scrubbedId = scrubber.scrubString(conversationId);
  const shared = baseFields({
    conversationId: scrubbedId,
    detail,
    transcriptAvailable: raw !== undefined,
    totalSteps: scrubbedSteps.length,
    ...(afterStepIndex === undefined ? {} : { afterStepIndex }),
    maxChars,
  });

  let result: AgyTranscriptResult;
  if (detail === 'final_only') {
    const finalText = selection.finalStep?.text;
    const content = fitFinalText(shared, selection.finalStep, finalText, [], false);
    result = addArtifactsWithinBudget(content, artifacts, artifactListing.truncated);
  } else {
    const content = fitSteps(shared, selection.steps, [], false);
    result = addArtifactsWithinBudget(content, artifacts, artifactListing.truncated);
  }

  const scrubbedResult = scrubber.scrubValue(result);
  if (fitsBudget(scrubbedResult, maxChars)) return scrubbedResult;

  // Token scrubbing can only expand text; keep the hard bound even in the
  // pathological case where a redaction appears in metadata.
  if (detail === 'final_only') {
    return addArtifactsWithinBudget(
      fitFinalText(shared, selection.finalStep, selection.finalStep?.text, [], false),
      artifacts,
      true,
    );
  }
  return fitSteps(shared, selection.steps, [], true);
}

/** Backwards-friendly alias for callers that want a single named reader. */
export const readAgyTranscriptSafe = readAgyTranscript;
