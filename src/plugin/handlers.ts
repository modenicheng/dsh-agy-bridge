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
import { BridgeRpcError } from '../shared/protocol.ts';
import type {
  ApprovalOutcome,
  ApprovalPolicy,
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
  SessionSendParams,
  SessionWaitParams,
  WorkspaceManageParams,
} from '../shared/types.ts';
import type {
  DshAgent,
  DshContext,
  DshPlanModeController,
  DshPluginInventoryService,
  DshSessionEvent,
  DshWorkspaceBaseline,
} from './dsh-types.ts';
import type { GatewayEventPeer } from './gateway-peer.ts';
import {
  isCommandBlockedForDirectInvoke,
  isToolBlockedForDirectInvoke,
} from './security-guard.ts';
import {
  AGY_REQUEST_ID_PREFIX,
  inspectSessionItems,
  projectSessionRead,
} from './transcript.ts';

const SANDBOX_MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access'];
const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ['ask', 'never'];
const APPROVAL_OUTCOMES: readonly ApprovalOutcome[] = ['allowed-once', 'rejected', 'cancelled'];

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

async function readWorkspaceBaseline(ctx: DshContext): Promise<DshWorkspaceBaseline> {
  const ac = new AbortController();
  try {
    for await (const frame of ctx.workspaceController.follow(ac.signal)) {
      if (frame.type === 'baseline' && frame.value) {
        return frame.value;
      }
    }
    return { items: [], archivedSessionIds: [], pinnedSessionIds: [] };
  } finally {
    ac.abort();
  }
}

