/**
 * Complete RPC handler suite for all 16 Antigravity ↔ DSH collaboration tools.
 *
 * Security invariants upheld across every handler:
 * - Zero access to `ctx.credentials`, user settings, provider endpoints/keys,
 *   or plugin installation/enable/disable mutations.
 * - Model catalog & plugin inventory project strictly allowlisted DTO fields.
 * - Direct tool invocation (`dsh_invoke`) runs without logging to conversation
 *   history while still passing through the full tool execution + Monotonic Guard pipeline.
 */

import { randomUUID } from 'node:crypto';
import {
  DEFAULT_RESPONSE_CHARS,
  MAX_RESPONSE_CHARS,
  clampInteger,
  clipInline,
  fitsBudget,
  serializedSize,
} from '../shared/budget.ts';
import { BridgeRpcError } from '../shared/protocol.ts';
import { BRIDGE_VERSION } from '../shared/version.ts';
import type {
  ApprovalPolicy,
  ApprovalResponseOutcome,
  BridgeMethod,
  CatalogParams,
  GoalManageParams,
  InvokeParams,
  JobManageParams,
  PendingApprovalItem,
  PendingListParams,
  PendingQuestionItem,
  PendingRespondParams,
  SafeModelEntry,
  SafePluginEntry,
  SafeToolEntry,
  SandboxMode,
  SessionCreateParams,
  SessionInspectParams,
  SessionListParams,
  SessionManageParams,
  SessionOutlineParams,
  SessionReadParams,
  SessionReadResult,
  SessionDelta,
  SessionSendParams,
  SessionWaitParams,
  WorkspaceManageParams,
  WorkspaceListParams,
} from '../shared/types.ts';
import type {
  DshAgent,
  DshContext,
  DshPlanModeController,
  DshPluginInventoryService,
  DshSessionEvent,
  DshToolGuard,
  DshWorkspaceBaseline,
} from './dsh-types.ts';
import type { AgyReverseService } from './agy-client.ts';
import type { GatewayEventPeer } from './gateway-peer.ts';
import {
  isCommandBlockedForDirectInvoke,
  isToolBlockedForDirectInvoke,
} from './security-guard.ts';
import {
  AGY_REQUEST_ID_PREFIX,
  deriveSubagentRuntimeState,
  extractSubagentCatalog,
  inspectSessionItems,
  projectSessionRead,
} from './transcript.ts';

const SANDBOX_MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access'];
const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['ask', 'never'];
const APPROVAL_OUTCOMES: readonly ApprovalResponseOutcome[] = ['allowed-once', 'rejected', 'cancelled'];
const WAIT_TIMEOUT_MAX_MS = 150_000;

function mergeAbortSignal(primary: AbortSignal, secondary?: AbortSignal): AbortSignal {
  return secondary === undefined ? primary : AbortSignal.any([primary, secondary]);
}

function cancelledHandlerError(method: BridgeMethod): BridgeRpcError {
  return new BridgeRpcError('bridge/cancelled', `Bridge call "${method}" was cancelled.`);
}

