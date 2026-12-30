---
name: dsh-bridge
description: >-
  Co-pilot and orchestrate one or multiple parallel DeepSeek Harness (dsh web)
  sessions from Antigravity via the dsh-agy-bridge MCP tools and the zero-token
  dsh-agy-wait background CLI. Use when the user asks to inspect, create,
  steer, fan out parallel DSH sessions across disjoint tasks or models,
  delegate multi-minute work with async background waiting, respond to DSH
  approvals/questions/plan reviews, switch DSH models or permissions, or invoke
  DSH tools without polluting chat history.
---

# DSH Live Collaboration Workflow (`dsh-agy-bridge`)

You have 16 `dsh_*` MCP tools backed by a local Named Pipe into the user's running `dsh web` process (live-synced with DSH Web UI at `http://127.0.0.1:3080`), plus a zero-dependency background wait CLI (`dsh-agy-wait`) for tasks that take more than ~2 minutes.

## 0. Mandatory Wait-Mode Decision Rule (Read First!)

AGY MCP tool calls hard-timeout at **180 seconds** (`context deadline exceeded`). Pick the wait mechanism by expected task duration — **do not default to polling loops or watcher subagents**:

| Task type | Required mechanism |
| --- | --- |
| Quick check / short turn (**≤ 2 min**) | `dsh_session_send(wait: true, timeoutMs: 120000)` or `dsh_session_wait(timeoutMs: 120000)` (hard max `150000`; never `>= 180000`). |
| Multi-step coding, audit, build, test, or research (**> 2 min**) | **MUST use async send + background `wait` CLI** (0 polling, 0 extra LLM tokens while waiting). |

### Exact Background Wait Procedure (Works From Any Workspace)

1. Dispatch asynchronously with `dsh_session_send({ sessionId, text, wait: false })` and record `beforeCursor`.
2. Immediately launch the Junction-safe launcher that sits beside this `SKILL.md` (`<plugin-dir>/scripts/run-dist.mjs`, where `<plugin-dir>` is the grandparent directory of this `SKILL.md`, e.g. `C:/Users/<you>/.gemini/config/plugins/dsh-agy-bridge`):
   ```powershell
   node C:/Users/<you>/.gemini/config/plugins/dsh-agy-bridge/scripts/run-dist.mjs wait --session <sessionId> --after-seq <beforeCursor> --detail final_only --max-wait-ms 1800000
   ```
   - **Keep the command literal & prefix-matchable**: no `$env:...`, no `$(...)`, no `&&` chaining. That lets the user click **Always Allow** once and auto-approve every future wait across all workspaces.
   - **Tool parameters**: call `run_command` with `WaitMsBeforeAsync: 3000` and `NotificationTimeoutSeconds: 1800`.
   - **Windows sandbox rule**: try sandboxed first (`BypassSandbox: false`). On Windows, if it exits `1` with `bridge/not-running` or `EPERM` reading `~/.dsh/state/agy-bridge.json`, **immediately retry the exact same command with `BypassSandbox: true`** (same `toolSummary`). Once it enters background, end your turn and wait for reactive wakeup.
   - **Exit codes**: `0` = `idle` (stdout = final assistant report, or `[Turn failed: ...]` notice on turn error), `2` = `input-required` (stdout = concise pending approvals/questions summary), `3` = total timeout (latest cursor + summary), `1` = usage/connection error.
   - **Options**: `--detail final_only|digest|compact|text_only` (default `final_only`; use `text_only` only if talking to a legacy `v0.1.0` `dsh web`), `--label <name>` (optional worker tag for parallel multi-session runs), `--poll-timeout-ms` (default `120000`, max `150000`), `--max-wait-ms` (default `1800000`, `0` = unlimited), `--discovery`, `--json`.
3. **NEVER spawn a watcher subagent just to avoid `BypassSandbox: true` or a one-time approval prompt.** Spawning a subagent burns extra LLM turns on every task and defeats the zero-token wait CLI. Only fall back to a lightweight `flash` watcher subagent if `run_command` is unavailable in the environment or the user explicitly declines running the wait CLI outside the sandbox.

## 0.5. Mandatory Workspace-First Session Placement (No Ungrouped Sessions)

Passing `cwd` (including subdirectories or `.worktrees/...`) or omitting both `workspaceId` and `cwd` creates an ungrouped/detached session in DSH Web UI that **cannot be moved into a workspace later**.

Before every `dsh_session_create` call (unless the user explicitly specifies otherwise), follow this resolution ladder:

1. **List existing workspaces**: Call `dsh_workspace_list` (pass `query` or raise `limit` if `hasMore` is `true`; compare paths case-insensitively on Windows).
2. **Exact match or nearest parent/ancestor workspace wins**:
   - **Exact path match** → use that `workspaceId`.
   - **Target is inside an existing workspace** (subdirectory, monorepo package, or `.worktrees/<name>` worktree) → **prefer the nearest ancestor workspace's `workspaceId`**. Do **not** pass the child/worktree path as `cwd` and do **not** create a duplicate child workspace unless explicitly requested. Instruct the session in its prompt to work in the subdirectory, or for worktrees instruct DSH to call its built-in `enter_worktree({ name: "<task-slug>" })` tool (or operate in a pre-created worktree path).
