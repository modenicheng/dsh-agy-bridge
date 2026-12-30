/**
 * In-memory reverse connection registry + zero-dependency Connect HTTP client
 * for Antigravity's public `product.v1.ConversationService`.
 *
 * Security boundaries:
 * - Only canonical loopback `host:port` addresses are accepted (no DNS).
 * - The CSRF token is held in memory only. It is registered with the shared
 *   BridgeTokenScrubber immediately, unregistered on replacement/dispose, and
 *   never returned by status()/bridge_ping or written to disk.
 * - Fetch redirects are rejected so a local endpoint cannot forward the CSRF
 *   header to a remote host.
 * - Only Create/List/Get/Update are exposed. DeleteConversation is deliberately
 *   absent; archival is available via UpdateConversation annotations.
 */

import { clampInteger } from '../shared/budget.ts';
import { BridgeTokenScrubber } from '../shared/redact.ts';
import {
  assertAgyConversationId,
  defaultAgyAppDataDir,
  isValidAgyConversationId,
  readAgyTranscript,
  resolveAgyAppDataDir,
  type AgyTranscriptReadOptions,
  type AgyTranscriptResult,
} from './agy-transcript.ts';

export const AGY_CONVERSATION_SERVICE = 'product.v1.ConversationService';
export const AGY_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const AGY_CONVERSATION_MODEL_TIERS = ['flash_lite', 'flash', 'pro'] as const;

const LOOPBACK_ADDRESS = /^(localhost|127\.0\.0\.1|\[::1\]):([0-9]{1,5})$/i;
const REDACTED = '[REDACTED_BRIDGE_TOKEN]';
const MAX_TAGS = 100;

export type AgyConversationMethod =
  | 'CreateConversation'
  | 'ListConversations'
  | 'GetConversation'
  | 'UpdateConversation';

export class AgyReverseError extends Error {
  readonly code: string;
  readonly httpStatus?: number;
  readonly remoteCode?: string;

  constructor(
    code: string,
    message: string,
    options: { readonly httpStatus?: number; readonly remoteCode?: string } = {},
  ) {
    super(message);
    this.name = 'AgyReverseError';
    this.code = code;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
    if (options.remoteCode !== undefined) this.remoteCode = options.remoteCode;
  }
}

export interface AgyRegisterEndpointParams {
  readonly lsAddress: string;
  readonly csrfToken: string;
  readonly appDataDir?: string;
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly workspacePaths?: readonly string[];
}

export interface AgyReverseStatus {
  readonly agyReverseConnected: boolean;
  readonly agyLsAddress?: string;
  readonly agyLastRegisteredAt?: number;
}

export interface AgyConnectCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface AgyReverseServiceOptions {
  readonly scrubber?: BridgeTokenScrubber;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly requestTimeoutMs?: number;
  readonly appDataDir?: string;
}

export interface AgyCreateConversationInput {
  readonly projectId?: string;
  readonly environmentId?: string;
  readonly title?: string;
  readonly tags?: readonly string[];
  readonly model?: string;
  readonly prompt?: readonly { readonly text: string }[];
}

export interface AgyCreateConversationResult {
  readonly conversation: AgyConversation;
}

export interface AgyListConversationsInput {
  readonly pageSize?: number;
  readonly pageToken?: string;
  readonly projectId?: string;
  readonly parentConversationId?: string;
  readonly tags?: readonly string[];
  readonly includeArchived?: boolean;
}

export interface AgyListConversationsResult {
  readonly conversations: readonly AgyConversation[];
  readonly nextPageToken?: string;
}

export interface AgyGetConversationInput {
  /** Defaults to the registered/env ANTIGRAVITY_CONVERSATION_ID. */
  readonly conversationId?: string;
}

export interface AgyUpdateConversationAnnotations {
  readonly title?: string;
  readonly archived?: boolean;
  readonly pinned?: boolean;
  readonly starred?: boolean;
  readonly tags?: readonly string[];
  readonly conversationGroupId?: string;
}

