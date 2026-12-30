/**
 * Exact structural TypeScript interfaces matching @deepseek-ai/dsh v0.4.0-rc.2
 * (backward-compatible with v0.3.x) verified directly against the installed
 * package .d.ts files.
 *
 * Keeping structural types here avoids any runtime npm dependency on @deepseek-ai/*
 * so the plugin loads cleanly under both `dsh web --patch` and `dsh plugin add`.
 */

import type {
  ApprovalOutcome,
  ApprovalPolicy,
  SandboxMode,
  SubagentMode,
} from '../shared/types.ts';

export interface DshLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug?(...args: unknown[]): void;
}

export interface DshSessionEvent {
  readonly type: string;
  readonly seq: number;
  readonly time: number;
  readonly data: Record<string, unknown>;
  readonly ignorable?: true;
  readonly sourceEventSeqs?: unknown;
  readonly surfaceOp?: unknown;
}

/** Host-only outcome vocabulary; `unavailable` is never accepted from a client. */
export type DshApprovalOutcome = ApprovalOutcome;

/** Parent-owned `subagent/catalog` fact (rc.4 versions 0–3). */
export interface DshSubagentCatalogData {
  readonly version?: number;
  readonly childId: string;
  readonly childCreatedAt?: number;
  readonly name?: string;
  readonly label?: string;
  readonly mode: SubagentMode;
}

export interface DshSessionHeader {
  readonly version: number;
  readonly id: string;
  readonly createdAt: number;
  readonly cwd?: string;
  readonly parentSession?: string;
  readonly isSeeded: boolean;
  readonly origin?: 'subagent' | 'side' | 'rewind';
  readonly delegationDepth?: number;
  readonly agentPreset?: string;
}

export interface DshSession {
  readonly id: string;
  readonly seq: number;
  readonly header: DshSessionHeader;
  readEvents(fromSeq?: number, toSeqExclusive?: number): Promise<readonly DshSessionEvent[]>;
  append(type: string, data: Record<string, unknown>, opts?: unknown): DshSessionEvent;
}

export interface DshAgent {
  readonly id: string;
  readonly session: DshSession;
  readonly status: 'idle' | 'running';
  readonly ctx: DshContext;
  readonly model: {
    current(): { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined;
    select(selection: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }): void;
  };
  cancel(cause: { readonly kind: 'user' }, options?: { readonly keepInbox?: boolean }): void;
  whenIdle(): Promise<void>;
}

export interface DshSessionSummary {
  readonly agentAvailable: boolean;
  readonly formatStatus?: 'current' | 'migration-required';
  readonly sessionId: string;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly blank: boolean;
  readonly parentSessionId?: string;
  readonly origin?: string;
  readonly cwd?: string;
  readonly projections?: {
    readonly kind: 'cached' | 'sequenced';
    readonly asOfSeq: number;
    readonly values: Record<string, unknown>;
  };
}

export interface DshSessionState {
  readonly cursor: number;
  readonly active: boolean;
  readonly running: boolean;
  readonly queue:
    | readonly {
        readonly id: string;
        readonly placement: 'queued' | 'steering' | 'context';
        readonly rpcId?: string;
        readonly content: readonly unknown[];
      }[]
    | null;
  readonly pendingInput: readonly ('approval' | 'question' | 'other')[];
}

export interface DshSessionEventsPage {
  readonly cursor: number;
  readonly hasMore: boolean;
  readonly records: readonly {
    readonly type: 'event';
    readonly event: DshSessionEvent;
  }[];
}

export interface DshSessionSearchItem {
  readonly sessionId: string;
  readonly title?: string;
  readonly field?: string;
  readonly snippet: string;
  readonly highlights?: readonly unknown[];
}

export interface DshSessionSearchStreamRequest {
  readonly query: string;
  readonly archived?: 'exclude' | 'include' | 'only';
  readonly expanded?: boolean;
  readonly seen?: readonly string[];
  readonly continuation?: boolean;
}