function requireObject(params: unknown, method: string): Record<string, unknown> {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new BridgeRpcError('bridge/bad-params', `${method} requires an object parameter.`);
  }
  return params as Record<string, unknown>;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BridgeRpcError('bridge/bad-params', `Field "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function localizedText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    if (typeof rec.zh === 'string' && rec.zh.length > 0) return rec.zh;
    if (typeof rec.en === 'string' && rec.en.length > 0) return rec.en;
  }
  return undefined;
}

async function resolveLiveAgent(ctx: DshContext, sessionId: string): Promise<DshAgent> {
  const existing = ctx.agents.get(sessionId);
  if (existing) return existing;
  const resolved = await ctx.sessionController.resolveAgent(sessionId);
  if ('error' in resolved) {
    throw new BridgeRpcError(
      resolved.error.code ?? 'session/resolve-failed',
      resolved.error.message,
    );
  }
  return resolved.agent;
}

async function readWorkspaceBaseline(
  ctx: DshContext,
  externalSignal?: AbortSignal,
): Promise<DshWorkspaceBaseline> {
  const ac = new AbortController();
  const signal = mergeAbortSignal(ac.signal, externalSignal);
  try {
    for await (const frame of ctx.workspaceController.follow(signal)) {
      if (frame.type === 'baseline' && frame.value) {
        return frame.value;
      }
    }
    return { items: [], environments: [], archivedSessionIds: [], pinnedSessionIds: [] };
  } finally {
    ac.abort();
  }
}

async function searchSessionSnippets(
  ctx: DshContext,
  query: string,
  includeArchived: boolean,
  limit: number,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const snippets = new Map<string, string>();
  if (typeof ctx.sessionController.searchStream === 'function') {
    const stream = ctx.sessionController.searchStream(
      {
        query,
        archived: includeArchived ? 'include' : 'exclude',
        ...(limit > 20 ? { expanded: true } : {}),
      },
      signal,
    );
    for await (const frame of stream) {
      if (frame.type === 'matches') {
        for (const item of frame.items) {
          if (!snippets.has(item.sessionId)) {
            snippets.set(item.sessionId, clipInline(item.snippet, 240));
          }
        }
      } else if (frame.type === 'done') {
        break;
      }
    }
    return snippets;
  }
  if (typeof ctx.sessionController.search === 'function') {
    const searchRes = await ctx.sessionController.search({ query }, signal);
    for (const item of searchRes.items) {
      if (!snippets.has(item.sessionId)) {
        snippets.set(item.sessionId, clipInline(item.snippet, 240));
      }
    }
    return snippets;
  }
  throw new BridgeRpcError(
    'session/search-unavailable',
    'Session search is not available on this DSH host.',
  );
}

async function loadAllEventsForRead(
  ctx: DshContext,
  sessionId: string,
  subagentChildId?: string,
  subagentMode: 'one-shot' | 'continuable' | 'unknown' = 'unknown',
  externalSignal?: AbortSignal,
): Promise<{ readonly events: readonly DshSessionEvent[]; readonly historyTruncated: boolean }> {
  // Fast path: if reading a live ordinary session, read directly from its in-memory event log.
  if (!subagentChildId) {
    const liveSession = ctx.sessions.get(sessionId);
    if (liveSession) {
      return { events: await liveSession.readEvents(0), historyTruncated: false };
    }
  }

  // Cold-safe or subagent path: paginate backwards via sessionController.events and concatenate.
  const address = subagentChildId
    ? ({
        kind: 'subagent',
        parentSessionId: sessionId,
        childSessionId: subagentChildId,
        mode: subagentMode,
      } as const)
    : ({ kind: 'session', sessionId } as const);

  const ac = new AbortController();
  const signal = externalSignal ?? ac.signal;
  const collected: DshSessionEvent[] = [];
  let beforeSeq: number | undefined;
  let throughSeq: number | undefined;
  let historyTruncated = false;

  for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
    const page = await ctx.sessionController.events(
      {
        address,
        ...(throughSeq === undefined ? {} : { throughSeq }),
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: 200,
      },
      signal,
    );
    if (throughSeq === undefined) throughSeq = page.cursor;
    const chunk = page.records.map((r) => r.event);
    if (chunk.length === 0) break;
    collected.unshift(...chunk);
    if (!page.hasMore) break;
    beforeSeq = chunk[0]!.seq;
    if (beforeSeq <= 0) break;
    if (pageIndex === 19) {
      historyTruncated = true;
      break;
    }
  }

  return { events: collected, historyTruncated };
}

function compactModelSelection(value: unknown): Record<string, unknown> | undefined {
  const rec = typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
  if (!rec) return undefined;
  const next = typeof rec.next === 'object' && rec.next !== null && !Array.isArray(rec.next)
    ? (rec.next as Record<string, unknown>)
    : undefined;
  const lastUsed = typeof rec.lastUsed === 'object' && rec.lastUsed !== null && !Array.isArray(rec.lastUsed)
    ? (rec.lastUsed as Record<string, unknown>)
    : undefined;
  const chosen = next ?? lastUsed ?? rec;
  const provider = typeof chosen.provider === 'string' && chosen.provider.length > 0
    ? chosen.provider
    : undefined;
  const model = typeof chosen.model === 'string' && chosen.model.length > 0
    ? chosen.model
    : undefined;
  if (provider === undefined && model === undefined) return undefined;
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(typeof chosen.reasoningEffort === 'string' && chosen.reasoningEffort.length > 0
      ? { reasoningEffort: chosen.reasoningEffort }
      : {}),
  };
}

function withinUrlQuery(value: string, query: string | undefined): boolean {
  if (!query) return true;
  return value.toLowerCase().includes(query);
}

function normalizedQuery(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().toLowerCase() : undefined;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await mapper(items[index]!);
    }
  });
  await Promise.all(workers);
  return out;
}

function omitReadState(result: SessionReadResult): SessionDelta {
  const { sessionId: _sessionId, cursor: _cursor, running: _running, pendingInput: _pendingInput, ...delta } = result;
  return delta;
}

function projectionBudgetForEnvelope(totalBudget: number, envelope: unknown): number {
  const size = serializedSize(envelope);
  return Math.max(1_000, totalBudget - Math.max(size.chars, size.bytes) - 64);
}

function boundInvokePayload(
  payload: Record<string, unknown>,
  maxChars: number,
): Record<string, unknown> {
  if (fitsBudget(payload, maxChars)) return payload;
  const json = JSON.stringify(payload);
  const identity: Record<string, unknown> = {
    kind: payload.kind,
    sessionId: payload.sessionId,
    ...(payload.toolName === undefined ? {} : { toolName: payload.toolName }),
    ...(payload.callId === undefined ? {} : { callId: payload.callId }),
    ...(payload.loggedToTranscript === undefined
      ? {}
      : { loggedToTranscript: payload.loggedToTranscript }),
    ...(payload.isError === undefined ? {} : { isError: payload.isError }),
    ...(payload.commandId === undefined ? {} : { commandId: payload.commandId }),
  };
  const base = {
    ...identity,
    truncated: true,
    originalChars: json.length,
    hint: 'dsh_invoke payload exceeded maxChars; narrow the invocation or inspect the tool result in the DSH session.',
  };
  let previewLength = Math.max(0, maxChars - serializedSize({ ...base, preview: '' }).bytes);
  let bounded = { ...base, preview: json.slice(0, previewLength) };
  while (previewLength > 0) {
    const size = serializedSize(bounded);
    const over = Math.max(size.chars, size.bytes) - maxChars;
    if (over <= 0) break;
    previewLength = Math.max(0, previewLength - Math.max(1, Math.ceil(over / 2)));
    bounded = { ...base, preview: json.slice(0, previewLength) };
  }
  return bounded;
}

function getOptionalService<T>(ctx: DshContext, key: string): T | undefined {
  return ctx.get<T>(key);
}

function getPlanModeController(ctx: DshContext, agent: DshAgent): DshPlanModeController | undefined {
  const agentPresets = getOptionalService<DshContext['agentPresets']>(ctx, 'agentPresets');
  return (
    agentPresets?.serviceFor<DshPlanModeController>(agent, 'planMode') ??
    getOptionalService<DshPlanModeController>(ctx, 'planMode')
  );
}

async function enrichPendingApprovals(
  ctx: DshContext,
  items: PendingApprovalItem[],
): Promise<PendingApprovalItem[]> {
  if (items.length === 0) return items;

  const eventsCache = new Map<string, readonly DshSessionEvent[]>();
  const out: PendingApprovalItem[] = [];

  for (const item of items) {
    let argumentsPreview: string | undefined;
    if (item.callId) {
      let events = eventsCache.get(item.sessionId);
      if (!events) {
        const live = ctx.sessions.get(item.sessionId);
        if (live) {
          events = await live.readEvents(Math.max(0, live.seq - 80));
          eventsCache.set(item.sessionId, events);
        }
      }
      const match = events?.find(
        (ev) => ev.type === 'tool/call' && ev.data.callId === item.callId,
      );
      if (match) {
        const raw =
          typeof match.data.arguments === 'string'
            ? match.data.arguments
            : JSON.stringify(match.data.arguments ?? {});
        argumentsPreview = raw.length > 500 ? `${raw.slice(0, 497)}...` : raw;
      }
    }
    out.push({
      ...item,
      ...(argumentsPreview === undefined ? {} : { argumentsPreview }),
    });
  }
  return out;
}

async function collectContinuedQuestions(
  ctx: DshContext,
  sessionId?: string,
  externalSignal?: AbortSignal,
): Promise<PendingQuestionItem[]> {
  const out: PendingQuestionItem[] = [];
  const targetSessionIds = sessionId
    ? [sessionId]
    : ctx.agents.list().map((a) => a.id);

  const ac = new AbortController();
  const signal = externalSignal ?? ac.signal;
  for (const sid of targetSessionIds) {
    const proj = await ctx.sessionController.projections({ sessionId: sid }, signal).catch(() => null);
    const uq = proj?.values?.userQuestions as
      | { readonly active?: readonly { readonly callId: string; readonly questions: readonly unknown[]; readonly state: string }[] }
      | undefined;
    if (!uq?.active) continue;
    for (const q of uq.active) {
      if (q.state === 'continued') {
        out.push({
          kind: 'question',
          source: 'continued_projection',
          callId: q.callId,
          sessionId: sid,
          questions: q.questions,
        });
      }
    }
  }
  return out;
}

export interface BridgeHandlersOptions {
  /** Optional in-memory AGY reverse endpoint service for DSH -> AGY calls. */
  readonly agyReverse?: AgyReverseService;
  /**
   * Optional security guard evaluated directly at the `dsh_invoke` tool
   * boundary so normal DSH sessions do not need a global `ctx.tools.guard`.
   */
  readonly directInvokeGuard?: DshToolGuard;
}

export function createBridgeHandlers(
  ctx: DshContext,
  gatewayPeerSource: GatewayEventPeer | (() => GatewayEventPeer | undefined) | undefined,
  dshHome: string,
  options: BridgeHandlersOptions = {},
): (method: BridgeMethod, params: unknown, signal?: AbortSignal) => Promise<unknown> {
  const resolveGatewayPeer =
    typeof gatewayPeerSource === 'function' ? gatewayPeerSource : () => gatewayPeerSource;
  const dispatch = async (
    method: BridgeMethod,
    rawParams: unknown,
    externalSignal?: AbortSignal,
  ): Promise<unknown> => {
    const gatewayPeer = resolveGatewayPeer();
    switch (method) {
      case 'bridge_ping': {
        const agyStatus = options.agyReverse
          ? options.agyReverse.status()
          : { agyReverseConnected: false };
        return {
          ok: true,
          version: BRIDGE_VERSION,
          pid: process.pid,
          dshHome,
          gatewayPeerConnected: gatewayPeer?.isConnected ?? false,
          ...agyStatus,
          liveAgentsCount: ctx.agents.list().length,
          pendingApprovals: gatewayPeer?.listPendingApprovals().length ?? 0,
          pendingQuestions: gatewayPeer?.listPendingQuestions().length ?? 0,
        };
      }

      case 'agy_register_endpoint': {
        if (!options.agyReverse) {
          throw new BridgeRpcError(
            'bridge/unavailable',
            'AGY reverse endpoint service is not mounted.',
          );
        }
        return options.agyReverse.registerEndpoint(rawParams);
      }

      // ── 1. Read-Only Catalog (Zero Auth/Config Exposure) ─────────────────
      case 'dsh_catalog': {
        const params = requireObject(rawParams, method) as unknown as CatalogParams;
        const scope = requireNonEmptyString(params.scope, 'scope');
        const ac = new AbortController();
        const signal = mergeAbortSignal(ac.signal, externalSignal);

        switch (scope) {
          case 'models': {
            const providers = ctx.llm.listProviders();
            const providerFilter = normalizedQuery(params.provider);
            const query = normalizedQuery(params.query);
            const limit = clampInteger(params.limit, 30, 1, 200);
            const detail = params.detail === 'full' ? 'full' : 'compact';
            const providerModels = await Promise.all(
              providers
                .filter((provider) => !providerFilter || provider.id.toLowerCase() === providerFilter)
                .map(async (provider) => ({
                  provider,
                  listed: await ctx.llm.listModels(provider.id).catch(() => []),
                })),
            );
            const candidates = providerModels.flatMap(({ provider, listed }) =>
              listed
                .filter((model) => {
                  if (!query) return true;
                  return `${provider.id}\n${provider.name}\n${model.id}\n${model.name}\n${model.description ?? ''}`
                    .toLowerCase()
                    .includes(query);
                })
                .map((model) => ({ provider, model })),
            );
            const selected = candidates.slice(0, limit);
            const resolved = await mapWithConcurrency(selected, 4, async ({ provider, model }) => {
              const info = await ctx.llm
                .resolveModelInfo(provider.id, model.id, signal)
                .catch(() => undefined);
              return { provider, model, info };
            });
            // Strict allowlist DTO: NEVER includes baseURL, apiKey, headers, or auth metadata.
            const models: SafeModelEntry[] = resolved.map(({ provider, model, info }) => {
              const efforts = info?.reasoning?.efforts;
              const common = {
                provider: provider.id,
                providerName: provider.name,
                modelId: model.id,
                name: model.name,
                ...(info?.context?.contextWindow === undefined
                  ? {}
                  : { contextWindow: info.context.contextWindow }),
                ...(info?.reasoning?.defaultEffort === undefined
                  ? {}
                  : { defaultEffort: info.reasoning.defaultEffort }),
              };
              if (detail === 'full') {
                return {
                  ...common,
                  ...(model.description === undefined ? {} : { description: model.description }),
                  ...(model.inputModalities === undefined
                    ? {}
                    : { inputModalities: [...model.inputModalities] }),
                  ...(efforts === undefined
                    ? {}
                    : {
                        reasoningEfforts: efforts.map((effort) => ({
                          id: effort.id,
                          name: effort.name,
                          ...(effort.description === undefined ? {} : { description: effort.description }),
                        })),
                      }),
                };
              }
              return {
                ...common,
                ...(efforts === undefined ? {} : { efforts: efforts.map((effort) => effort.id) }),
              };
            });
            return {
              scope: 'models',
              detail,
              total: candidates.length,
              count: models.length,
              ...(candidates.length > selected.length ? { hasMore: true } : {}),
              models,
            };
          }

          case 'presets': {
            const agentPresets = getOptionalService<DshContext['agentPresets']>(ctx, 'agentPresets');
            if (!agentPresets) {
              return { scope: 'presets', defaultPreset: null, presets: [] };
            }
            const list = await agentPresets.list();
            return {
              scope: 'presets',
              defaultPreset: agentPresets.defaultId ?? null,
              presets: list.map((p) => ({
                id: p.id,
                ...(p.name === undefined ? {} : { name: p.name }),
                ...(p.description === undefined ? {} : { description: p.description }),
                ...(p.broken === undefined ? {} : { broken: p.broken }),
              })),
            };
          }

          case 'permissions': {
            const cat = ctx.permissionPresets.catalog();
            return {
              scope: 'permissions',
              defaultPreset: cat.defaultPreset,
              presets: cat.options,
              sandboxModes: SANDBOX_MODES,
              approvalPolicies: APPROVAL_POLICIES,
            };
          }

          case 'plugins': {
            const inventory = ctx.get<DshPluginInventoryService>('pluginInventory');
            if (!inventory) {
              return { scope: 'plugins', readOnly: true, plugins: [] };
            }
            const query = normalizedQuery(params.query);
            const limit = clampInteger(params.limit, 50, 1, 200);
            const snap = await inventory.list();
            const filtered = snap.entries.filter((entry) => {
              const title = localizedText(entry.meta?.title);
              const description = localizedText(entry.meta?.description);
              return withinUrlQuery(
                `${entry.entryId}\n${entry.moduleName}\n${title ?? ''}\n${description ?? ''}`,
                query,
              );
            });
            const plugins: SafePluginEntry[] = filtered.slice(0, limit).map((entry) => {
              const title = localizedText(entry.meta?.title);
              const description = localizedText(entry.meta?.description);
              return {
                entryId: entry.entryId,
                moduleName: entry.moduleName,
                enabled: entry.enabled,
                fiberPhase: entry.fiberPhase,
                ...(title === undefined ? {} : { title: clipInline(title, 120) }),
                ...(description === undefined ? {} : { description: clipInline(description, 220) }),
              };
            });
            return {
              scope: 'plugins',
              readOnly: true,
              total: filtered.length,
              count: plugins.length,
              ...(filtered.length > plugins.length ? { hasMore: true } : {}),
              plugins,
            };
          }

          case 'tools': {
            const agent = params.sessionId
              ? await resolveLiveAgent(ctx, params.sessionId)
              : undefined;
            const query = normalizedQuery(params.query);
            const requestedTool = normalizedQuery(params.toolName);
            const limit = clampInteger(params.limit, 50, 1, 200);
            const includeSchemas = params.includeSchemas === true || requestedTool !== undefined;
            const filtered = ctx.tools
              .getAll(agent)
              .filter((tool) => !isToolBlockedForDirectInvoke(tool.name))
              .filter((tool) => {
                if (requestedTool && tool.name.toLowerCase() !== requestedTool) return false;
                return withinUrlQuery(`${tool.name}\n${tool.description}`, query);
              });
            const tools: SafeToolEntry[] = filtered.slice(0, limit).map((tool) => ({
              name: tool.name,
              description: clipInline(tool.description, includeSchemas ? 600 : 220),
              ...(includeSchemas ? { parameters: tool.parameters } : {}),
            }));
            return {
              scope: 'tools',
              ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
              total: filtered.length,
              count: tools.length,
              includeSchemas,
              ...(filtered.length > tools.length ? { hasMore: true } : {}),
              tools,
            };
          }

          case 'commands': {
            const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
            const agent = await resolveLiveAgent(ctx, sessionId);
            const query = normalizedQuery(params.query);
            const limit = clampInteger(params.limit, 50, 1, 200);
            const filtered = ctx.commands
              .list(agent)
              .filter((c) => !isCommandBlockedForDirectInvoke(c.name))
              .filter((command) =>
                withinUrlQuery(`${command.name}\n${command.description}`, query),
              );
            const cmds = filtered.slice(0, limit).map((c) => ({
                name: `/${c.name}`,
                description: clipInline(c.description, 220),
                ...(c.input === undefined ? {} : { inputHint: c.input.hint }),
              }));
            return {
              scope: 'commands',
              sessionId,
              total: filtered.length,
              count: cmds.length,
              ...(filtered.length > cmds.length ? { hasMore: true } : {}),
              commands: cmds,
            };
          }

          case 'skills': {
            const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
            const catalog = getOptionalService<DshContext['sessionSkillCatalog']>(
              ctx,
              'sessionSkillCatalog',
            );
            if (!catalog) {
              return { scope: 'skills', sessionId, skills: [] };
            }
            const query = normalizedQuery(params.query);
            const limit = clampInteger(params.limit, 50, 1, 200);
            const res = await catalog.list({ sessionId }, signal);
            const filtered = res.skills.filter((skill) =>
              withinUrlQuery(`${skill.name}\n${skill.description}\n${skill.whenToUse ?? ''}`, query),
            );
            const skills = filtered.slice(0, limit).map((s) => ({
              name: s.name,
              description: clipInline(s.description, 220),
              ...(s.whenToUse === undefined ? {} : { whenToUse: clipInline(s.whenToUse, 160) }),
              modelInvocable: s.modelInvocable,
            }));
            return {
              scope: 'skills',
              sessionId,
              total: filtered.length,
              count: skills.length,
              ...(filtered.length > skills.length ? { hasMore: true } : {}),
              skills,
            };
          }

          default:
            throw new BridgeRpcError('bridge/bad-params', `Unsupported catalog scope "${scope}".`);
        }
      }

      // ── 2. Workspaces ────────────────────────────────────────────────────
      case 'dsh_workspace_list': {
        const params = (rawParams === undefined ? {} : requireObject(rawParams, method)) as WorkspaceListParams;
        const baseline = await readWorkspaceBaseline(ctx, externalSignal);
        const query = normalizedQuery(params.query);
        const limit = clampInteger(params.limit, 50, 1, 200);
        const envById = new Map(
          (baseline.environments ?? []).map((env) => [env.environmentId, env]),
        );
        const directoriesOf = (workspace: DshWorkspaceBaseline['items'][number]): readonly string[] => {
          const env = workspace.defaultEnvironmentId
            ? envById.get(workspace.defaultEnvironmentId)
            : undefined;
          const dirs = env?.resources
            .filter((resource) => resource.kind === 'dir')
            .map((resource) => resource.path);
          return dirs && dirs.length > 0 ? dirs : [workspace.path];
        };
        const filtered = baseline.items.filter((workspace) => {
          if (!query) return true;
          const directories = directoriesOf(workspace);
          return `${workspace.workspaceId}\n${workspace.title}\n${workspace.path}\n${directories.join('\n')}`
            .toLowerCase()
            .includes(query);
        });
        const includeSessionIds = params.includeSessionIds === true;
        const workspaces = filtered.slice(0, limit).map((workspace) => {
          const directories = directoriesOf(workspace);
          return {
            workspaceId: workspace.workspaceId,
            ...(workspace.defaultEnvironmentId === undefined
              ? {}
              : { defaultEnvironmentId: workspace.defaultEnvironmentId }),
            path: workspace.path,
            ...(directories.length > 1 ? { directories } : {}),
            title: workspace.title,
            sessionCount: workspace.sessionIds.length,
            updatedAt: workspace.updatedAt,
            ...(includeSessionIds ? { sessionIds: workspace.sessionIds } : {}),
          };
        });
        return {
          total: filtered.length,
          count: workspaces.length,
          ...(filtered.length > workspaces.length ? { hasMore: true } : {}),
          archivedCount: baseline.archivedSessionIds.length,
          pinnedCount: baseline.pinnedSessionIds.length,
          workspaces,
          ...(includeSessionIds
            ? {
                archivedSessionIds: baseline.archivedSessionIds,
                pinnedSessionIds: baseline.pinnedSessionIds,
              }
            : {}),
        };
      }

      case 'dsh_workspace_manage': {
        const params = requireObject(rawParams, method) as unknown as WorkspaceManageParams;
        switch (params.action) {
          case 'create':
            return await ctx.workspaceController.create({
              path: requireNonEmptyString(params.path, 'path'),
            });
          case 'rename':
            return await ctx.workspaceController.rename({
              workspaceId: requireNonEmptyString(params.workspaceId, 'workspaceId'),
              title: requireNonEmptyString(params.title, 'title'),
            });
          case 'delete':
            return await ctx.workspaceController.delete({
              workspaceId: requireNonEmptyString(params.workspaceId, 'workspaceId'),
            });
          case 'reorder':
            return await ctx.workspaceController.insertBefore({
              workspaceId: requireNonEmptyString(params.workspaceId, 'workspaceId'),
              ...(params.beforeWorkspaceId === undefined
                ? {}
                : { beforeWorkspaceId: params.beforeWorkspaceId }),
            });
          case 'archive_session':
            return await ctx.workspaceController.archiveSession({
              sessionId: requireNonEmptyString(params.sessionId, 'sessionId'),
              ...(params.stopActivity === undefined ? {} : { stopActivity: params.stopActivity }),
            });
          case 'unarchive_session':
            return await ctx.workspaceController.unarchiveSession({
              sessionId: requireNonEmptyString(params.sessionId, 'sessionId'),
            });
          case 'archive_all_sessions':
            return await ctx.workspaceController.archiveAllSessions({
              workspaceId: requireNonEmptyString(params.workspaceId, 'workspaceId'),
            });
          case 'pin_session':
            return await ctx.workspaceController.pinSession({
              sessionId: requireNonEmptyString(params.sessionId, 'sessionId'),
            });
          case 'unpin_session':
            return await ctx.workspaceController.unpinSession({
              sessionId: requireNonEmptyString(params.sessionId, 'sessionId'),
            });
          case 'reorder_session':
            return await ctx.workspaceController.insertSessionBefore({
              workspaceId: requireNonEmptyString(params.workspaceId, 'workspaceId'),
              sessionId: requireNonEmptyString(params.sessionId, 'sessionId'),
              ...(params.beforeSessionId === undefined
                ? {}
                : { beforeSessionId: params.beforeSessionId }),
            });
          default:
            throw new BridgeRpcError(
              'bridge/bad-params',
              `Unsupported workspace action "${String((rawParams as Record<string, unknown>).action)}".`,
            );
        }
      }

      // ── 3. Session List / Create / Manage ────────────────────────────────
      case 'dsh_session_list': {
        const params = (rawParams ?? {}) as SessionListParams;
        const ac = new AbortController();
        const signal = mergeAbortSignal(ac.signal, externalSignal);
        const [listed, baseline] = await Promise.all([
          ctx.sessionController.list({}, signal),
          readWorkspaceBaseline(ctx, signal),
        ]);

        const archivedSet = new Set(baseline.archivedSessionIds);
        const pinnedSet = new Set(baseline.pinnedSessionIds);
        const sessionToWorkspace = new Map<string, { workspaceId: string; title: string }>();
        for (const ws of baseline.items) {
          for (const sid of ws.sessionIds) {
            sessionToWorkspace.set(sid, { workspaceId: ws.workspaceId, title: ws.title });
          }
        }

        const includeArchived = params.includeArchived ?? false;
        const limit = clampInteger(params.limit, 20, 1, 200);

        let searchSnippets: Map<string, string> | undefined;
        if (params.query && params.query.trim().length > 0) {
          searchSnippets = await searchSessionSnippets(
            ctx,
            params.query.trim(),
            includeArchived,
            limit,
            signal,
          );
        }

        const filtered = listed.items.filter((item) => {
          if (!includeArchived && archivedSet.has(item.sessionId)) return false;
          if (params.runningOnly && !item.running) return false;
          if (params.workspaceId && sessionToWorkspace.get(item.sessionId)?.workspaceId !== params.workspaceId) {
            return false;
          }
          if (searchSnippets && !searchSnippets.has(item.sessionId)) return false;
          return true;
        });
        const rows = filtered.slice(0, limit).map((item) => {
          const ws = sessionToWorkspace.get(item.sessionId);
          const vals = item.projections?.values ?? {};
          const modelSelection = compactModelSelection(vals.modelSelection);
          const title = typeof vals.title === 'string' ? vals.title : undefined;
          return {
            sessionId: item.sessionId,
            ...(title === undefined ? {} : { title }),
            ...(item.running ? { running: true } : {}),
            ...(item.agentAvailable ? { agentAvailable: true } : {}),
            ...(item.blank ? { blank: true } : {}),
            ...(archivedSet.has(item.sessionId) ? { archived: true } : {}),
            ...(pinnedSet.has(item.sessionId) ? { pinned: true } : {}),
            updatedAt: item.updatedAt,
            ...(item.cwd === undefined ? {} : { cwd: item.cwd }),
            ...(ws === undefined ? {} : { workspaceId: ws.workspaceId, workspaceTitle: ws.title }),
            ...(item.parentSessionId === undefined ? {} : { parentSessionId: item.parentSessionId }),
            ...(item.origin === undefined ? {} : { origin: item.origin }),
            ...(modelSelection === undefined ? {} : { modelSelection }),
            ...(vals.permissions === undefined ? {} : { permissions: vals.permissions }),
            ...(searchSnippets?.get(item.sessionId) === undefined
              ? {}
              : { searchSnippet: searchSnippets.get(item.sessionId) }),
          };
        });

        return {
          total: filtered.length,
          count: rows.length,
          ...(filtered.length > rows.length ? { hasMore: true } : {}),
          sessions: rows,
        };
      }

      case 'dsh_session_create': {
        const params = (rawParams ?? {}) as SessionCreateParams;
        const created = await ctx.sessionController.create({
          ...(params.workspaceId === undefined ? {} : { workspaceId: params.workspaceId }),
          ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
          ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
          ...(params.agentPreset === undefined ? {} : { agentPreset: params.agentPreset }),
        });

        let titleResult: string | undefined;
        if (params.title && params.title.trim().length > 0) {
          const renamed = await ctx.sessionController.rename({
            sessionId: created.sessionId,
            title: params.title.trim(),
          });
          titleResult = renamed.title;
        }

        let modelResult: unknown;
        if (params.model) {
          const selected = await ctx.sessionController.selectModel({
            sessionId: created.sessionId,
            provider: requireNonEmptyString(params.model.provider, 'model.provider'),
            model: requireNonEmptyString(params.model.model, 'model.model'),
            ...(params.model.reasoningEffort === undefined
              ? {}
              : { reasoningEffort: params.model.reasoningEffort }),
          });
          modelResult = selected.selected;
        }

        let permissionResult: string | undefined;
        if (params.permissionPreset) {
          const agent = await resolveLiveAgent(ctx, created.sessionId);
          ctx.permissionPresets.set(agent.session, params.permissionPreset);
          permissionResult = ctx.permissionPresets.current(agent.session);
        }

        return {
          sessionId: created.sessionId,
          ...(created.agentPreset === undefined ? {} : { agentPreset: created.agentPreset }),
          ...(titleResult === undefined ? {} : { title: titleResult }),
          ...(modelResult === undefined ? {} : { model: modelResult }),
          ...(permissionResult === undefined ? {} : { permissionPreset: permissionResult }),
        };
      }

      case 'dsh_session_manage': {
        const params = requireObject(rawParams, method) as unknown as SessionManageParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');

        switch (params.action) {
          case 'rename':
            return await ctx.sessionController.rename({
              sessionId,
              title: requireNonEmptyString(params.title, 'title'),
            });

          case 'fork': {
            if (
              params.atSeq !== undefined &&
              (!Number.isSafeInteger(params.atSeq) || params.atSeq < 0)
            ) {
              throw new BridgeRpcError(
                'bridge/bad-params',
                'atSeq must be a non-negative safe integer.',
              );
            }
            if (
              params.origin === 'side' &&
              typeof ctx.sessionController.forkSession === 'function'
            ) {
              const cut =
                params.atSeq === undefined
                  ? ({ kind: 'latest-completed-turn' } as const)
                  : ({ kind: 'exact', seq: params.atSeq } as const);
              return await ctx.sessionController.forkSession(sessionId, () => ({
                cut,
                meta: { origin: 'side', parentSession: sessionId },
              }));
            }
            return await ctx.sessionController.fork({
              sessionId,
              ...(params.atSeq === undefined ? {} : { atSeq: params.atSeq }),
              ...(params.origin !== undefined &&
              typeof ctx.sessionController.forkSession !== 'function'
                ? { origin: params.origin }
                : {}),
            });
          }

          case 'select_model':
            return await ctx.sessionController.selectModel({
              sessionId,
              provider: requireNonEmptyString(params.provider, 'provider'),
              model: requireNonEmptyString(params.model, 'model'),
              ...(params.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: params.reasoningEffort }),
            });

          case 'select_preset': {
            const agentPresets = getOptionalService<DshContext['agentPresets']>(ctx, 'agentPresets');
            if (!agentPresets) {
              throw new BridgeRpcError('preset/unavailable', 'Agent preset registry is not mounted.');
            }
            const agent = await resolveLiveAgent(ctx, sessionId);
            const preset = await agentPresets.select(
              agent,
              requireNonEmptyString(params.agentPreset, 'agentPreset'),
            );
            return { sessionId, agentPreset: preset };
          }

          case 'set_permission': {
            const agent = await resolveLiveAgent(ctx, sessionId);
            if (!params.permissionPreset && !params.sandboxMode && !params.approvalPolicy) {
              throw new BridgeRpcError(
                'bridge/bad-params',
                'set_permission requires at least one of permissionPreset, sandboxMode, or approvalPolicy.',
              );
            }
            if (params.permissionPreset) {
              ctx.permissionPresets.set(agent.session, params.permissionPreset);
            }
            if (params.sandboxMode) {
              if (!SANDBOX_MODES.includes(params.sandboxMode)) {
                throw new BridgeRpcError(
                  'bridge/bad-params',
                  `sandboxMode must be one of: ${SANDBOX_MODES.join(', ')}`,
                );
              }
              agent.session.append('sandbox/mode', { mode: params.sandboxMode });
            }
            if (params.approvalPolicy) {
              if (!APPROVAL_POLICIES.includes(params.approvalPolicy)) {
                throw new BridgeRpcError(
                  'bridge/bad-params',
                  `approvalPolicy must be one of: ${APPROVAL_POLICIES.join(', ')}`,
                );
              }
              ctx.approval.setPolicy(agent, params.approvalPolicy);
            }
            const resolvedSandbox = ctx.sandboxPolicy.resolve({ session: agent.session });
            return {
              sessionId,
              permissionPreset: ctx.permissionPresets.current(agent.session),
              sandboxMode: resolvedSandbox.mode,
              approvalPolicy:
                ctx.approval.overrideOf(agent.session) ?? ctx.approval.config?.policy ?? 'ask',
            };
          }

          case 'set_plan_mode': {
            if (typeof params.planMode !== 'boolean') {
              throw new BridgeRpcError('bridge/bad-params', 'planMode must be a boolean.');
            }
            const agent = await resolveLiveAgent(ctx, sessionId);
            const plan = getPlanModeController(ctx, agent);
            if (!plan) {
              throw new BridgeRpcError(
                'plan-mode/unavailable',
                'Plan mode controller is not available in this session preset.',
              );
            }
            const transition = plan.set(agent, params.planMode);
            return { sessionId, transition, state: plan.get(agent) };
          }

          case 'cancel': {
            if (params.keepInbox === false) {
              const live = ctx.agents.get(sessionId);
              if (live) {
                live.cancel({ kind: 'user' }, { keepInbox: false });
                return { accepted: true, keepInbox: false };
              }
            }
            const res = ctx.sessionController.cancel({ sessionId });
            return { ...res, keepInbox: true };
          }

          case 'update_queue': {
            const itemId = requireNonEmptyString(params.itemId, 'itemId');
            if (params.queueAction === 'remove') {
              return await ctx.sessionController.updateQueue({
                sessionId,
                itemId,
                action: { kind: 'remove' },
              });
            }
            if (params.queueAction === 'steer') {
              return await ctx.sessionController.updateQueue({
                sessionId,
                itemId,
                action: { kind: 'steer' },
              });
            }
            if (params.queueAction === 'edit') {
              const content = requireNonEmptyString(params.content, 'content');
              return await ctx.sessionController.updateQueue({
                sessionId,
                itemId,
                action: { kind: 'edit', content: [{ type: 'text', text: content }] },
              });
            }
            throw new BridgeRpcError(
              'bridge/bad-params',
              'queueAction must be one of: edit, remove, steer.',
            );
          }

          default:
            throw new BridgeRpcError(
              'bridge/bad-params',
              `Unsupported session manage action "${String((rawParams as Record<string, unknown>).action)}".`,
            );
        }
      }

      // ── 4. UI-Parity Outline / Read / Inspect ────────────────────────────
      case 'dsh_session_outline': {
        const params = requireObject(rawParams, method) as unknown as SessionOutlineParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const ac = new AbortController();
        const signal = mergeAbortSignal(ac.signal, externalSignal);
        const [state, projections, loaded] = await Promise.all([
          ctx.sessionController.state({ sessionId }, signal),
          ctx.sessionController.projections({ sessionId }, signal),
          loadAllEventsForRead(ctx, sessionId, undefined, undefined, signal),
        ]);

        const liveAgent = ctx.agents.get(sessionId);
        const liveSession = liveAgent?.session ?? ctx.sessions.get(sessionId);
        const vals = projections?.values ?? {};
        const fullOutline = Array.isArray(vals.turnOutline) ? vals.turnOutline : [];
        const maxTurns = clampInteger(params.maxTurns, 25, 1, 100);
        const turnOutline = fullOutline.slice(Math.max(0, fullOutline.length - maxTurns));
        const omittedTurns = Math.max(0, fullOutline.length - turnOutline.length);
        const allSubagents = extractSubagentCatalog(loaded.events);
        const maxSubagents = 50;
        const subagents = allSubagents
          .slice(Math.max(0, allSubagents.length - maxSubagents))
          .map((subagent) => ({
            childId: subagent.childId,
            mode: subagent.mode,
            ...(subagent.name === undefined ? {} : { name: subagent.name }),
            ...(subagent.label === undefined ? {} : { label: subagent.label }),
            ...(subagent.createdAt === undefined ? {} : { createdAt: subagent.createdAt }),
          }));

        const livePermissions = liveSession
          ? {
              preset: ctx.permissionPresets.current(liveSession),
              sandboxMode: ctx.sandboxPolicy.resolve({ session: liveSession }).mode,
              approvalPolicy:
                ctx.approval.overrideOf(liveSession) ?? ctx.approval.config?.policy ?? 'ask',
            }
          : vals.permissions ?? null;

        const planState = liveAgent ? getPlanModeController(ctx, liveAgent)?.get(liveAgent) : vals.plan;
        const goals = getOptionalService<DshContext['goals']>(ctx, 'goals');
        const goalState = liveAgent && goals ? goals.get(liveAgent) ?? null : vals.goal ?? null;

        return {
          sessionId,
          cursor: state.cursor,
          active: state.active,
          running: state.running,
          cwd: liveSession?.header.cwd,
          agentPreset: liveSession?.header.agentPreset ?? vals.agentPreset ?? null,
          title: typeof vals.title === 'string' ? vals.title : null,
          modelSelection:
            compactModelSelection(vals.modelSelection) ??
            compactModelSelection(liveAgent?.model.current()) ??
            null,
          permissions: livePermissions,
          planMode: planState ?? null,
          goal: goalState,
          stats: vals.sessionStats ?? null,
          queue: state.queue,
          pendingInput: state.pendingInput,
          pendingApprovalsCount: gatewayPeer?.listPendingApprovals(sessionId).length ?? 0,
          pendingQuestionsCount:
            (gatewayPeer?.listPendingQuestions(sessionId).length ?? 0) +
            (await collectContinuedQuestions(ctx, sessionId, signal)).length,
          turnOutline,
          totalTurns: fullOutline.length,
          omittedTurns,
          subagents,
          ...(allSubagents.length > subagents.length ? { subagentsTotal: allSubagents.length } : {}),
          ...(loaded.historyTruncated ? { historyTruncated: true } : {}),
        };
      }

      case 'dsh_session_read': {
        const params = requireObject(rawParams, method) as unknown as SessionReadParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const ac = new AbortController();
        const signal = mergeAbortSignal(ac.signal, externalSignal);
        const [loaded, state] = await Promise.all([
          loadAllEventsForRead(ctx, sessionId, params.subagentChildId, params.subagentMode, signal),
          params.subagentChildId
            ? Promise.resolve(undefined)
            : ctx.sessionController.state({ sessionId }, signal),
        ]);
        const runtime = params.subagentChildId
          ? deriveSubagentRuntimeState(loaded.events)
          : {
              cursor: state!.cursor,
              running: state!.running,
              pendingInput: state!.pendingInput,
            };
        return projectSessionRead(loaded.events, params, {
          ...runtime,
          ...(loaded.historyTruncated ? { historyTruncated: true as const } : {}),
        });
      }

      case 'dsh_session_inspect': {
        const params = requireObject(rawParams, method) as unknown as SessionInspectParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const loaded = await loadAllEventsForRead(
          ctx,
          sessionId,
          params.subagentChildId,
          params.subagentMode,
          externalSignal,
        );
        const result = inspectSessionItems(loaded.events, params);
        if (loaded.historyTruncated) result.historyTruncated = true;
        return result;
      }

      // ── 5. Send & Wait ───────────────────────────────────────────────────
      case 'dsh_session_send': {
        const params = requireObject(rawParams, method) as unknown as SessionSendParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const text = requireNonEmptyString(params.text, 'text');
        const mode = params.mode ?? 'queue';
        if (mode !== 'queue' && mode !== 'steer') {
          throw new BridgeRpcError('bridge/bad-params', 'mode must be "queue" or "steer".');
        }

        const ac = new AbortController();
        const signal = mergeAbortSignal(ac.signal, externalSignal);
        const beforeState = await ctx.sessionController.state({ sessionId }, signal);
        const requestId = `${AGY_REQUEST_ID_PREFIX}${randomUUID()}`;

        await ctx.sessionController.prompt(
          {
            requestId,
            sessionId,
            mode,
            content: [{ type: 'text', text }],
          },
          signal,
        );

        if (!params.wait) {
          return {
            accepted: true,
            sessionId,
            requestId,
            mode,
            beforeCursor: beforeState.cursor,
          };
        }

        const timeoutMs = clampInteger(params.timeoutMs, 60_000, 500, WAIT_TIMEOUT_MAX_MS);
        const waited = await ctx.sessionController.wait(
          { sessionId, timeoutMs, afterSeq: beforeState.cursor },
          signal,
        );
        const loaded = await loadAllEventsForRead(ctx, sessionId, undefined, undefined, signal);
        const events = loaded.events.filter((event) => event.seq <= waited.state.cursor);
        const pendingApprovals = await enrichPendingApprovals(
          ctx,
          gatewayPeer?.listPendingApprovals(sessionId) ?? [],
        );
        const pendingQuestions = [
          ...(gatewayPeer?.listPendingQuestions(sessionId) ?? []),
          ...(await collectContinuedQuestions(ctx, sessionId, signal)),
        ];
        const totalBudget = clampInteger(
          params.maxResponseChars,
          DEFAULT_RESPONSE_CHARS,
          1_000,
          MAX_RESPONSE_CHARS,
        );
        const envelope = {
          accepted: true as const,
          sessionId,
          requestId,
          waitReason: waited.reason,
          state: waited.state,
          ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
          ...(pendingQuestions.length > 0 ? { pendingQuestions } : {}),
        };
        const projection = projectSessionRead(
          events,
          {
            sessionId,
            afterSeq: beforeState.cursor,
            detail: params.detail ?? 'digest',
            ...(params.maxItems === undefined ? {} : { maxItems: params.maxItems }),
            maxResponseChars: projectionBudgetForEnvelope(totalBudget, envelope),
          },
          {
            cursor: waited.state.cursor,
            running: waited.state.running,
            pendingInput: waited.state.pendingInput,
            ...(loaded.historyTruncated ? { historyTruncated: true as const } : {}),
            omitUserRpcIds: [requestId],
          },
        );
        const delta = omitReadState(projection);

        return {
          ...envelope,
          delta,
        };
      }

      case 'dsh_session_wait': {
        const params = requireObject(rawParams, method) as unknown as SessionWaitParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const timeoutMs = clampInteger(params.timeoutMs, 60_000, 500, WAIT_TIMEOUT_MAX_MS);
        const ac = new AbortController();
        const signal = mergeAbortSignal(ac.signal, externalSignal);

        const waited = await ctx.sessionController.wait(
          {
            sessionId,
            timeoutMs,
            ...(params.afterSeq === undefined ? {} : { afterSeq: params.afterSeq }),
          },
          signal,
        );

        const loaded = await loadAllEventsForRead(ctx, sessionId, undefined, undefined, signal);
        const events = loaded.events.filter((event) => event.seq <= waited.state.cursor);
        const pendingApprovals = await enrichPendingApprovals(
          ctx,
          gatewayPeer?.listPendingApprovals(sessionId) ?? [],
        );
        const pendingQuestions = [
          ...(gatewayPeer?.listPendingQuestions(sessionId) ?? []),
          ...(await collectContinuedQuestions(ctx, sessionId, signal)),
        ];
        const totalBudget = clampInteger(
          params.maxResponseChars,
          DEFAULT_RESPONSE_CHARS,
          1_000,
          MAX_RESPONSE_CHARS,
        );
        const envelope = {
          sessionId,
          reason: waited.reason,
          state: waited.state,
          ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
          ...(pendingQuestions.length > 0 ? { pendingQuestions } : {}),
        };
        const projection = projectSessionRead(
          events,
          {
            sessionId,
            ...(params.afterSeq === undefined ? { limitTurns: 3 } : { afterSeq: params.afterSeq }),
            detail: params.detail ?? 'digest',
            ...(params.maxItems === undefined ? {} : { maxItems: params.maxItems }),
            maxResponseChars: projectionBudgetForEnvelope(totalBudget, envelope),
          },
          {
            cursor: waited.state.cursor,
            running: waited.state.running,
            pendingInput: waited.state.pendingInput,
            ...(loaded.historyTruncated ? { historyTruncated: true as const } : {}),
          },
        );
        const delta = omitReadState(projection);

        return {
          ...envelope,
          delta,
        };
      }

      // ── 6. Pending Approvals, Questions & Plan Reviews ───────────────────
      case 'dsh_pending_list': {
        const params = (rawParams ?? {}) as PendingListParams;
        const approvals = await enrichPendingApprovals(
          ctx,
          gatewayPeer?.listPendingApprovals(params.sessionId) ?? [],
        );
        const liveQuestions = gatewayPeer?.listPendingQuestions(params.sessionId) ?? [];
        const continuedQuestions = await collectContinuedQuestions(ctx, params.sessionId);

        return {
          gatewayPeerConnected: gatewayPeer?.isConnected ?? false,
          approvals,
          questions: [...liveQuestions, ...continuedQuestions],
        };
      }

      case 'dsh_pending_respond': {
        const params = requireObject(rawParams, method) as unknown as PendingRespondParams;
        if (params.kind === 'approval') {
          if (!gatewayPeer) {
            throw new BridgeRpcError(
              'bridge/gateway-unavailable',
              'Gateway event peer is unavailable; cannot settle approvals.',
            );
          }
          const eventId = requireNonEmptyString(params.eventId, 'eventId');
          const outcome = params.outcome;
          if (!outcome || !APPROVAL_OUTCOMES.includes(outcome)) {
            throw new BridgeRpcError(
              'bridge/bad-params',
              `outcome must be one of: ${APPROVAL_OUTCOMES.join(', ')}`,
            );
          }
          return await gatewayPeer.respondApproval(eventId, outcome);
        }

        if (params.kind === 'question') {
          if (!Array.isArray(params.answers) || params.answers.length === 0) {
            throw new BridgeRpcError('bridge/bad-params', 'answers must be a non-empty array.');
          }
          if (params.eventId && gatewayPeer?.hasPendingEvent(params.eventId) === 'question') {
            return await gatewayPeer.respondQuestion(params.eventId, params.answers);
          }
          if (params.sessionId && params.callId) {
            const agent = await resolveLiveAgent(ctx, params.sessionId);
            const accepted = ctx.userQuestions.answer(agent, params.callId, {
              answers: params.answers,
            });
            return {
              settled: accepted,
              source: 'continued_projection',
              sessionId: params.sessionId,
              callId: params.callId,
            };
          }
          throw new BridgeRpcError(
            'question/not-found',
            'Provide a live eventId (for blocking questions/plan reviews) or sessionId + callId (for continued questions).',
          );
        }

        throw new BridgeRpcError('bridge/bad-params', 'kind must be "approval" or "question".');
      }

      // ── 7. Goals ─────────────────────────────────────────────────────────
      case 'dsh_goal_manage': {
        const params = requireObject(rawParams, method) as unknown as GoalManageParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const goals = getOptionalService<DshContext['goals']>(ctx, 'goals');
        if (!goals) {
          throw new BridgeRpcError('goals/unavailable', 'Goal service is not mounted in DSH.');
        }
        const agent = await resolveLiveAgent(ctx, sessionId);

        if (params.action === 'get') {
          return { sessionId, goal: goals.get(agent) ?? null };
        }
        if (params.action === 'create') {
          const objective = requireNonEmptyString(params.objective, 'objective');
          const view = goals.create(agent, {
            objective,
            ...(params.maxRounds === undefined ? {} : { maxRounds: params.maxRounds }),
          });
          return { sessionId, goal: view };
        }

        const current = goals.get(agent);
        if (!current) {
          throw new BridgeRpcError('goals/not-found', `Session "${sessionId}" has no active goal.`);
        }
        const ref = { id: current.id, revision: current.revision };

        switch (params.action) {
          case 'edit':
            return {
              sessionId,
              goal: goals.edit(agent, ref, {
                ...(params.objective === undefined ? {} : { objective: params.objective }),
                ...(params.maxRounds === undefined ? {} : { maxRounds: params.maxRounds }),
              }),
            };
          case 'pause':
            return { sessionId, goal: goals.pause(agent, ref) };
          case 'resume':
            return { sessionId, goal: goals.resume(agent, ref) };
          case 'complete':
            return { sessionId, goal: goals.complete(agent, ref) };
          case 'clear':
            return { sessionId, cleared: goals.clear(agent, ref) };
          default:
            throw new BridgeRpcError('bridge/bad-params', `Unsupported goal action "${String(params.action)}".`);
        }
      }

      // ── 8. Background Jobs ───────────────────────────────────────────────
      case 'dsh_job_manage': {
        const params = requireObject(rawParams, method) as unknown as JobManageParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const jobs = getOptionalService<DshContext['jobController']>(ctx, 'jobController');
        if (!jobs) {
          throw new BridgeRpcError('jobs/unavailable', 'Job controller is not mounted in DSH.');
        }

        if (params.action === 'list') {
          const ac = new AbortController();
          const signal = mergeAbortSignal(ac.signal, externalSignal);
          try {
            for await (const frame of jobs.list({ sessionId }, signal)) {
              if (frame.type === 'rows') {
                return { sessionId, count: frame.jobs.length, jobs: frame.jobs };
              }
            }
            return { sessionId, count: 0, jobs: [] };
          } finally {
            ac.abort();
          }
        }

        if (params.action === 'kill') {
          const jobId = requireNonEmptyString(params.jobId, 'jobId');
          return { sessionId, jobId, ...jobs.kill({ sessionId, jobId }) };
        }

        if (params.action === 'read_output') {
          const jobId = requireNonEmptyString(params.jobId, 'jobId');
          const maxBytes = clampInteger(params.maxBytes, 12_000, 512, 262_144);
          const ac = new AbortController();
          const signal = mergeAbortSignal(ac.signal, externalSignal);
          // Bounded non-blocking drain window so running jobs return immediately with retained output.
          const drainTimer = setTimeout(() => ac.abort(), 600);
          let jobInfo: unknown;
          let nextOffset = params.fromOffset ?? 0;
          let lossy = false;
          let totalBytes = 0;
          let outputTruncated = false;
          const parts: string[] = [];

          try {
            for await (const frame of jobs.follow(
              {
                sessionId,
                jobId,
                ...(params.fromOffset === undefined ? {} : { from: params.fromOffset }),
              },
              signal,
            )) {
              if (frame.type === 'opened') {
                jobInfo = frame.job;
                nextOffset = frame.from;
              } else if (frame.type === 'output') {
                const frameStart = nextOffset;
                let acceptedBytes = 0;
                if (frame.lossy) lossy = true;
                for (const ch of frame.chunks) {
                  const s = ch.text ?? ch.data ?? '';
                  if (s.length > 0) {
                    const chunkBytes = Buffer.from(s, 'utf8');
                    const remaining = maxBytes - totalBytes;
                    if (chunkBytes.length > remaining) {
                      let safeEnd = Math.max(0, remaining);
                      while (safeEnd > 0 && (chunkBytes[safeEnd]! & 0xc0) === 0x80) safeEnd -= 1;
                      if (safeEnd > 0) {
                        parts.push(chunkBytes.subarray(0, safeEnd).toString('utf8'));
                        acceptedBytes += safeEnd;
                        totalBytes += safeEnd;
                      }
                      outputTruncated = true;
                      break;
                    }
                    parts.push(s);
                    acceptedBytes += chunkBytes.length;
                    totalBytes += chunkBytes.length;
                  }
                }
                if (outputTruncated) {
                  nextOffset = frameStart + acceptedBytes;
                  break;
                }
                nextOffset = frame.next;
                if (totalBytes >= maxBytes) break;
              } else if (frame.type === 'status') {
                jobInfo = frame.job;
                break;
              }
            }
          } catch {
            // Abort after bounded drain window is expected for still-running jobs.
          } finally {
            clearTimeout(drainTimer);
            ac.abort();
          }

          return {
            sessionId,
            jobId,
            job: jobInfo ?? null,
            nextOffset,
            lossy,
            ...(outputTruncated ? { truncated: true } : {}),
            output: parts.join(''),
          };
        }

        throw new BridgeRpcError('bridge/bad-params', `Unsupported job action "${String(params.action)}".`);
      }

      // ── 9. Direct Controlled Tool / Slash Command Invoke (No Transcript Pollution) ──
      case 'dsh_invoke': {
        const params = requireObject(rawParams, method) as unknown as InvokeParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 60_000, 1_000), 300_000);
        const maxChars = clampInteger(params.maxChars, 12_000, 500, MAX_RESPONSE_CHARS);
        const ac = new AbortController();
        const signal = mergeAbortSignal(ac.signal, externalSignal);
        const timer = setTimeout(() => ac.abort(new Error(`dsh_invoke timed out after ${timeoutMs}ms`)), timeoutMs);

        try {
          const agent = await resolveLiveAgent(ctx, sessionId);

          if (params.kind === 'tool') {
            const toolName = requireNonEmptyString(params.toolName, 'toolName');
            if (isToolBlockedForDirectInvoke(toolName)) {
              throw new BridgeRpcError(
                'security/tool-blocked',
                `Direct invocation of restricted tool "${toolName}" is prohibited.`,
              );
            }
            const visible = ctx.tools.getAll(agent).some((t) => t.name === toolName);
            if (!visible) {
              throw new BridgeRpcError(
                'tool/not-found',
                `Tool "${toolName}" is not available in session "${sessionId}". Call dsh_catalog(scope="tools", sessionId="${sessionId}") to inspect available tools.`,
              );
            }

            const callId = `agy-invoke:${randomUUID()}`;
            if (options.directInvokeGuard) {
              const rawDenial = options.directInvokeGuard({
                callId,
                name: toolName,
                arguments: params.arguments ?? {},
                agent,
              });
              if (rawDenial !== undefined) {
                const denial =
                  typeof rawDenial === 'string'
                    ? {
                        reason: rawDenial,
                        info: {
                          name: 'BridgeSecurityGuardError',
                          code: 'BRIDGE_GUARD_DENIED',
                          reason: rawDenial,
                        },
                      }
                    : rawDenial;
                return boundInvokePayload({
                  kind: 'tool',
                  sessionId,
                  toolName,
                  callId,
                  loggedToTranscript: false,
                  isError: true,
                  content: [{ type: 'text', text: `Error: ${denial.reason}` }],
                  error: {
                    message: denial.reason,
                    ...(denial.info === undefined ? {} : { info: denial.info }),
                  },
                }, maxChars);
              }
            }
            // Deliberately omits `log` so direct tool calls do NOT pollute conversation history,
            // while still running inside the session's agent scope and bridge direct-invoke guard.
            const batch = await ctx.tools.execute({
              calls: [
                {
                  type: 'tool-call',
                  id: callId,
                  name: toolName,
                  arguments: JSON.stringify(params.arguments ?? {}),
                },
              ],
              agent,
              signal,
            });
            const outcome = batch.results[0]?.result;
            return boundInvokePayload({
              kind: 'tool',
              sessionId,
              toolName,
              callId,
              loggedToTranscript: false,
              isError: outcome?.isError ?? true,
              content: outcome?.content ?? [],
              ...(outcome?.value === undefined ? {} : { value: outcome.value }),
              ...(outcome?.error === undefined ? {} : { error: outcome.error }),
              ...(outcome?.meta === undefined ? {} : { meta: outcome.meta }),
            }, maxChars);
          }

          if (params.kind === 'command') {
            const rawLine = requireNonEmptyString(params.commandLine, 'commandLine');
            const line = rawLine.startsWith('/') ? rawLine : `/${rawLine}`;
            const cmdName = line.slice(1).split(/\s+/)[0] ?? '';
            if (isCommandBlockedForDirectInvoke(cmdName)) {
              throw new BridgeRpcError(
                'security/command-blocked',
                `Slash command "/${cmdName}" is prohibited by auth/config/plugin-management policy.`,
              );
            }
            const executed = await ctx.commands.execute(agent, line, [], signal);
            if (!executed) {
              throw new BridgeRpcError(
                'command/not-found',
                `Slash command "${line}" did not match any registered command in session "${sessionId}".`,
              );
            }
            return boundInvokePayload({
              kind: 'command',
              sessionId,
              commandId: executed.commandId,
              result: executed.result,
            }, maxChars);
          }

          throw new BridgeRpcError('bridge/bad-params', 'kind must be "tool" or "command".');
        } finally {
          clearTimeout(timer);
        }
      }

      default:
        throw new BridgeRpcError('bridge/unknown-method', `Unknown bridge method "${String(method)}".`);
    }
  };
  return async (
    method: BridgeMethod,
    rawParams: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (signal?.aborted) throw cancelledHandlerError(method);
    try {
      const result = await dispatch(method, rawParams, signal);
      if (signal?.aborted) throw cancelledHandlerError(method);
      return result;
    } catch (error) {
      if (signal?.aborted) throw cancelledHandlerError(method);
      throw error;
    }
  };
}