export interface AgyUpdateConversationInput {
  readonly conversationId?: string;
  readonly annotations: AgyUpdateConversationAnnotations;
}

/** A Conversation is an open wire DTO; summary() projects a strict allowlist. */
export type AgyConversation = Record<string, unknown>;

export interface AgyConversationSummary {
  readonly id: string;
  readonly title?: string;
  readonly summary?: string;
  readonly runState?: string;
  readonly updateTime?: string;
  readonly createTime?: string;
  readonly projectId?: string;
  readonly environmentId?: string;
  readonly parentConversationId?: string;
  readonly archived?: boolean;
  readonly pinned?: boolean;
  readonly starred?: boolean;
  readonly tags?: readonly string[];
  readonly conversationGroupId?: string;
}

export type AgyReadTranscriptInput = Omit<
  AgyTranscriptReadOptions,
  'appDataDir' | 'conversationId' | 'scrubber'
> & {
  readonly conversationId?: string;
};

interface ResolvedEndpoint {
  readonly lsAddress: string;
  readonly csrfToken: string;
  readonly appDataDir: string;
  readonly projectId?: string;
  readonly conversationId?: string;
  readonly workspacePaths?: readonly string[];
  readonly source: 'pipe' | 'env';
  readonly registeredAt: number;
}

interface EnvEndpoint {
  readonly endpoint: Omit<ResolvedEndpoint, 'registeredAt'>;
  readonly signature: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function badParams(message: string): AgyReverseError {
  return new AgyReverseError('agy/bad-params', message);
}

/**
 * Strictly validate and canonicalize a loopback `host:port` address.
 * Only `localhost`, `127.0.0.1`, and `[::1]` are accepted; no scheme, path,
 * credentials, query, or extra DNS suffix is allowed.
 */
export function normalizeAgyLoopbackAddress(value: unknown): string {
  if (typeof value !== 'string') {
    throw new AgyReverseError('agy/invalid-address', 'AGY LS address must be a loopback host:port string.');
  }
  if (value !== value.trim()) {
    throw new AgyReverseError('agy/invalid-address', 'AGY LS address must not contain surrounding whitespace.');
  }
  const match = LOOPBACK_ADDRESS.exec(value);
  if (!match) {
    throw new AgyReverseError(
      'agy/invalid-address',
      'AGY LS address must be exactly localhost:<port>, 127.0.0.1:<port>, or [::1]:<port>.',
    );
  }
  const host = match[1]!.toLowerCase();
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AgyReverseError('agy/invalid-address', 'AGY LS address port must be between 1 and 65535.');
  }
  return `${host}:${port}`;
}

export function isAgyLoopbackAddress(value: unknown): boolean {
  try {
    normalizeAgyLoopbackAddress(value);
    return true;
  } catch {
    return false;
  }
}

function normalizeStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw badParams(`${field} must be an array of strings.`);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') throw badParams(`${field} must contain only strings.`);
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function normalizeOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw badParams(`${field} must be a string.`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeRequiredToken(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badParams('csrfToken must be a non-empty string.');
  }
  return value;
}

function summarizeTags(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tags = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return tags.length > 0 ? tags : undefined;
}