export type DshSessionSearchFrame =
  | { readonly type: 'matches'; readonly items: readonly DshSessionSearchItem[] }
  | {
      readonly type: 'done';
      readonly hasMore: boolean;
      readonly available: boolean;
      readonly complete: boolean;
      readonly progress?: { readonly state: 'indexing' | 'settled' | 'failed' };
    };

export type DshForkCut =
  | { readonly kind: 'exact'; readonly seq: number }
  | { readonly kind: 'latest-completed-turn' }
  | { readonly kind: 'latest-started' };

export interface DshForkPlan {
  readonly cut: DshForkCut;
  readonly meta?: {
    readonly origin?: 'side' | 'rewind';
    readonly parentSession?: string;
  };
}

export interface DshSessionController {
  resolveAgent(sessionId: string): Promise<{ readonly agent: DshAgent } | { readonly error: Error & { readonly code?: string } }>;
  list(request: { readonly cursor?: string }, signal: AbortSignal): Promise<{ readonly items: readonly DshSessionSummary[] }>;
  search?(request: { readonly query: string }, signal: AbortSignal): Promise<{ readonly items: readonly { readonly sessionId: string; readonly snippet: string }[]; readonly hasMore: boolean }>;
  searchStream?(request: DshSessionSearchStreamRequest, signal: AbortSignal): AsyncIterable<DshSessionSearchFrame>;
  create(request: {
    readonly workspaceId?: string;
    readonly cwd?: string;
    readonly sessionId?: string;
    readonly agentPreset?: string;
  }): Promise<{ readonly sessionId: string; readonly agentPreset?: string }>;
  selectModel(request: {
    readonly sessionId: string;
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
  }): Promise<{ readonly selected: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } }>;
  rename(request: { readonly sessionId: string; readonly title: string }): Promise<{ readonly title: string; readonly seq: number }>;
  fork(request: {
    readonly sessionId: string;
    readonly atSeq?: number;
    readonly allowMigration?: boolean;
    readonly origin?: 'side';
  }): Promise<{ readonly sessionId: string }>;
  forkSession?(
    sessionId: string,
    plan: (source: unknown) => DshForkPlan | Promise<DshForkPlan>,
  ): Promise<{ readonly sessionId: string }>;
  prompt(
    request: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly mode: 'queue' | 'steer';
      readonly content: readonly { readonly type: 'text'; readonly text: string }[];
    },
    signal: AbortSignal,
  ): Promise<{ readonly accepted: true }>;
  updateQueue(request: {
    readonly sessionId: string;
    readonly itemId: string;
    readonly action:
      | { readonly kind: 'edit'; readonly content: readonly { readonly type: 'text'; readonly text: string }[] }
      | { readonly kind: 'remove' }
      | { readonly kind: 'steer' };
  }): Promise<{ readonly accepted: true }>;
  resumeQueue?(request: { readonly sessionId: string }): Promise<{ readonly accepted: true }>;
  cancel(request: { readonly sessionId: string }): { readonly accepted: true };
  events(
    request: {
      readonly address:
        | { readonly kind: 'session'; readonly sessionId: string }
        | {
            readonly kind: 'subagent';
            readonly parentSessionId: string;
            readonly childSessionId: string;
            readonly mode: 'one-shot' | 'continuable' | 'unknown';
          };
      readonly throughSeq?: number;
      readonly beforeSeq?: number;
      readonly maxMessages?: number;
    },
    signal: AbortSignal,
  ): Promise<DshSessionEventsPage>;
  state(request: { readonly sessionId: string }, signal: AbortSignal): Promise<DshSessionState>;
  wait(
    request: {
      readonly sessionId: string;
      readonly timeoutMs?: number;
      readonly afterSeq?: number;
      readonly maxMessages?: number;
    },
    signal: AbortSignal,
  ): Promise<{
    readonly reason: 'idle' | 'input-required' | 'timeout';
    readonly state: DshSessionState;
    readonly output: {
      readonly records: readonly { readonly type: 'event'; readonly event: DshSessionEvent }[];
      readonly truncated: boolean;
    };
  }>;
  projections(
    request: { readonly sessionId: string },
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: 'sequenced'; readonly asOfSeq: number; readonly values: Record<string, unknown> }
    | { readonly kind: 'migration-required'; readonly values: Record<string, unknown> }
    | null
  >;
}

