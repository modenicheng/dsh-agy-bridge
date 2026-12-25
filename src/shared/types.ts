/**
 * Shared RPC method names and strict request/response contracts between
 * the in-process DSH Cordis plugin and the stdio MCP proxy.
 */

export type BridgeMethod =
  | 'bridge_ping'
  | 'dsh_catalog'
  | 'dsh_workspace_list'
  | 'dsh_workspace_manage'
  | 'dsh_session_list'
  | 'dsh_session_create'
  | 'dsh_session_manage'
  | 'dsh_session_outline'
  | 'dsh_session_read'
  | 'dsh_session_inspect'
  | 'dsh_session_send'
  | 'dsh_session_wait'
  | 'dsh_pending_list'
  | 'dsh_pending_respond'
  | 'dsh_goal_manage'
  | 'dsh_job_manage'
  | 'dsh_invoke';

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type ApprovalPolicy = 'ask' | 'never';
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled';

// ── Catalog (Strictly Read-Only, Auth/Config-Free) ──────────────────────────

export type CatalogScope =
  | 'models'
  | 'presets'
  | 'permissions'
  | 'plugins'
  | 'tools'
  | 'commands'
  | 'skills';

export interface CatalogParams {
  readonly scope: CatalogScope;
  readonly sessionId?: string;
}

export interface SafeModelEntry {
  readonly provider: string;
  readonly providerName: string;
  readonly modelId: string;
  readonly name: string;
  readonly description?: string;
  readonly inputModalities?: readonly string[];
  readonly contextWindow?: number;
  readonly defaultEffort?: string;
  readonly reasoningEfforts?: readonly {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
  }[];
}

export interface SafePluginEntry {
  readonly entryId: string;
  readonly moduleName: string;
  readonly enabled: boolean;
  readonly fiberPhase: string | null;
  readonly title?: string;
  readonly description?: string;
}