/** Project only safe, compact Conversation fields. Unknown wire fields are dropped. */
export function summarizeAgyConversation(value: unknown): AgyConversationSummary {
  const conversation = isRecord(value) ? value : {};
  const metadata = isRecord(conversation.metadata) ? conversation.metadata : {};
  const annotations = isRecord(conversation.annotations) ? conversation.annotations : {};
  const state = isRecord(conversation.state) ? conversation.state : {};
  const id = asNonEmptyString(conversation.id) ?? asNonEmptyString(conversation.conversationId) ?? '';
  const title = asNonEmptyString(annotations.title);
  const summary = asNonEmptyString(state.summary);
  const runState = asNonEmptyString(state.runState);
  const updateTime = asNonEmptyString(state.updateTime);
  const createTime = asNonEmptyString(metadata.createTime);
  const projectId = asNonEmptyString(metadata.projectId);
  const environmentId = asNonEmptyString(metadata.environmentId);
  const parentConversationId = asNonEmptyString(metadata.parentConversationId);
  const tags = summarizeTags(annotations.tags) ?? summarizeTags(metadata.tags);
  const conversationGroupId = asNonEmptyString(annotations.conversationGroupId);
  return {
    id,
    ...(title === undefined ? {} : { title }),
    ...(summary === undefined ? {} : { summary }),
    ...(runState === undefined ? {} : { runState }),
    ...(updateTime === undefined ? {} : { updateTime }),
    ...(createTime === undefined ? {} : { createTime }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(environmentId === undefined ? {} : { environmentId }),
    ...(parentConversationId === undefined ? {} : { parentConversationId }),
    ...(typeof annotations.archived === 'boolean' ? { archived: annotations.archived } : {}),
    ...(typeof annotations.pinned === 'boolean' ? { pinned: annotations.pinned } : {}),
    ...(typeof annotations.starred === 'boolean' ? { starred: annotations.starred } : {}),
    ...(tags === undefined ? {} : { tags }),
    ...(conversationGroupId === undefined ? {} : { conversationGroupId }),
  };
}

function extractConversation(payload: unknown): AgyConversation {
  if (isRecord(payload) && isRecord(payload.conversation)) return payload.conversation;
  if (isRecord(payload)) return payload;
  throw new AgyReverseError('agy/invalid-response', 'AGY ConversationService returned an invalid response.');
}

function scrubStringValue(value: unknown, secret: string): unknown {
  if (typeof value === 'string') {
    return value.includes(secret) ? value.split(secret).join(REDACTED) : value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = scrubStringValue(item, secret);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (isRecord(value)) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const next = scrubStringValue(entry, secret);
      if (next !== entry) changed = true;
      out[key] = next;
    }
    return changed ? out : value;
  }
  return value;
}

/**
 * Owns the in-memory AGY reverse endpoint and its Connect client. Create one
 * per DSH plugin instance, call registerEndpoint() from the Pipe handler and
 * dispose() on plugin unload.
 */
export class AgyReverseService {
  private readonly scrubber: BridgeTokenScrubber;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly fallbackAppDataDir: string;
  private explicitEndpoint: ResolvedEndpoint | undefined;
  private envSignature: string | undefined;
  private envStamp: number | undefined;
  private activeSecret: string | undefined;
  private unregisterSecret: (() => void) | undefined;
  private disposed = false;

