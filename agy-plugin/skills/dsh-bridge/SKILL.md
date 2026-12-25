---
name: dsh-bridge
description: >-
  Co-pilot and orchestrate live DeepSeek Harness (dsh web) sessions from
  Antigravity via the dsh-agy-bridge MCP tools. Use when the user asks to
  inspect, create, steer, or collaborate with DSH sessions, delegate work to
  models configured in DSH, respond to DSH approvals/questions/plan reviews,
  switch DSH models or permissions, or invoke DSH tools without polluting chat
  history.
---

# DSH Live Collaboration Workflow (`dsh-agy-bridge`)

You have 16 `dsh_*` MCP tools backed by a local Windows Named Pipe into the
user's running `dsh web` process. Everything you do on a session is live-synced
with the user's DSH Web UI (`http://127.0.0.1:3080`).

## 1. Low-Token Session Reading (Always Follow This Ladder)

Avoid dumping full logs when inspecting existing sessions:

1. **Discover sessions**: Call `dsh_session_list` (optionally with `runningOnly: true`, `workspaceId`, or `query`).
2. **Bird's-eye overview**: Call `dsh_session_outline` first to see cursor, running state, model, permissions, plan mode, goal, pending approvals/questions, and the compact turn directory.
3. **UI-parity reading**: Call `dsh_session_read` (default `detail: "compact"`).
   - Messages clearly distinguish `human_web` vs `agy_mcp` speakers.
   - Tool calls, thinking blocks, and slash commands are collapsed into one-line cards with stable `itemId`s (`call:<id>`, `think:<seq>:<idx>`, `msg:<seq>`, `cmd:<id>`).
   - Pass `afterSeq` using the previous response's `cursor` for cheap incremental catch-up.
   - To inspect a subagent, pass `subagentChildId` from a collapsed tool card.
4. **Surgical drill-down**: Only expand specific cards with `dsh_session_inspect` using `itemIds`, `filter` (`toolName`, `onlyErrors`, `grep`), or `seqRange`, combined with `headLines`, `tailLines`, `grepLines`, or `offsetChars`/`limitChars`.

## 2. Co-Piloting & Driving Live Turns

- **Create**: `dsh_session_create` (with `cwd` or `workspaceId`, optional `title`, `agentPreset`, `model`, `permissionPreset`).
- **Send / Steer**: `dsh_session_send` (`mode: "queue"` for next turn, `mode: "steer"` to inject mid-turn). Set `wait: true` when you want to wait for idle or `input-required` and get the filtered delta back in one call.
- **Observe user-started turns**: Call `dsh_session_wait` with `afterSeq` to follow a turn the user initiated in DSH Web UI.
- **Models, presets & permissions**: Query `dsh_catalog` (`scope: "models" | "presets" | "permissions"`) first, then apply changes with `dsh_session_manage` (`select_model`, `select_preset`, `set_permission`, `set_plan_mode`, `rename`, `fork`, `cancel`, `update_queue`).

## 3. Bidirectional Approvals, Questions & Plan Reviews

- When a session pauses on `input-required`, call `dsh_pending_list` to inspect pending tool approvals (with argument previews) and blocking questions / plan reviews.
- Respond atomically with `dsh_pending_respond`; the prompt card disappears immediately in DSH Web UI (and vice versa if the user clicks in the browser).
- Unless the user has explicitly delegated autonomous approval for the task, confirm destructive or high-impact approvals with the user before approving.

## 4. Clean Direct Invocation & Guardrails

- Use `dsh_invoke` (`kind: "tool"` or `"command"`) when you want to run an installed DSH tool or safe slash command in a session scope **without polluting its conversation transcript**.
- **Hard security boundaries (enforced by DSH monotonic guard)**:
  - Never attempt to read `$DSH_HOME/.credentials*`, `$DSH_HOME/profiles/**/cordis*.yml`, `$DSH_HOME/config/**`, or `agy-bridge.json`, nor mutate plugins/auth/settings.
  - Project workspace `.env` files are allowed by policy when needed for development.

## 5. Troubleshooting Connection Errors

If a `dsh_*` call fails because the discovery file (`%USERPROFILE%\.dsh\state\agy-bridge.json`) is missing or the pipe is unreachable:
- Tell the user to start (or restart) `dsh web` so the linked `dsh-agy-bridge` Cordis plugin boots and recreates the Named Pipe.
- After `dsh web` restarts, the next `dsh_*` tool call automatically re-reads the discovery file and reconnects without restarting Antigravity.