export interface DshEnvironmentResource {
  readonly kind: 'dir';
  readonly path: string;
}

export interface DshEnvironmentView {
  readonly environmentId: string;
  readonly resources: readonly DshEnvironmentResource[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DshWorkspaceView {
  readonly workspaceId: string;
  readonly defaultEnvironmentId?: string;
  readonly path: string;
  readonly title: string;
  readonly sessionIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DshWorkspaceBaseline {
  readonly items: readonly DshWorkspaceView[];
  readonly environments?: readonly DshEnvironmentView[];
  readonly archivedSessionIds: readonly string[];
  readonly pinnedSessionIds: readonly string[];
}

export interface DshWorkspaceController {
  create(request: { readonly path: string }): Promise<{ readonly workspace: DshWorkspaceView; readonly created: boolean }>;
  rename(request: { readonly workspaceId: string; readonly title: string }): Promise<{ readonly workspace: DshWorkspaceView }>;
  updateEnvironment?(request: {
    readonly environmentId: string;
    readonly resources: readonly DshEnvironmentResource[];
  }): Promise<{ readonly environment: DshEnvironmentView }>;
  checkResources?(request: {
    readonly resources: readonly DshEnvironmentResource[];
  }): Promise<{ readonly unavailable: readonly DshEnvironmentResource[] }>;
  delete(request: { readonly workspaceId: string }): Promise<{ readonly deleted: true }>;
  insertBefore(request: { readonly workspaceId: string; readonly beforeWorkspaceId?: string }): Promise<{ readonly workspaceIds: readonly string[] }>;
  insertSessionBefore(request: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly beforeSessionId?: string;
  }): Promise<{ readonly workspace: DshWorkspaceView }>;
  archiveSession(request: { readonly sessionId: string; readonly stopActivity?: boolean }): Promise<{ readonly archivedSessionIds: readonly string[] }>;
  unarchiveSession(request: { readonly sessionId: string }): Promise<{ readonly archivedSessionIds: readonly string[] }>;
  archiveAllSessions(request: { readonly workspaceId: string }): Promise<{
    readonly archivedSessionIds: readonly string[];
    readonly newlyArchivedSessionIds: readonly string[];
  }>;
  pinSession(request: { readonly sessionId: string }): Promise<{ readonly pinnedSessionIds: readonly string[] }>;
  unpinSession(request: { readonly sessionId: string }): Promise<{ readonly pinnedSessionIds: readonly string[] }>;
  follow(signal: AbortSignal): AsyncIterable<{ readonly type: string; readonly value?: DshWorkspaceBaseline }>;
}

export interface DshPermissionPresets {
  readonly names: readonly string[];
  readonly defaultPreset: string;
  catalog(): {
    readonly options: readonly { readonly value: string; readonly name: string; readonly description?: string }[];
    readonly defaultOptions: readonly { readonly value: string; readonly name: string; readonly description?: string }[];
    readonly defaultPreset: string;
  };
  current(session: DshSession): string;
  set(session: DshSession, name: string): void;
  setPreset(request: { readonly sessionId: string; readonly preset: string }): { readonly currentValue: string };
}

export interface DshApprovalService {
  readonly config?: { readonly policy?: ApprovalPolicy };
  setPolicy(agent: DshAgent, policy: ApprovalPolicy): void;
  overrideOf(session: DshSession): ApprovalPolicy | undefined;
}

export interface DshSandboxPolicyService {
  readonly defaultMode: SandboxMode;
  resolve(request?: { readonly session?: DshSession; readonly mode?: SandboxMode }): {
    readonly mode: SandboxMode;
    readonly workspaceRoot: string;
  };
  overrideOf(session: DshSession): SandboxMode | undefined;
}

export interface DshUserQuestionService {
  answer(
    agent: DshAgent,
    callId: string,
    answer: {
      readonly answers: readonly {
        readonly id: string;
        readonly selected: readonly string[];
        readonly custom?: string;
      }[];
    },
  ): boolean;
}

export interface DshToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface DshToolExecution {
  readonly callId: string;
  readonly name: string;
  readonly arguments: unknown;
  readonly agent?: DshAgent;
}

export interface DshToolGuardDenial {
  readonly reason: string;
  readonly info?: {
    readonly name: string;
    readonly code: string;
    readonly reason?: string;
  };
}

export type DshToolGuard = (execution: Readonly<DshToolExecution>) => string | DshToolGuardDenial | undefined;

export interface DshToolsService {
  get(name: string, scope?: unknown): DshToolDefinition | undefined;
  getAll(scope?: unknown): readonly DshToolDefinition[];
  execute(input: {
    readonly calls: readonly {
      readonly type: 'tool-call';
      readonly id: string;
      readonly name: string;
      readonly arguments: string;
    }[];
    readonly signal: AbortSignal;
    readonly agent?: DshAgent;
  }): Promise<{
    readonly results: readonly {
      readonly callId: string;
      readonly result: {
        readonly isError: boolean;
        readonly content: readonly unknown[];
        readonly value?: unknown;
        readonly error?: { readonly message: string; readonly info?: { readonly name: string; readonly code: string; readonly reason?: string } };
        readonly meta?: unknown;
      };
    }[];
  }>;
  guard(guard: DshToolGuard): () => void;
  register?(tool: unknown): unknown;
}

export interface DshCommandsService {
  list(agent: DshAgent): readonly {
    readonly definitionId?: string;
    readonly name: string;
    readonly description: string;
    readonly input?: { readonly hint: string; readonly attachments?: boolean };
  }[];
  execute(
    agent: DshAgent,
    line: string,
    submittedAttachments: readonly unknown[],
    signal: AbortSignal,
  ): Promise<
    | {
        readonly commandId: string;
        readonly result: { readonly kind: 'success' | 'error'; readonly text?: string; readonly sourceEventSeq?: number };
      }
    | undefined
  >;
}

export interface DshLlmService {
  listProviders(): readonly { readonly id: string; readonly name: string }[];
  listModels(provider: string): Promise<
    readonly {
      readonly provider: string;
      readonly id: string;
      readonly name: string;
      readonly description?: string;
      readonly inputModalities?: readonly string[];
    }[]
  >;
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly provider: string;
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly inputModalities?: readonly string[];
    readonly context?: { readonly contextWindow: number };
    readonly reasoning?: {
      readonly defaultEffort?: string;
      readonly efforts: readonly {
        readonly id: string;
        readonly name: string;
        readonly description?: string;
      }[];
    };
  }>;
}

export interface DshAgentPresetRegistry {
  readonly defaultId: string | undefined;
  list(): Promise<readonly { readonly id: string; readonly name?: string; readonly description?: string; readonly broken?: string }[]>;
  select(agent: DshAgent, agentPreset: string): Promise<string>;
  composedPreset(ctx: DshContext): string | undefined;
  serviceFor<T = unknown>(agent: { readonly ctx: DshContext }, name: string): T | undefined;
}

export interface DshPlanModeController {
  get(agent: DshAgent): { readonly active: boolean; readonly pending?: boolean };
  set(agent: DshAgent, active: boolean): 'committed' | 'queued' | 'cancelled' | 'noop';
}

export interface DshGoalService {
  get(agent: DshAgent): { readonly id: string; readonly revision: number; readonly phase: string; readonly objective: string; readonly maxRounds: number; readonly currentRound?: number } | undefined;
  create(agent: DshAgent, request: { readonly objective: string; readonly maxRounds?: number }): unknown;
  edit(agent: DshAgent, ref: { readonly id: string; readonly revision: number }, request: { readonly objective?: string; readonly maxRounds?: number }): unknown;
  pause(agent: DshAgent, ref: { readonly id: string; readonly revision: number }): unknown;
  resume(agent: DshAgent, ref: { readonly id: string; readonly revision: number }): unknown;
  complete(agent: DshAgent, ref: { readonly id: string; readonly revision: number }): unknown;
  clear(agent: DshAgent, ref: { readonly id: string; readonly revision: number }): unknown;
}

export interface DshJobController {
  list(request: { readonly sessionId: string }, signal: AbortSignal): AsyncIterable<{ readonly type: 'rows'; readonly jobs: readonly unknown[] }>;
  follow(
    request: { readonly sessionId?: string; readonly jobId: string; readonly from?: number },
    signal: AbortSignal,
  ): AsyncIterable<
    | { readonly type: 'opened'; readonly job: unknown; readonly from: number }
    | { readonly type: 'output'; readonly chunks: readonly { readonly data?: string; readonly text?: string; readonly stream?: string }[]; readonly next: number; readonly lossy?: true }
    | { readonly type: 'status'; readonly job: unknown }
  >;
  kill(request: { readonly sessionId: string; readonly jobId: string }): { readonly outcome: 'requested' | 'already-finished' };
}

export interface DshPluginInventoryService {
  list(): Promise<{
    readonly entries: readonly {
      readonly entryId: string;
      readonly moduleName: string;
      readonly enabled: boolean;
      readonly fiberPhase: string | null;
      readonly meta?: {
        readonly title?: string | { readonly en: string; readonly [locale: string]: string };
        readonly description?: string | { readonly en: string; readonly [locale: string]: string };
      };
    }[];
  }>;
}

export interface DshSessionSkillCatalog {
  list(
    request: { readonly sessionId: string },
    signal: AbortSignal,
  ): Promise<{
    readonly skills: readonly {
      readonly name: string;
      readonly description: string;
      readonly whenToUse?: string;
      readonly modelInvocable: boolean;
    }[];
  }>;
}

export interface DshPeerScope {
  readonly id?: string;
  readonly principal: { readonly kind: 'owner' };
  readonly signal: AbortSignal;
}

export interface DshTypertGateway {
  readonly wireStream: {
    open(
      endpoint: string,
      payload: unknown,
      uplink: AsyncIterable<unknown>,
      peer: DshPeerScope,
      signal: AbortSignal,
    ): Promise<AsyncIterable<unknown>>;
  };
  hasLiveClient(): boolean;
  getPendingRemoteEvents(): readonly { readonly event: string; readonly agentId: string }[];
}

export interface DshHostConnection {
  createPeer(options: { readonly principal: { readonly kind: 'owner' }; readonly interactions?: 'answer' | 'none' }): DshPeerScope;
  createSharedFetchHandler(channel: '/api'): {
    fetch(request: Request, peer: DshPeerScope): Promise<Response>;
  };
  admit?(request: unknown): unknown;
  requestRejection?(request: unknown): unknown;
}

export interface DshSessionsStore {
  get(id: string): DshSession | undefined;
}

export interface DshAgentsRegistry {
  get(id: string): DshAgent | undefined;
  list(): DshAgent[];
}

export interface DshContext {
  readonly logger: DshLogger;
  readonly sessionController: DshSessionController;
  readonly workspaceController: DshWorkspaceController;
  readonly sessions: DshSessionsStore;
  readonly agents: DshAgentsRegistry;
  readonly approval: DshApprovalService;
  readonly permissionPresets: DshPermissionPresets;
  readonly sandboxPolicy: DshSandboxPolicyService;
  readonly userQuestions: DshUserQuestionService;
  readonly tools: DshToolsService;
  readonly commands: DshCommandsService;
  readonly llm: DshLlmService;
  readonly agentPresets?: DshAgentPresetRegistry;
  readonly goals?: DshGoalService;
  readonly jobController?: DshJobController;
  readonly sessionSkillCatalog?: DshSessionSkillCatalog;
  readonly typertGateway?: DshTypertGateway;
  readonly connection?: DshHostConnection;
  effect(callback: () => void | (() => void | Promise<void>), label?: string): () => void;
  get<T = unknown>(serviceKey: string): T | undefined;
  inject?(
    deps: readonly string[],
    callback: (ctx: DshContext) => void | Promise<void>,
  ): unknown;
}

export type { ApprovalOutcome, ApprovalPolicy, SandboxMode };