  constructor(options: AgyReverseServiceOptions = {}) {
    this.scrubber = options.scrubber ?? new BridgeTokenScrubber();
    this.env = options.env ?? process.env;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('AgyReverseService requires a Node fetch implementation.');
    }
    this.fetchImpl = fetchImpl;
    this.now = options.now ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? AGY_DEFAULT_REQUEST_TIMEOUT_MS;
    this.fallbackAppDataDir = options.appDataDir === undefined
      ? defaultAgyAppDataDir(this.env)
      : resolveAgyAppDataDir(options.appDataDir);
    // Register an env-fallback secret with the scrubber as early as possible.
    this.resolveEndpoint();
  }

  /** Register or replace the in-memory endpoint; returns only safe status fields. */
  registerEndpoint(rawParams: unknown): AgyReverseStatus {
    if (!isRecord(rawParams)) throw badParams('agy_register_endpoint requires an object parameter.');
    const lsAddress = normalizeAgyLoopbackAddress(rawParams.lsAddress);
    const csrfToken = normalizeRequiredToken(rawParams.csrfToken);

    let appDataDir: string | undefined;
    if (rawParams.appDataDir !== undefined) {
      if (typeof rawParams.appDataDir !== 'string' || rawParams.appDataDir.trim().length === 0) {
        throw badParams('appDataDir must be a non-empty string when provided.');
      }
      appDataDir = resolveAgyAppDataDir(rawParams.appDataDir);
    }
    const projectId = normalizeOptionalString(rawParams.projectId, 'projectId');
    let conversationId: string | undefined;
    if (rawParams.conversationId !== undefined) {
      if (typeof rawParams.conversationId !== 'string') {
        throw badParams('conversationId must be a string when provided.');
      }
      const trimmed = rawParams.conversationId.trim();
      if (trimmed.length > 0) {
        assertAgyConversationId(trimmed);
        conversationId = trimmed;
      }
    }
    let workspacePaths: string[] | undefined;
    if (rawParams.workspacePaths !== undefined) {
      if (!Array.isArray(rawParams.workspacePaths)) {
        throw badParams('workspacePaths must be an array of strings when provided.');
      }
      workspacePaths = rawParams.workspacePaths
        .filter((path): path is string => typeof path === 'string')
        .map((path) => path.trim())
        .filter((path) => path.length > 0)
        .filter((path, index, all) => all.indexOf(path) === index)
        .slice(0, 100);
    }

    const endpoint: ResolvedEndpoint = {
      lsAddress,
      csrfToken,
      appDataDir: appDataDir ?? this.fallbackAppDataDir,
      source: 'pipe',
      registeredAt: this.now(),
      ...(projectId === undefined ? {} : { projectId }),
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(workspacePaths === undefined || workspacePaths.length === 0
        ? {}
        : { workspacePaths }),
    };

    // Only mutate after every field passed validation, keeping the previous
    // registration intact on malformed replacement attempts.
    this.explicitEndpoint = endpoint;
    this.disposed = false;
    this.syncSecret(csrfToken);
    return this.status();
  }

  /** Drop the explicit Pipe registration; env fallback (if any) remains available. */
  clearEndpoint(): AgyReverseStatus {
    this.explicitEndpoint = undefined;
    this.resolveEndpoint();
    return this.status();
  }

  /** Unload: forget the endpoint and unregister its token from the scrubber. */
  dispose(): void {
    this.disposed = true;
    this.explicitEndpoint = undefined;
    this.envSignature = undefined;
    this.envStamp = undefined;
    this.syncSecret(undefined);
  }

  get agyAppDataDir(): string {
    return this.resolveEndpoint()?.appDataDir ?? this.fallbackAppDataDir;
  }

  get agyProjectId(): string | undefined {
    return this.resolveEndpoint()?.projectId;
  }

  get agyConversationId(): string | undefined {
    return this.resolveEndpoint()?.conversationId;
  }

  get agyWorkspacePaths(): readonly string[] {
    return this.resolveEndpoint()?.workspacePaths ?? [];
  }

  /** Safe fields for bridge_ping and /ext/agy-bridge/status. Never includes a token. */
  status(): AgyReverseStatus {
    const endpoint = this.resolveEndpoint();
    if (endpoint === undefined) return { agyReverseConnected: false };
    return {
      agyReverseConnected: true,
      agyLsAddress: endpoint.lsAddress,
      agyLastRegisteredAt: endpoint.registeredAt,
    };
  }

  isConnected(): boolean {
    return this.resolveEndpoint() !== undefined;
  }

  /** Scrub both scrubber-registered secrets and a short active CSRF token. */
  scrub<T>(value: T): T {
    let out = this.scrubber.scrubValue(value);
    if (this.activeSecret !== undefined && this.activeSecret.length > 0) {
      out = scrubStringValue(out, this.activeSecret) as T;
    }
    return out;
  }

  async createConversation(
    input: AgyCreateConversationInput = {},
    options: AgyConnectCallOptions = {},
  ): Promise<AgyCreateConversationResult> {
    const body: Record<string, unknown> = {};
    const projectId = normalizeOptionalString(input.projectId, 'projectId') ?? this.agyProjectId;
    if (projectId !== undefined) body.projectId = projectId;
    const environmentId = normalizeOptionalString(input.environmentId, 'environmentId');
    if (environmentId !== undefined) body.environmentId = environmentId;
    const title = normalizeOptionalString(input.title, 'title');
    if (title !== undefined) body.title = title;
    const tags = normalizeStringArray(input.tags, 'tags');
    if (tags !== undefined && tags.length > 0) body.tags = tags;
    const model = normalizeOptionalString(input.model, 'model') ?? 'flash';
    body.model = model;
    if (input.prompt !== undefined) {
      if (!Array.isArray(input.prompt)) throw badParams('prompt must be an array of { text } items.');
      const prompt = input.prompt.map((item, index) => {
        if (!isRecord(item) || typeof item.text !== 'string') {
          throw badParams(`prompt[${index}] must be { text: string }.`);
        }
        return { text: item.text };
      });
      if (prompt.length > 0) body.prompt = prompt;
    }
    const payload = await this.request('CreateConversation', body, options);
    const conversation = extractConversation(payload);
    if (asNonEmptyString(conversation.id) === undefined) {
      throw new AgyReverseError('agy/invalid-response', 'CreateConversation did not return a conversation id.');
    }
    return { conversation };
  }

  async listConversations(
    input: AgyListConversationsInput = {},
    options: AgyConnectCallOptions = {},
  ): Promise<AgyListConversationsResult> {
    const body: Record<string, unknown> = {};
    if (input.pageSize !== undefined) {
      if (typeof input.pageSize !== 'number' || !Number.isFinite(input.pageSize)) {
        throw badParams('pageSize must be a finite number.');
      }
      body.pageSize = clampInteger(input.pageSize, 20, 1, 100);
    }
    const pageToken = normalizeOptionalString(input.pageToken, 'pageToken');
    if (pageToken !== undefined) body.pageToken = pageToken;
    const projectId = normalizeOptionalString(input.projectId, 'projectId') ?? this.agyProjectId;
    if (projectId !== undefined) body.projectId = projectId;
    if (input.parentConversationId !== undefined) {
      if (typeof input.parentConversationId !== 'string') {
        throw badParams('parentConversationId must be a string.');
      }
      // The empty string is meaningful: top-level conversations only.
      if (input.parentConversationId === '' || isValidAgyConversationId(input.parentConversationId)) {
        body.parentConversationId = input.parentConversationId;
      } else {
        throw badParams('parentConversationId must be empty or a valid conversation id.');
      }
    }
    const tags = normalizeStringArray(input.tags, 'tags');
    if (tags !== undefined && tags.length > 0) body.tags = tags;
    if (input.includeArchived !== undefined) {
      if (typeof input.includeArchived !== 'boolean') throw badParams('includeArchived must be a boolean.');
      body.includeArchived = input.includeArchived;
    }
    const payload = await this.request('ListConversations', body, options);
    if (!isRecord(payload) || !Array.isArray(payload.conversations)) {
      throw new AgyReverseError('agy/invalid-response', 'ListConversations returned an invalid response.');
    }
    const conversations: AgyConversation[] = [];
    for (const item of payload.conversations) {
      if (isRecord(item)) conversations.push(item);
    }
    const nextPageToken = asNonEmptyString(payload.nextPageToken);
    return {
      conversations,
      ...(nextPageToken === undefined ? {} : { nextPageToken }),
    };
  }

  async getConversation(
    input: AgyGetConversationInput = {},
    options: AgyConnectCallOptions = {},
  ): Promise<AgyConversation> {
    const conversationId = this.requireConversationId(input.conversationId);
    const payload = await this.request('GetConversation', { conversationId }, options);
    return extractConversation(payload);
  }

  async updateConversation(
    input: AgyUpdateConversationInput,
    options: AgyConnectCallOptions = {},
  ): Promise<AgyConversation> {
    const conversationId = this.requireConversationId(input.conversationId);
    if (!isRecord(input.annotations)) throw badParams('annotations must be an object.');
    const annotations: Record<string, unknown> = {};
    if (input.annotations.title !== undefined) {
      if (typeof input.annotations.title !== 'string') throw badParams('annotations.title must be a string.');
      annotations.title = input.annotations.title;
    }
    for (const key of ['archived', 'pinned', 'starred'] as const) {
      const value = input.annotations[key];
      if (value !== undefined) {
        if (typeof value !== 'boolean') throw badParams(`annotations.${key} must be a boolean.`);
        annotations[key] = value;
      }
    }
    if (input.annotations.tags !== undefined) {
      const tags = normalizeStringArray(input.annotations.tags, 'annotations.tags');
      // Empty array is meaningful for Update: it clears the conversation tags.
      if (tags !== undefined) annotations.tags = tags;
    }
    if (input.annotations.conversationGroupId !== undefined) {
      if (typeof input.annotations.conversationGroupId !== 'string') {
        throw badParams('annotations.conversationGroupId must be a string.');
      }
      annotations.conversationGroupId = input.annotations.conversationGroupId;
    }
    if (Object.keys(annotations).length === 0) {
      throw badParams('updateConversation requires at least one annotation field.');
    }
    const payload = await this.request(
      'UpdateConversation',
      { conversationId, annotations },
      options,
    );
    return extractConversation(payload);
  }

  async readTranscript(input: AgyReadTranscriptInput): Promise<AgyTranscriptResult> {
    const conversationId = this.requireConversationId(input.conversationId);
    const result = await readAgyTranscript({
      ...input,
      conversationId,
      appDataDir: this.agyAppDataDir,
      scrubber: this.scrubber,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    // BridgeTokenScrubber ignores tokens shorter than 16 chars; the service's
    // own scrubber also covers the active CSRF token regardless of length.
    return this.scrub(result);
  }

  private requireConversationId(value: unknown): string {
    const explicit = typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
    const conversationId = explicit ?? this.agyConversationId;
    if (conversationId === undefined) {
      throw badParams('conversationId is required (or register ANTIGRAVITY_CONVERSATION_ID).');
    }
    assertAgyConversationId(conversationId);
    return conversationId;
  }

  private readEnvEndpoint(): EnvEndpoint | undefined {
    const rawAddress = this.env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const rawToken = this.env.ANTIGRAVITY_CSRF_TOKEN;
    if (rawAddress === undefined || rawAddress.length === 0) return undefined;
    if (typeof rawToken !== 'string' || rawToken.trim().length === 0) return undefined;
    let lsAddress: string;
    try {
      lsAddress = normalizeAgyLoopbackAddress(rawAddress);
    } catch {
      return undefined;
    }
    const appDataDir = this.env.ANTIGRAVITY_APP_DATA_DIR?.trim()
      ? resolveAgyAppDataDir(this.env.ANTIGRAVITY_APP_DATA_DIR)
      : this.fallbackAppDataDir;
    const projectId = asNonEmptyString(this.env.ANTIGRAVITY_PROJECT_ID);
    const rawConversationId = asNonEmptyString(this.env.ANTIGRAVITY_CONVERSATION_ID);
    const conversationId = rawConversationId !== undefined && isValidAgyConversationId(rawConversationId)
      ? rawConversationId
      : undefined;
    const signature = JSON.stringify([lsAddress, rawToken, appDataDir, projectId ?? '', conversationId ?? '']);
    return {
      signature,
      endpoint: {
        lsAddress,
        csrfToken: rawToken,
        appDataDir,
        source: 'env',
        ...(projectId === undefined ? {} : { projectId }),
        ...(conversationId === undefined ? {} : { conversationId }),
      },
    };
  }

  private resolveEndpoint(): ResolvedEndpoint | undefined {
    if (this.disposed) return undefined;
    if (this.explicitEndpoint !== undefined) {
      this.syncSecret(this.explicitEndpoint.csrfToken);
      return this.explicitEndpoint;
    }
    const envEndpoint = this.readEnvEndpoint();
    if (envEndpoint === undefined) {
      this.envSignature = undefined;
      this.envStamp = undefined;
      this.syncSecret(undefined);
      return undefined;
    }
    if (this.envSignature !== envEndpoint.signature || this.envStamp === undefined) {
      this.envSignature = envEndpoint.signature;
      this.envStamp = this.now();
    }
    const endpoint: ResolvedEndpoint = {
      ...envEndpoint.endpoint,
      registeredAt: this.envStamp,
    };
    this.syncSecret(endpoint.csrfToken);
    return endpoint;
  }

  private syncSecret(token: string | undefined): void {
    if (token === this.activeSecret) return;
    this.unregisterSecret?.();
    this.unregisterSecret = undefined;
    this.activeSecret = undefined;
    if (token !== undefined && token.length > 0) {
      this.unregisterSecret = this.scrubber.register(token);
      this.activeSecret = token;
    }
  }

  private scrubString(value: string): string {
    let out = this.scrubber.scrubString(value);
    if (this.activeSecret !== undefined && out.includes(this.activeSecret)) {
      out = out.split(this.activeSecret).join(REDACTED);
    }
    return out;
  }

  private async request<T>(
    method: AgyConversationMethod,
    body: Record<string, unknown>,
    options: AgyConnectCallOptions,
  ): Promise<T> {
    const endpoint = this.resolveEndpoint();
    if (endpoint === undefined) {
      throw new AgyReverseError(
        'agy/not-configured',
        'AGY reverse endpoint is not configured. Register it through the hook or set ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN.',
      );
    }
    if (options.signal?.aborted) {
      throw new AgyReverseError('agy/aborted', 'AGY request was cancelled.');
    }
    const timeoutMs = clampInteger(
      options.timeoutMs,
      this.requestTimeoutMs,
      1,
      600_000,
    );
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
    const combined = options.signal === undefined
      ? timeoutController.signal
      : AbortSignal.any([options.signal, timeoutController.signal]);
    const url = `http://${endpoint.lsAddress}/${AGY_CONVERSATION_SERVICE}/${method}`;
    let response: Response;
    let rawBody: string;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': endpoint.csrfToken,
        },
        body: JSON.stringify(body),
        signal: combined,
        redirect: 'error',
      });
      rawBody = await response.text();
    } catch (error) {
      if (options.signal?.aborted) {
        throw new AgyReverseError('agy/aborted', 'AGY request was cancelled.');
      }
      if (timeoutController.signal.aborted) {
        throw new AgyReverseError('agy/timeout', `AGY ${method} timed out after ${timeoutMs}ms.`);
      }
      const message = this.scrubString(error instanceof Error ? error.message : String(error));
      throw new AgyReverseError(
        'agy/network-error',
        `AGY ${method} request failed: ${message.slice(0, 500)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    let payload: unknown;
    let parsed = false;
    if (rawBody.trim().length > 0) {
      try {
        payload = JSON.parse(rawBody);
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    if (response.status < 200 || response.status >= 300) {
      const record = isRecord(payload) ? payload : undefined;
      const remoteMessage = record !== undefined && typeof record.message === 'string'
        ? record.message
        : rawBody.slice(0, 500);
      const safeMessage = this.scrubString(remoteMessage).slice(0, 500);
      const remoteCode = record !== undefined && typeof record.code === 'string'
        ? this.scrubString(record.code).slice(0, 100)
        : undefined;
      throw new AgyReverseError(
        'agy/http-error',
        `AGY ${method} failed (HTTP ${response.status})${safeMessage.length > 0 ? `: ${safeMessage}` : ''}`,
        {
          httpStatus: response.status,
          ...(remoteCode === undefined ? {} : { remoteCode }),
        },
      );
    }
    if (rawBody.trim().length === 0) return {} as T;
    if (!parsed) {
      throw new AgyReverseError('agy/invalid-response', `AGY ${method} returned invalid JSON.`);
    }
    return this.scrub(payload) as T;
  }
}