3. **No matching workspace (neither exact nor ancestor)** → proactively create one via `dsh_workspace_manage({ action: "create", path: "<project-or-repo-root>" })` (prefer the git/project root directory), then pass the returned `workspace.workspaceId` to `dsh_session_create`.
4. **Never pass `cwd` or omit `workspaceId` by default**: only use `cwd` when the user explicitly requests an ungrouped/detached session or explicitly overrides workspace placement.

## 0.6. Parallel Multi-Session Orchestration (Fan-Out Pattern)

DSH natively supports multiple concurrent live sessions (and `dsh-agy-bridge` Named Pipe + `GatewayEventPeer` are fully concurrency-safe). **Do NOT overload a single DSH session with multiple independent tasks** — fan them out into **2–4 focused parallel sessions**, just like parallel subagents:

- **When to fan out**:
  - Independent feature/module workstreams (e.g., backend module A + engineering polish B).
  - Multi-model cross-review or second opinions (e.g., DeepSeek V4 Pro for architecture + GLM-5.4 for security/edge cases in parallel).
  - Independent read-only audits or test suites across subsystems.
- **Write-isolation rules (mandatory for parallel code-editing sessions)**:
  - **Read-only sessions** can freely share the same `workspaceId`.
  - **Code-editing sessions** MUST either:
    1. Have **strictly disjoint owned files** explicitly stated in each prompt ("ONLY create/edit files X, Y; do NOT touch shared wiring/config/docs"), with the AGY coordinator applying final shared glue, `npm run build`/`check`, and `git commit` after workers finish; **or**
    2. Isolate edits in separate `git worktree` checkouts **while still creating every session with the parent repo's `workspaceId`** — instruct each session in its prompt to call DSH's built-in `enter_worktree({ name: "<task-slug>" })` tool (or operate inside a pre-created worktree path), and **NEVER pass a `.worktrees/...` path as `dsh_session_create({ cwd })`**.
  - Never let parallel sessions simultaneously run `git commit` or overwrite the same shared build/lock files.
- **Exact 3-batch parallel workflow**:
  1. **Create in parallel**: Resolve (or create) the target `workspaceId` once per Section 0.5, then call `dsh_session_create` concurrently with that `workspaceId` (one per workstream, descriptive `title`, optional distinct `model` / `permissionPreset`).
  2. **Dispatch in parallel**: Call `dsh_session_send({ wait: false })` concurrently for each session, recording each `beforeCursor`.
  3. **Wait in parallel**: Launch **one background `run_command` per session** in the same turn using `run-dist.mjs wait --session <id> --after-seq <beforeCursor> --label <role> ...` (with distinct `toolSummary` per worker, `WaitMsBeforeAsync: 3000`, `NotificationTimeoutSeconds: 1800`). End the turn — each worker wakes AGY independently as soon as it finishes (`exit 0`) or needs approval (`exit 2`), without blocking slower siblings.
- **Fleet dashboard**: Use `dsh_session_list({ runningOnly: true })` to check all active sessions at once and `dsh_pending_list({})` (without `sessionId`) to inspect pending approvals/questions across all sessions.

## 1. Low-Token Session Reading (Always Follow This Ladder)

Responses are budgeted for AGY: default output targets ~12–16 KB (read/wait soft limit ~14,000 characters) and large payloads return `truncated` plus hints instead of overflowing context.

1. **Discover sessions**: `dsh_session_list` (default limit 20; narrow with `runningOnly`, `workspaceId`, `query`).
2. **Check workspaces before creating sessions (or when scoping by project)**: `dsh_workspace_list` returns compact summaries + counts by default. Pass `includeSessionIds: true` only when you truly need the full ID arrays.
3. **Bird's-eye overview**: `dsh_session_outline` first. Its latest-turn directory defaults to 25 entries (`maxTurns` up to 100); `subagents` lists cataloged child ids/names/labels/modes. Use `subagentChildId` + `subagentMode` from a subagent tool card with `dsh_session_read` to inspect a child; its cursor/running state comes from the child log, never the parent.
4. **Choose detail deliberately**:
   - `compact` (default for `dsh_session_read`): collapsed tool/thinking cards with stable `itemId`s.
   - `digest` (default for `dsh_session_wait` and `dsh_session_send(wait=true)`): preserves user/assistant text, failures, pending tools, subagent calls and notices; collapses consecutive routine successful steps into one `activity_summary`.
   - `final_only`: only the final assistant reply (plus a terminal `turn/end` error/cancel notice if no reply followed), a minimal `activity` block (`toolCalls`, `errors`, `thinkingSteps`, `subagentRelays`, optional `errorTools`), and wait pending lists. No user/AGY prompts, subagent relays, or tool/thinking cards.
   - `text_only` / `with_thinking` only when explicitly needed (`with_thinking` reasoning is bounded).
   - Use `afterSeq` from the previous response for cheap incremental catch-up; respect `hasMoreBefore`, `hasMoreAfter`, `historyTruncated`, and `nextBeforeSeq`.