export interface SafeToolEntry {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

// ── Workspaces ──────────────────────────────────────────────────────────────

export interface WorkspaceManageParams {
  readonly action:
    | 'create'
    | 'rename'
    | 'delete'
    | 'reorder'
    | 'archive_session'
    | 'unarchive_session'
    | 'archive_all_sessions'
    | 'pin_session'
    | 'unpin_session'
    | 'reorder_session';
  readonly path?: string;
  readonly workspaceId?: string;
  readonly title?: string;
  readonly beforeWorkspaceId?: string;
  readonly sessionId?: string;
  readonly beforeSessionId?: string;
  readonly stopActivity?: boolean;
}

// ── Sessions ────────────────────────────────────────────────────────────────

export interface SessionListParams {
  readonly workspaceId?: string;
  readonly runningOnly?: boolean;
  readonly includeArchived?: boolean;
  readonly query?: string;
  readonly limit?: number;
}

export interface SessionCreateParams {
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly agentPreset?: string;
  readonly title?: string;
  readonly model?: {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
  };
  readonly permissionPreset?: string;
}

export interface SessionManageParams {
  readonly sessionId: string;
  readonly action:
    | 'rename'
    | 'fork'
    | 'select_model'
    | 'select_preset'
    | 'set_permission'
    | 'set_plan_mode'
    | 'cancel'
    | 'update_queue';
  readonly title?: string;
  readonly atSeq?: number;
  readonly origin?: 'side';
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly agentPreset?: string;
  readonly permissionPreset?: string;
  readonly sandboxMode?: SandboxMode;
  readonly approvalPolicy?: ApprovalPolicy;
  readonly planMode?: boolean;
  readonly keepInbox?: boolean;
  readonly itemId?: string;
  readonly queueAction?: 'edit' | 'remove' | 'steer';
  readonly content?: string;
}

// ── UI-Parity Reading & On-Demand Inspection ────────────────────────────────

export interface SessionOutlineParams {
  readonly sessionId: string;
}

export type TranscriptDetailLevel = 'compact' | 'text_only' | 'with_thinking';

export interface SessionReadParams {
  readonly sessionId: string;
  readonly subagentChildId?: string;
  readonly subagentMode?: 'one-shot' | 'continuable' | 'unknown';
  /** Exclusive lower seq cursor for incremental catch-up. */
  readonly afterSeq?: number;
  /** Exclusive upper seq cursor for backwards paging. */
  readonly beforeSeq?: number;
  /** Inclusive lower turn number filter. */
  readonly fromTurn?: number;
  /** Inclusive upper turn number filter. */
  readonly toTurn?: number;
  /** Max turns to return (default 20, max 100). */
  readonly limitTurns?: number;
  /** Presentation detail level (default 'compact'). */
  readonly detail?: TranscriptDetailLevel;
  /** Include synthetic/injected user-role context messages (default false). */
  readonly includeSystemInjections?: boolean;
  /** Truncate very large assistant/user prose blocks with drill-down itemId (default 12000). */
  readonly maxTextChars?: number;
}

export type SpeakerKind =
  | 'human_web'
  | 'agy_mcp'
  | 'subagent_relay'
  | 'user_question_reply'
  | 'system_injected'
  | 'retry';

export type TranscriptItem =
  | {
      readonly kind: 'user';
      readonly itemId: string;
      readonly seq: number;
      readonly time: number;
      readonly speaker: SpeakerKind;
      readonly text: string;
      readonly truncated?: true;
      readonly totalChars?: number;
      readonly attachments?: readonly { readonly type: 'image' | 'file'; readonly name?: string }[];
    }
  | {
      readonly kind: 'assistant';
      readonly itemId: string;
      readonly seq: number;
      readonly time: number;
      readonly text: string;
      readonly truncated?: true;
      readonly totalChars?: number;
      readonly interrupted?: true;
    }
  | {
      readonly kind: 'thinking';
      readonly itemId: string;
      readonly seq: number;
      readonly chars: number;
      readonly preview: string;
      readonly text?: string;
    }
  | {
      readonly kind: 'tool';
      readonly itemId: string;
      readonly callId: string;
      readonly seq: number;
      readonly resultSeq?: number;
      readonly name: string;
      readonly summary: string;
      readonly status: 'pending' | 'ok' | 'error';
      readonly durationMs?: number;
      readonly resultChars?: number;
      readonly errorCode?: string;
      readonly errorPreview?: string;
      readonly approval?: string;
      readonly hasMeta?: boolean;
      readonly childSessionId?: string;
    }
  | {
      readonly kind: 'command';
      readonly itemId: string;
      readonly commandId: string;
      readonly seq: number;
      readonly doneSeq?: number;
      readonly name: string;
      readonly args?: string;
      readonly status: 'running' | 'success' | 'error';
      readonly summary?: string;
    }
  | {
      readonly kind: 'notice';
      readonly seq: number;
      readonly time: number;
      readonly eventType: string;
      readonly summary: string;
    };

export interface TranscriptTurn {
  readonly turn: number;
  readonly startSeq: number;
  readonly endSeq?: number;
  readonly status: string;
  readonly items: readonly TranscriptItem[];
}

export interface SessionReadResult {
  readonly sessionId: string;
  readonly subagentChildId?: string;
  readonly cursor: number;
  readonly running: boolean;
  readonly pendingInput: readonly string[];
  readonly totalTurns: number;
  readonly returnedRange: {
    readonly oldestSeq: number | null;
    readonly newestSeq: number | null;
  };
  readonly hasMoreBefore: boolean;
  readonly turns: readonly TranscriptTurn[];
  /** Events outside any turn (e.g. slash commands or switches while idle). */
  readonly standaloneItems?: readonly TranscriptItem[];
}

export interface SessionInspectParams {
  readonly sessionId: string;
  readonly subagentChildId?: string;
  readonly subagentMode?: 'one-shot' | 'continuable' | 'unknown';
  /** One or more itemIds from dsh_session_read (call:<id>, think:<seq>:<idx>, msg:<seq>, cmd:<id>). */
  readonly itemIds?: readonly string[];
  /** Explicit inclusive event sequence range to inspect. */
  readonly seqRange?: {
    readonly startSeq: number;
    readonly endSeq: number;
  };
  /** Search/filter across collapsed tool calls and events. */
  readonly filter?: {
    readonly toolName?: string;
    readonly onlyErrors?: boolean;
    readonly grep?: string;
    readonly limit?: number;
  };
  /** Which section of a tool call to return (default 'both'). */
  readonly section?: 'args' | 'result' | 'meta' | 'both';
  /** Character offset inside large text/result payloads (default 0). */
  readonly offsetChars?: number;
  /** Maximum characters per inspected payload (default 8000, max 60000). */
  readonly limitChars?: number;
  /** Return first N lines of result text (mutually exclusive with offsetChars). */
  readonly headLines?: number;
  /** Return last N lines of result text. */
  readonly tailLines?: number;
  /** Filter lines matching case-insensitive substring inside each inspected payload. */
  readonly grepLines?: string;
}

// ── Sending & Waiting ───────────────────────────────────────────────────────

export interface SessionSendParams {
  readonly sessionId: string;
  readonly text: string;
  readonly mode?: 'queue' | 'steer';
  readonly wait?: boolean;
  readonly timeoutMs?: number;
  readonly detail?: TranscriptDetailLevel;
}

export interface SessionWaitParams {
  readonly sessionId: string;
  readonly afterSeq?: number;
  readonly timeoutMs?: number;
  readonly detail?: TranscriptDetailLevel;
}

// ── Pending Approvals & User Questions ──────────────────────────────────────

export interface PendingListParams {
  readonly sessionId?: string;
}

export interface PendingApprovalItem {
  readonly kind: 'approval';
  readonly eventId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly callId?: string;
  readonly reason?: string;
  readonly argumentsPreview?: string;
  readonly createdAt: number;
}

export interface PendingQuestionItem {
  readonly kind: 'question';
  readonly source: 'live_waterfall' | 'continued_projection';
  readonly eventId?: string;
  readonly callId?: string;
  readonly sessionId: string;
  readonly questions: readonly unknown[];
  readonly createdAt?: number;
}

export interface PendingRespondParams {
  readonly kind: 'approval' | 'question';
  readonly sessionId?: string;
  readonly eventId?: string;
  readonly callId?: string;
  readonly outcome?: ApprovalOutcome;
  readonly answers?: readonly {
    readonly id: string;
    readonly selected: readonly string[];
    readonly custom?: string;
  }[];
}

// ── Goals, Jobs & Direct Invoke ─────────────────────────────────────────────

export interface GoalManageParams {
  readonly sessionId: string;
  readonly action: 'get' | 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'clear';
  readonly objective?: string;
  readonly maxRounds?: number;
}

export interface JobManageParams {
  readonly sessionId: string;
  readonly action: 'list' | 'read_output' | 'kill';
  readonly jobId?: string;
  readonly fromOffset?: number;
  readonly maxBytes?: number;
}

export interface InvokeParams {
  readonly sessionId: string;
  readonly kind: 'tool' | 'command';
  /** Tool name (when kind='tool'). */
  readonly toolName?: string;
  /** Tool JSON arguments (when kind='tool'). */
  readonly arguments?: Record<string, unknown>;
  /** Full slash command line starting with '/' (when kind='command'). */
  readonly commandLine?: string;
  readonly timeoutMs?: number;
}