async function loadAllEventsForRead(
  ctx: DshContext,
  sessionId: string,
  subagentChildId?: string,
  subagentMode: 'one-shot' | 'continuable' | 'unknown' = 'unknown',
): Promise<readonly DshSessionEvent[]> {
  // Fast path: if reading a live ordinary session, read directly from its in-memory event log.
  if (!subagentChildId) {
    const liveSession = ctx.sessions.get(sessionId);
    if (liveSession) {
      return await liveSession.readEvents(0);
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
  const collected: DshSessionEvent[] = [];
  let beforeSeq: number | undefined;
  let throughSeq: number | undefined;

  for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
    const page = await ctx.sessionController.events(
      {
        address,
        ...(throughSeq === undefined ? {} : { throughSeq }),
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: 200,
      },
      ac.signal,
    );
    if (throughSeq === undefined) throughSeq = page.cursor;
    const chunk = page.records.map((r) => r.event);
    if (chunk.length === 0) break;
    collected.unshift(...chunk);
    if (!page.hasMore) break;
    beforeSeq = chunk[0]!.seq;
    if (beforeSeq <= 0) break;
  }

  return collected;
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
): Promise<PendingQuestionItem[]> {
  const out: PendingQuestionItem[] = [];
  const targetSessionIds = sessionId
    ? [sessionId]
    : ctx.agents.list().map((a) => a.id);

  const ac = new AbortController();
  for (const sid of targetSessionIds) {
    const proj = await ctx.sessionController.projections({ sessionId: sid }, ac.signal).catch(() => null);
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

export function createBridgeHandlers(
  ctx: DshContext,
  gatewayPeerSource: GatewayEventPeer | (() => GatewayEventPeer | undefined) | undefined,
  dshHome: string,
): (method: BridgeMethod, params: unknown) => Promise<unknown> {
  const resolveGatewayPeer =
    typeof gatewayPeerSource === 'function' ? gatewayPeerSource : () => gatewayPeerSource;
  return async (method: BridgeMethod, rawParams: unknown): Promise<unknown> => {
    const gatewayPeer = resolveGatewayPeer();
    switch (method) {
      case 'bridge_ping': {
        return {
          ok: true,
          pid: process.pid,
          dshHome,
          gatewayPeerConnected: gatewayPeer?.isConnected ?? false,
          liveAgentsCount: ctx.agents.list().length,
          pendingApprovals: gatewayPeer?.listPendingApprovals().length ?? 0,
          pendingQuestions: gatewayPeer?.listPendingQuestions().length ?? 0,
        };
      }

      // ── 1. Read-Only Catalog (Zero Auth/Config Exposure) ─────────────────
      case 'dsh_catalog': {
        const params = requireObject(rawParams, method) as unknown as CatalogParams;
        const scope = requireNonEmptyString(params.scope, 'scope');
        const ac = new AbortController();

        switch (scope) {
          case 'models': {
            const providers = ctx.llm.listProviders();
            const models: SafeModelEntry[] = [];
            for (const provider of providers) {
              const listed = await ctx.llm.listModels(provider.id).catch(() => []);
              for (const m of listed) {
                const resolved = await ctx.llm
                  .resolveModelInfo(provider.id, m.id, ac.signal)
                  .catch(() => undefined);
                // Strict allowlist DTO: NEVER includes baseURL, apiKey, headers, or auth metadata.
                models.push({
                  provider: provider.id,
                  providerName: provider.name,
                  modelId: m.id,
                  name: m.name,
                  ...(m.description === undefined ? {} : { description: m.description }),
                  ...(m.inputModalities === undefined ? {} : { inputModalities: [...m.inputModalities] }),
                  ...(resolved?.context?.contextWindow === undefined
                    ? {}
                    : { contextWindow: resolved.context.contextWindow }),
                  ...(resolved?.reasoning?.defaultEffort === undefined
                    ? {}
                    : { defaultEffort: resolved.reasoning.defaultEffort }),
                  ...(resolved?.reasoning?.efforts === undefined
                    ? {}
                    : {
                        reasoningEfforts: resolved.reasoning.efforts.map((e) => ({
                          id: e.id,
                          name: e.name,
                          ...(e.description === undefined ? {} : { description: e.description }),
                        })),
                      }),
                });
              }
            }
            return { scope: 'models', count: models.length, models };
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
            const snap = await inventory.list();
            const plugins: SafePluginEntry[] = snap.entries.map((entry) => {
              const title = localizedText(entry.meta?.title);
              const description = localizedText(entry.meta?.description);
              return {
                entryId: entry.entryId,
                moduleName: entry.moduleName,
                enabled: entry.enabled,
                fiberPhase: entry.fiberPhase,
                ...(title === undefined ? {} : { title }),
                ...(description === undefined ? {} : { description }),
              };
            });
            return { scope: 'plugins', readOnly: true, count: plugins.length, plugins };
          }

          case 'tools': {
            const agent = params.sessionId
              ? await resolveLiveAgent(ctx, params.sessionId)
              : undefined;
            const rawTools = ctx.tools.getAll(agent);
            const tools: SafeToolEntry[] = rawTools
              .filter((t) => !isToolBlockedForDirectInvoke(t.name))
              .map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              }));
            return {
              scope: 'tools',
              ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
              count: tools.length,
              tools,
            };
          }

          case 'commands': {
            const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
            const agent = await resolveLiveAgent(ctx, sessionId);
            const cmds = ctx.commands
              .list(agent)
              .filter((c) => !isCommandBlockedForDirectInvoke(c.name))
              .map((c) => ({
                name: `/${c.name}`,
                description: c.description,
                ...(c.input === undefined ? {} : { inputHint: c.input.hint }),
              }));
            return { scope: 'commands', sessionId, count: cmds.length, commands: cmds };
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
            const res = await catalog.list({ sessionId }, ac.signal);
            return {
              scope: 'skills',
              sessionId,
              count: res.skills.length,
              skills: res.skills.map((s) => ({
                name: s.name,
                description: s.description,
                ...(s.whenToUse === undefined ? {} : { whenToUse: s.whenToUse }),
                modelInvocable: s.modelInvocable,
              })),
            };
          }

          default:
            throw new BridgeRpcError('bridge/bad-params', `Unsupported catalog scope "${scope}".`);
        }
      }

      // ── 2. Workspaces ────────────────────────────────────────────────────
      case 'dsh_workspace_list': {
        const baseline = await readWorkspaceBaseline(ctx);
        return {
          count: baseline.items.length,
          workspaces: baseline.items,
          archivedSessionIds: baseline.archivedSessionIds,
          pinnedSessionIds: baseline.pinnedSessionIds,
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
        const [listed, baseline] = await Promise.all([
          ctx.sessionController.list({}, ac.signal),
          readWorkspaceBaseline(ctx),
        ]);

        const archivedSet = new Set(baseline.archivedSessionIds);
        const pinnedSet = new Set(baseline.pinnedSessionIds);
        const sessionToWorkspace = new Map<string, { workspaceId: string; title: string }>();
        for (const ws of baseline.items) {
          for (const sid of ws.sessionIds) {
            sessionToWorkspace.set(sid, { workspaceId: ws.workspaceId, title: ws.title });
          }
        }

        let searchSnippets: Map<string, string> | undefined;
        if (params.query && params.query.trim().length > 0) {
          const searchRes = await ctx.sessionController.search(
            { query: params.query.trim() },
            ac.signal,
          );
          searchSnippets = new Map(searchRes.items.map((i) => [i.sessionId, i.snippet]));
        }

        const includeArchived = params.includeArchived ?? false;
        const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);

        const rows = listed.items
          .filter((item) => {
            if (!includeArchived && archivedSet.has(item.sessionId)) return false;
            if (params.runningOnly && !item.running) return false;
            if (params.workspaceId && sessionToWorkspace.get(item.sessionId)?.workspaceId !== params.workspaceId) {
              return false;
            }
            if (searchSnippets && !searchSnippets.has(item.sessionId)) return false;
            return true;
          })
          .slice(0, limit)
          .map((item) => {
            const ws = sessionToWorkspace.get(item.sessionId);
            const vals = item.projections?.values ?? {};
            return {
              sessionId: item.sessionId,
              title: typeof vals.title === 'string' ? vals.title : undefined,
              running: item.running,
              agentAvailable: item.agentAvailable,
              blank: item.blank,
              archived: archivedSet.has(item.sessionId),
              pinned: pinnedSet.has(item.sessionId),
              updatedAt: item.updatedAt,
              ...(item.cwd === undefined ? {} : { cwd: item.cwd }),
              ...(ws === undefined ? {} : { workspaceId: ws.workspaceId, workspaceTitle: ws.title }),
              ...(item.parentSessionId === undefined ? {} : { parentSessionId: item.parentSessionId }),
              ...(item.origin === undefined ? {} : { origin: item.origin }),
              ...(vals.modelSelection === undefined ? {} : { modelSelection: vals.modelSelection }),
              ...(vals.permissions === undefined ? {} : { permissions: vals.permissions }),
              ...(searchSnippets?.get(item.sessionId) === undefined
                ? {}
                : { searchSnippet: searchSnippets.get(item.sessionId) }),
            };
          });

        return { count: rows.length, sessions: rows };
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

          case 'fork':
            return await ctx.sessionController.fork({
              sessionId,
              ...(params.atSeq === undefined ? {} : { atSeq: params.atSeq }),
              ...(params.origin === undefined ? {} : { origin: params.origin }),
            });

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
        const [state, projections] = await Promise.all([
          ctx.sessionController.state({ sessionId }, ac.signal),
          ctx.sessionController.projections({ sessionId }, ac.signal),
        ]);

        const liveAgent = ctx.agents.get(sessionId);
        const liveSession = liveAgent?.session ?? ctx.sessions.get(sessionId);
        const vals = projections?.values ?? {};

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
          modelSelection: vals.modelSelection ?? liveAgent?.model.current() ?? null,
          permissions: livePermissions,
          planMode: planState ?? null,
          goal: goalState,
          stats: vals.sessionStats ?? null,
          queue: state.queue,
          pendingInput: state.pendingInput,
          pendingApprovalsCount: gatewayPeer?.listPendingApprovals(sessionId).length ?? 0,
          pendingQuestionsCount:
            (gatewayPeer?.listPendingQuestions(sessionId).length ?? 0) +
            (await collectContinuedQuestions(ctx, sessionId)).length,
          turnOutline: Array.isArray(vals.turnOutline) ? vals.turnOutline : [],
        };
      }

      case 'dsh_session_read': {
        const params = requireObject(rawParams, method) as unknown as SessionReadParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const ac = new AbortController();
        const [events, state] = await Promise.all([
          loadAllEventsForRead(ctx, sessionId, params.subagentChildId, params.subagentMode),
          ctx.sessionController.state({ sessionId }, ac.signal),
        ]);
        return projectSessionRead(events, params, {
          cursor: state.cursor,
          running: state.running,
          pendingInput: state.pendingInput,
        });
      }

      case 'dsh_session_inspect': {
        const params = requireObject(rawParams, method) as unknown as SessionInspectParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const events = await loadAllEventsForRead(
          ctx,
          sessionId,
          params.subagentChildId,
          params.subagentMode,
        );
        return inspectSessionItems(events, params);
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
        const beforeState = await ctx.sessionController.state({ sessionId }, ac.signal);
        const requestId = `${AGY_REQUEST_ID_PREFIX}${randomUUID()}`;

        await ctx.sessionController.prompt(
          {
            requestId,
            sessionId,
            mode,
            content: [{ type: 'text', text }],
          },
          ac.signal,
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

        const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 60_000, 500), 300_000);
        const waited = await ctx.sessionController.wait(
          { sessionId, timeoutMs, afterSeq: beforeState.cursor },
          ac.signal,
        );
        const events = await loadAllEventsForRead(ctx, sessionId);
        const delta = projectSessionRead(
          events,
          {
            sessionId,
            afterSeq: beforeState.cursor,
            detail: params.detail ?? 'compact',
          },
          {
            cursor: waited.state.cursor,
            running: waited.state.running,
            pendingInput: waited.state.pendingInput,
          },
        );
        const pendingApprovals = await enrichPendingApprovals(
          ctx,
          gatewayPeer?.listPendingApprovals(sessionId) ?? [],
        );
        const pendingQuestions = [
          ...(gatewayPeer?.listPendingQuestions(sessionId) ?? []),
          ...(await collectContinuedQuestions(ctx, sessionId)),
        ];

        return {
          accepted: true,
          sessionId,
          requestId,
          waitReason: waited.reason,
          state: waited.state,
          delta,
          ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
          ...(pendingQuestions.length > 0 ? { pendingQuestions } : {}),
        };
      }

      case 'dsh_session_wait': {
        const params = requireObject(rawParams, method) as unknown as SessionWaitParams;
        const sessionId = requireNonEmptyString(params.sessionId, 'sessionId');
        const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 60_000, 500), 300_000);
        const ac = new AbortController();

        const waited = await ctx.sessionController.wait(
          {
            sessionId,
            timeoutMs,
            ...(params.afterSeq === undefined ? {} : { afterSeq: params.afterSeq }),
          },
          ac.signal,
        );

        const events = await loadAllEventsForRead(ctx, sessionId);
        const delta = projectSessionRead(
          events,
          {
            sessionId,
            ...(params.afterSeq === undefined ? { limitTurns: 3 } : { afterSeq: params.afterSeq }),
            detail: params.detail ?? 'compact',
          },
          {
            cursor: waited.state.cursor,
            running: waited.state.running,
            pendingInput: waited.state.pendingInput,
          },
        );
        const pendingApprovals = await enrichPendingApprovals(
          ctx,
          gatewayPeer?.listPendingApprovals(sessionId) ?? [],
        );
        const pendingQuestions = [
          ...(gatewayPeer?.listPendingQuestions(sessionId) ?? []),
          ...(await collectContinuedQuestions(ctx, sessionId)),
        ];

        return {
          sessionId,
          reason: waited.reason,
          state: waited.state,
          delta,
          ...(pendingApprovals.length > 0 ? { pendingApprovals } : {}),
          ...(pendingQuestions.length > 0 ? { pendingQuestions } : {}),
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
          try {
            for await (const frame of jobs.list({ sessionId }, ac.signal)) {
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
          const maxBytes = Math.min(Math.max(params.maxBytes ?? 32_768, 512), 262_144);
          const ac = new AbortController();
          // Bounded non-blocking drain window so running jobs return immediately with retained output.
          const drainTimer = setTimeout(() => ac.abort(), 600);
          let jobInfo: unknown;
          let nextOffset = params.fromOffset ?? 0;
          let lossy = false;
          let totalBytes = 0;
          const parts: string[] = [];

          try {
            for await (const frame of jobs.follow(
              {
                sessionId,
                jobId,
                ...(params.fromOffset === undefined ? {} : { from: params.fromOffset }),
              },
              ac.signal,
            )) {
              if (frame.type === 'opened') {
                jobInfo = frame.job;
                nextOffset = frame.from;
              } else if (frame.type === 'output') {
                nextOffset = frame.next;
                if (frame.lossy) lossy = true;
                for (const ch of frame.chunks) {
                  const s = ch.text ?? ch.data ?? '';
                  if (s.length > 0) {
                    parts.push(s);
                    totalBytes += Buffer.byteLength(s, 'utf8');
                  }
                }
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
        const ac = new AbortController();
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
            // Deliberately omits `log` so direct tool calls do NOT pollute conversation history,
            // while still running inside the session's agent scope and full Monotonic Guard pipeline.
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
              signal: ac.signal,
            });
            const outcome = batch.results[0]?.result;
            return {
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
            };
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
            const executed = await ctx.commands.execute(agent, line, [], ac.signal);
            if (!executed) {
              throw new BridgeRpcError(
                'command/not-found',
                `Slash command "${line}" did not match any registered command in session "${sessionId}".`,
              );
            }
            return {
              kind: 'command',
              sessionId,
              commandId: executed.commandId,
              result: executed.result,
            };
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
}