5. **Surgical drill-down**: expand only specific cards via `dsh_session_inspect` (`itemIds`, `filter`, or `seqRange`). Arguments/results/meta are bounded text envelopes; `limitChars`, `offsetChars`, `grepLines`, `headLines`, `tailLines` and `maxResponseChars` all apply (`itemIds` max 100 per call).

`dsh_catalog` is compact by default too: models default to limit 30 and effort IDs (`detail: "full"` for descriptions), tools default to name + short description; request a specific `toolName` or `includeSchemas: true` only when you need the full JSON Schema.

## 2. Co-Piloting & Driving Live Turns

- **Create**: Resolve or create `workspaceId` first per Section 0.5, then call `dsh_session_create` with `workspaceId` (plus optional `title`, `agentPreset`, `model`, `permissionPreset`). Avoid `cwd` and never omit `workspaceId` unless the user explicitly asks for an ungrouped/detached session.
- **Send / Steer**: `dsh_session_send` (`mode: "queue"` or `"steer"`). For short turns `wait: true` waits up to `150000` ms (default `60000`) and omits the just-sent `agy_mcp` prompt from the delta. For long turns follow Section 0 (`wait: false` + background wait CLI).
- **Models, presets & permissions**: query `dsh_catalog` (`models` / `presets` / `permissions`, with `query`/`limit`/`provider`), then apply via `dsh_session_manage`.
- Wait/send-wait responses carry canonical `state`; `delta` omits duplicate `sessionId/cursor/running/pendingInput`. Pending approvals/questions are top-level (`pendingApprovals`/`pendingQuestions`) when present.

## 3. Bidirectional Approvals, Questions & Plan Reviews

- When a session pauses on `input-required` (or `dsh-agy-wait` exits with code `2`), call `dsh_pending_list` to inspect pending tool approvals and blocking/continued questions or plan reviews.
- Answer with `dsh_pending_respond`; the same `eventId` is single-flight in the bridge and live answers are validated against the pending question ids/options before sending.
- Unless the user has explicitly delegated autonomous approval for the task (or the session uses `permissionPreset: "auto"`), confirm destructive or high-impact approvals with the user before approving.

## 4. Direct Invocation, Guardrails & Reverse DSH → AGY Collaboration

- `dsh_invoke` (`kind: "tool"` or safe `"command"`) runs through the DSH tool pipeline without adding conversation transcript entries. Results default to `maxChars: 12000` (dual char + UTF-8 byte budget).
- **Non-intrusive guard boundary**: By default (`guardScope: "invoke-only"`), `dsh-agy-bridge` does **not** mount a global `ctx.tools.guard` on DSH, so ordinary DSH Web UI / CLI sessions keep 100% stock DSH behavior. The bridge guard applies strictly at `dsh_invoke`, blocking shell/code-execution tools (`pwsh`, `bash`, `terminal`, `workflow`, `run_code`), reverse bridge tools (`agy_*`), high-risk slash commands (`/permission`, `/timeline`, `/export`, `/import`, auth/config/plugin commands), and protected paths (`$DSH_HOME/.credentials*`, `profiles/**`, `config/**`, `cordis*`, `settings*`, `AGENTS.md`, `skills/**`, bridge discovery/audit files, `~/.agents/AGENTS.md`, `~/.agents/skills/**`; workspace `.env` and `$DSH_HOME/attachments/**` are allowed).
- **Reverse DSH → AGY collaboration**: On `SessionStart`, `agy-plugin/hooks.json` automatically runs `run-dist.mjs register` to push Antigravity's loopback `ANTIGRAVITY_LS_ADDRESS` and in-memory CSRF token into `dsh web`. Once registered, DSH sessions can invoke 5 native tools (`agy_conversation_create`, `agy_conversation_list`, `agy_conversation_wait`, `agy_conversation_read`, `agy_conversation_manage`) without exposing destructive deletion or writing tokens to disk. Never invoke `agy_*` recursively via `dsh_invoke`.
- **Read-only Web UI status**: `dsh web` mounts `GET /ext/agy-bridge/status` behind the Host Connection fence (same-origin fallback only when no fence exists); the compact `client.js` badge below the composer shows DSH gateway + AGY reverse connectivity, pending counts and active requests. The endpoint never returns tokens, keys, or local filesystem paths.

## 5. Troubleshooting Connection Errors

If a `dsh_*` call or `dsh-agy-wait` fails because `%USERPROFILE%\.dsh\state\agy-bridge.json` is missing or the pipe is unreachable:

- Check first whether `dsh-agy-wait` ran inside a restricted sandbox (if so, retry with `BypassSandbox: true`).
- Otherwise tell the user to start/restart `dsh web` so the linked `dsh-agy-bridge` Cordis plugin boots and recreates the Named Pipe.
- After restart, the next `dsh_*` call auto-rereads discovery and reconnects. For long waits, start a fresh `dsh-agy-wait` with the latest cursor.
