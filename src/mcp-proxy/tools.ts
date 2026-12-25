/**
 * Hand-crafted MCP Tool definitions and JSON Schemas for all 16 DSH tools.
 *
 * Designed specifically for low-noise human + Antigravity co-piloting on live
 * DeepSeek Harness (dsh v0.3.0-rc.4) Web UI sessions.
 */

import type { BridgeMethod } from '../shared/types.ts';

export interface McpToolDefinition {
  readonly name: Exclude<BridgeMethod, 'bridge_ping'>;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'dsh_catalog',
    description:
      'Read-only discovery of DSH models (safe metadata only, never credentials/URLs), agent presets, permission presets, installed plugins (read-only), or session-scoped tools, slash commands, and skills.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['scope'],
      properties: {
        scope: {
          type: 'string',
          enum: ['models', 'presets', 'permissions', 'plugins', 'tools', 'commands', 'skills'],
          description: 'Which read-only catalog to inspect.',
        },
        sessionId: {
          type: 'string',
          description: 'Session ID (required for commands/skills; optional for session-scoped tools).',
        },
      },
    },
  },
  {
    name: 'dsh_workspace_list',
    description:
      'List all DSH workspaces (paths, titles, session order), archived session IDs, and pinned session IDs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'dsh_workspace_manage',
    description:
      'Create, rename, delete, or reorder DSH workspaces, and archive, unarchive, pin, unpin, or reorder sessions within workspaces.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'create',
            'rename',
            'delete',
            'reorder',
            'archive_session',
            'unarchive_session',
            'archive_all_sessions',
            'pin_session',
            'unpin_session',
            'reorder_session',
          ],
        },
        path: { type: 'string', description: 'Absolute directory path (for action="create").' },
        workspaceId: { type: 'string', description: 'Target workspace ID.' },
        title: { type: 'string', description: 'New workspace title (for action="rename").' },
        beforeWorkspaceId: { type: 'string', description: 'Anchor workspace ID for reorder (omit to move to end).' },
        sessionId: { type: 'string', description: 'Target session ID for archive/pin/reorder_session.' },
        beforeSessionId: { type: 'string', description: 'Anchor session ID for reorder_session.' },
        stopActivity: {
          type: 'boolean',
          description: 'For archive_session: stop active turn/subagents/jobs instead of refusing.',
        },
      },
    },
  },
  {
    name: 'dsh_session_list',
    description:
      'List or full-text search DSH sessions without resuming cold agents. Returns titles, workspaces, running state, models, and permissions.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspaceId: { type: 'string', description: 'Filter to a single workspace ID.' },
        runningOnly: { type: 'boolean', description: 'Only return currently running sessions.' },
        includeArchived: { type: 'boolean', description: 'Include archived sessions (default false).' },
        query: { type: 'string', description: 'Optional full-text search query across session contents.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max sessions to return (default 50).' },
      },
    },
  },
  {
    name: 'dsh_session_create',
    description:
      'Create a new DSH session (immediately visible in Web UI), optionally assigning workspace/cwd, agent preset, title, model selection, and permission preset.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspaceId: { type: 'string', description: 'Workspace ID to join (mutually exclusive with cwd).' },
        cwd: { type: 'string', description: 'Working directory path (mutually exclusive with workspaceId).' },
        sessionId: { type: 'string', description: 'Optional explicit/reusable blank session ID.' },
        agentPreset: { type: 'string', description: 'Agent preset ID (e.g. standard, ptc, minimal, chat).' },
        title: { type: 'string', description: 'Optional initial title.' },
        model: {
          type: 'object',
          additionalProperties: false,
          required: ['provider', 'model'],
          properties: {
            provider: { type: 'string' },
            model: { type: 'string' },
            reasoningEffort: { type: 'string' },
          },
          description: 'Initial model selection from already-configured catalog (use dsh_catalog scope="models").',
        },
        permissionPreset: {
          type: 'string',
          description: 'Optional initial permission preset (e.g. read-only, workspace-write, danger-full-access).',
        },
      },
    },
  },
  {
    name: 'dsh_session_manage',
    description:
      'Manage a DSH session: rename, fork (at exact seq or latest turn), switch model/reasoningEffort, switch agent preset, freely change permission preset / sandboxMode / approvalPolicy, toggle plan mode, cancel active turn, or edit/remove/steer pending inbox items.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'action'],
      properties: {
        sessionId: { type: 'string' },
        action: {
          type: 'string',
          enum: [
            'rename',
            'fork',
            'select_model',
            'select_preset',
            'set_permission',
            'set_plan_mode',
            'cancel',
            'update_queue',
          ],
        },
        title: { type: 'string', description: 'For rename.' },
        atSeq: { type: 'integer', minimum: 0, description: 'Inclusive source seq for fork (omit for latest turn).' },
        origin: { type: 'string', enum: ['side'], description: 'Optional side-conversation classification for fork.' },
        provider: { type: 'string', description: 'Provider route ID for select_model.' },
        model: { type: 'string', description: 'Model ID for select_model.' },
        reasoningEffort: { type: 'string', description: 'Optional reasoning effort ID for select_model.' },
        agentPreset: { type: 'string', description: 'Preset ID for select_preset.' },
        permissionPreset: {
          type: 'string',
          description: 'Permission preset for set_permission (e.g. read-only, workspace-write, danger-full-access, auto).',
        },
        sandboxMode: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description: 'Granular sandbox mode override for set_permission.',
        },
        approvalPolicy: {
          type: 'string',
          enum: ['ask', 'never'],
          description: 'Granular approval policy override for set_permission.',
        },
        planMode: { type: 'boolean', description: 'Enable or disable plan mode for set_plan_mode.' },
        keepInbox: {
          type: 'boolean',
          description: 'For cancel: preserve queued inbox items (default true).',
        },
        itemId: { type: 'string', description: 'Queued inbox message ID for update_queue.' },
        queueAction: {
          type: 'string',
          enum: ['edit', 'remove', 'steer'],
          description: 'Queue mutation for update_queue.',
        },
        content: { type: 'string', description: 'Replacement text for update_queue with queueAction="edit".' },
      },
    },
  },
  {
    name: 'dsh_session_outline',
    description:
      'Ultra-compact bird\'s-eye view of a session: current status, cursor, model, permissions, plan mode, goal, stats, pending input/approvals count, queued inbox, and whole-log turn outline (turn, startSeq, prompt/response previews). Ideal before reading long sessions.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'dsh_session_read',
    description:
      'Web-UI-parity filtered conversation view for co-piloting on a shared live session. Shows all user/AGY/assistant messages with speaker attribution (human_web vs agy_mcp) while automatically collapsing tool calls, thinking blocks, and slash commands into compact single-line cards with stable itemIds. Use afterSeq for cheap incremental catch-up and dsh_session_inspect to expand specific cards on demand.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        subagentChildId: {
          type: 'string',
          description: 'Optional direct subagent child session ID (from a collapsed tool card childSessionId) to read its transcript.',
        },
        subagentMode: { type: 'string', enum: ['one-shot', 'continuable', 'unknown'] },
        afterSeq: {
          type: 'integer',
          minimum: -1,
          description: 'Exclusive lower seq cursor: return only items newer than this cursor (ideal for catching up on user Web UI messages).',
        },
        beforeSeq: { type: 'integer', minimum: 0, description: 'Exclusive upper seq cursor for backwards paging.' },
        fromTurn: { type: 'integer', minimum: 1, description: 'Inclusive start turn number.' },
        toTurn: { type: 'integer', minimum: 1, description: 'Inclusive end turn number.' },
        limitTurns: { type: 'integer', minimum: 1, maximum: 100, description: 'Max turns to return (default 20).' },
        detail: {
          type: 'string',
          enum: ['compact', 'text_only', 'with_thinking'],
          description: 'compact (default): UI-like collapsed tool/thinking cards; text_only: pure dialogue; with_thinking: expand reasoning inline while keeping tool calls collapsed.',
        },
        includeSystemInjections: {
          type: 'boolean',
          description: 'Include synthetic/injected system-origin user context messages (default false).',
        },
        maxTextChars: {
          type: 'integer',
          minimum: 500,
          maximum: 100000,
          description: 'Max characters per message text before truncating with a drill-down itemId (default 12000).',
        },
      },
    },
  },
  {
    name: 'dsh_session_inspect',
    description:
      'Surgical on-demand drill-down for collapsed cards from dsh_session_read. Expand one or more itemIds (call:<id>, think:<seq>:<idx>, msg:<seq>, cmd:<id>), search/filter across tool calls (by toolName, onlyErrors, or grep), or inspect an explicit seqRange — with char/line slicing and grepLines so huge outputs never overflow context.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        subagentChildId: { type: 'string' },
        subagentMode: { type: 'string', enum: ['one-shot', 'continuable', 'unknown'] },
        itemIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'One or more itemIds returned by dsh_session_read (e.g. ["call:tc_1", "think:42:0"]).',
        },
        seqRange: {
          type: 'object',
          additionalProperties: false,
          required: ['startSeq', 'endSeq'],
          properties: {
            startSeq: { type: 'integer', minimum: 0 },
            endSeq: { type: 'integer', minimum: 0 },
          },
        },
        filter: {
          type: 'object',
          additionalProperties: false,
          properties: {
            toolName: { type: 'string' },
            onlyErrors: { type: 'boolean' },
            grep: { type: 'string', description: 'Case-insensitive substring search across tool args & outputs.' },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
          },
        },
        section: {
          type: 'string',
          enum: ['both', 'args', 'result', 'meta'],
          description: 'Which section of a tool call to return (default "both").',
        },
        offsetChars: { type: 'integer', minimum: 0, description: 'Character offset into result/text payload.' },
        limitChars: { type: 'integer', minimum: 200, maximum: 60000, description: 'Character cap per payload (default 8000).' },
        headLines: { type: 'integer', minimum: 1, description: 'Return first N lines of payload.' },
        tailLines: { type: 'integer', minimum: 1, description: 'Return last N lines of payload.' },
        grepLines: { type: 'string', description: 'Filter lines inside inspected payload by case-insensitive substring.' },
      },
    },
  },
  {
    name: 'dsh_session_send',
    description:
      'Send a message into a live DSH session (visible immediately in Web UI; tagged as agy_mcp). Supports queue (next turn) or steer (mid-turn injection). Set wait=true to wait for completion or pending approval/question and receive the UI-filtered delta directly.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'text'],
      properties: {
        sessionId: { type: 'string' },
        text: { type: 'string', description: 'Message content to send.' },
        mode: { type: 'string', enum: ['queue', 'steer'], description: 'Delivery mode (default "queue").' },
        wait: { type: 'boolean', description: 'Wait until idle, input-required, or timeoutMs (default false).' },
        timeoutMs: { type: 'integer', minimum: 500, maximum: 300000, description: 'Wait timeout in ms (default 60000).' },
        detail: { type: 'string', enum: ['compact', 'text_only', 'with_thinking'] },
      },
    },
  },
  {
    name: 'dsh_session_wait',
    description:
      'Wait for a running DSH session (including turns initiated by the user in Web UI) to become idle, pause on input-required (approval/question), or reach timeoutMs, returning the UI-filtered delta transcript and any pending interactive prompts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        afterSeq: { type: 'integer', minimum: -1, description: 'Return delta items strictly after this seq.' },
        timeoutMs: { type: 'integer', minimum: 500, maximum: 300000, description: 'Timeout in ms (default 60000).' },
        detail: { type: 'string', enum: ['compact', 'text_only', 'with_thinking'] },
      },
    },
  },
  {
    name: 'dsh_pending_list',
    description:
      'List all currently pending approvals (enriched with tool call argument previews), blocking user questions / plan reviews, and continued timed questions across all sessions or one session.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'Optional session ID filter.' },
      },
    },
  },
  {
    name: 'dsh_pending_respond',
    description:
      'Atomically answer a pending tool approval or user question / plan review. Immediately dismisses the corresponding prompt card in Web UI.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: {
        kind: { type: 'string', enum: ['approval', 'question'] },
        eventId: { type: 'string', description: 'Live waterfall eventId from dsh_pending_list.' },
        sessionId: { type: 'string', description: 'Required for continued_projection questions.' },
        callId: { type: 'string', description: 'Required for continued_projection questions.' },
        outcome: {
          type: 'string',
          enum: ['allowed-once', 'rejected', 'cancelled'],
          description: 'Decision when kind="approval".',
        },
        answers: {
          type: 'array',
          description: 'Structured answers when kind="question".',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'selected'],
            properties: {
              id: { type: 'string' },
              selected: { type: 'array', items: { type: 'string' } },
              custom: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'dsh_goal_manage',
    description:
      'Inspect or manage the autonomous Goal on a DSH session (get, create, edit, pause, resume, complete, clear).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'action'],
      properties: {
        sessionId: { type: 'string' },
        action: { type: 'string', enum: ['get', 'create', 'edit', 'pause', 'resume', 'complete', 'clear'] },
        objective: { type: 'string', description: 'Goal objective (for create/edit).' },
        maxRounds: { type: 'integer', minimum: 1, description: 'Optional round cap (for create/edit).' },
      },
    },
  },
  {
    name: 'dsh_job_manage',
    description:
      'List background jobs visible to a session, read retained output from an offset, or kill a running background job.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'action'],
      properties: {
        sessionId: { type: 'string' },
        action: { type: 'string', enum: ['list', 'read_output', 'kill'] },
        jobId: { type: 'string', description: 'Target job ID (for read_output/kill).' },
        fromOffset: { type: 'integer', minimum: 0, description: 'Byte offset to resume reading from.' },
        maxBytes: { type: 'integer', minimum: 512, maximum: 262144, description: 'Max bytes to return (default 32768).' },
      },
    },
  },
  {
    name: 'dsh_invoke',
    description:
      'Directly invoke an already-installed DSH tool/plugin (or non-restricted slash command) within a session scope without polluting the conversation transcript. Runs through the full DSH tool pipeline and security guard. Plugin management, auth, and user-config tools/commands are blocked.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'kind'],
      properties: {
        sessionId: { type: 'string' },
        kind: { type: 'string', enum: ['tool', 'command'] },
        toolName: { type: 'string', description: 'Tool name from dsh_catalog(scope="tools").' },
        arguments: { type: 'object', description: 'JSON arguments for the tool.' },
        commandLine: { type: 'string', description: 'Slash command line (e.g. "/compact" or "/plan off").' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000, description: 'Execution timeout in ms (default 60000).' },
      },
    },
  },
];

export const ALLOWED_MCP_TOOL_NAMES = new Set<string>(MCP_TOOLS.map((t) => t.name));
