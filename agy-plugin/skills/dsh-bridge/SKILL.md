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

# DSH Live Collaboration Workflow (`dsh-agy-bridge` v0.2.0)

You have 16 `dsh_*` MCP tools backed by a local Named Pipe into the user's running `dsh web` process. Changes are live-synced with the user's DSH Web UI (`http://127.0.0.1:3080`).

## 1. Low-Token Session Reading (Always Follow This Ladder)

Responses are budgeted for AGY: default output targets ~12–16 KB (read/wait soft limit ~14,000 characters) and large payloads return `truncated` plus hints instead of overflowing context.

1. **Discover sessions**: `dsh_session_list` (default limit 20; narrow with `runningOnly`, `workspaceId`, `query`).
2. **List workspaces only if needed**: `dsh_workspace_list` now returns compact summaries + counts by default. Pass `includeSessionIds: true` only when you truly need the full ID arrays.
3. **Bird's-eye overview**: `dsh_session_outline` first. Its latest-turn directory defaults to 25 entries (`maxTurns` up to 100); `subagents` lists cataloged child ids/names/labels/modes. Use `subagentChildId`+`subagentMode` from a subagent tool card with `dsh_session_read` to inspect a child; its cursor/running state comes from the child log, never the parent.
4. **Choose detail deliberately**:
   - `compact` (default for `dsh_session_read`): collapsed tool/thinking cards with stable `itemId`s.
   - `digest` (default for `dsh_session_wait` and `dsh_session_send(wait=true)`): preserves user/assistant text, failures, pending tools, subagent calls and notices; collapses consecutive routine successful steps into one `activity_summary`.
   - `final_only`: only the final assistant reply (bounded by `maxTextChars`/budget), a minimal `activity` block (`toolCalls`, `errors`, `thinkingSteps`, `subagentRelays`, optional `errorTools`), and wait pending lists. No user/AGY prompts, subagent relays, tool/thinking cards, or notices.
   - `text_only` / `with_thinking` only when explicitly needed (`with_thinking` reasoning is now bounded).
   - Use `afterSeq` from the previous response for cheap incremental catch-up; respect `hasMoreBefore`, `hasMoreAfter`, `historyTruncated`, and `nextBeforeSeq` (older items omitted by budget).
5. **Surgical drill-down**: expand only specific cards via `dsh_session_inspect` (`itemIds`, `filter`, or `seqRange`). Arguments/results/meta are bounded text envelopes; `limitChars`, `offsetChars`, `grepLines`, `headLines`, `tailLines` and `maxResponseChars` all apply. `itemIds` accepts at most 100 per call.

`dsh_catalog` is compact by default too: models default to limit 30 and effort IDs (`detail: "full"` for descriptions), tools default to name+short description; request a specific `toolName` or `includeSchemas: true` only when you need the full JSON Schema.

## 2. Co-Piloting & Driving Live Turns

- **Create**: `dsh_session_create` (with `cwd` or `workspaceId`, optional `title`, `agentPreset`, `model`, `permissionPreset`).
- **Send / Steer**: `dsh_session_send` (`mode: "queue"` or `"steer"`). `wait: true` waits up to **150,000 ms (default 60,000)** for idle/input-required and returns a bounded delta; the just-sent `agy_mcp` prompt is omitted from that delta even in compact/digest.
- **Models, presets & permissions**: query `dsh_catalog` (`models` / `presets` / `permissions`, with `query`/`limit`/`provider`), then use `dsh_session_manage`.
- **Short vs long work**:
  - **Under ~2 minutes**: `dsh_session_wait` with a timeout ≤ 120,000 ms is fine (hard max 150,000).
  - **Over ~2 minutes**: NEVER leave a long `dsh_session_wait` or `dsh_session_send(wait=true)` in the foreground — AGY MCP calls hard-stop at ~180 s (`context deadline exceeded`). Use `dsh_session_send({wait:false})`, record its `beforeCursor`, and launch the zero-dependency background CLI:
    ```powershell
    node <repo>/dist/cli/wait.js --session <id> --after-seq <cursor> --detail final_only --max-wait-ms 1800000
    ```
    It loops `dsh_session_wait` internally (default `--poll-timeout-ms 120000`, max 150000) and accepts `--max-wait-ms` (default 1,800,000; 0 = unlimited), `--discovery`, and `--json`. Exit `0` = idle (stdout = final report only), `2` = input-required (pending summary), `3` = total timeout (latest cursor + summary), `1` = usage/connection error. On Windows, background commands need `BypassSandbox: true` (or an allowed terminal) to access the Named Pipe. If background execution is unavailable, fall back to a lightweight background watcher subagent that runs the CLI/waits and reports the final text — do not busy-poll in the foreground.
- Wait/send-wait responses carry canonical `state`; `delta` omits duplicate `sessionId/cursor/running/pendingInput`. Pending approvals/questions are top-level (`pendingApprovals`/`pendingQuestions`) when present.

## 3. Bidirectional Approvals, Questions & Plan Reviews

- When a session pauses on `input-required`, call `dsh_pending_list` to inspect pending tool approvals and blocking/continued questions or plan reviews.
- Answer with `dsh_pending_respond`; the same `eventId` is single-flight in the bridge and live answers are validated against the pending question ids/options before sending. If another caller/Web UI already settled it, the bridge returns an error instead of double-sending.
- Unless the user has explicitly delegated autonomous approval for the task, confirm destructive or high-impact approvals with the user before approving.

## 4. Direct Invocation & Guardrails

- `dsh_invoke` (`kind: "tool"` or safe `"command"`) runs through the DSH tool pipeline without adding conversation transcript entries. Results default to `maxChars: 12000`; oversized payloads are cut with a hint.
- **Direct-call restrictions**: shell/code-execution tools (e.g. `pwsh`, `bash`, `terminal`, `workflow`, `run_code`) are blocked from `dsh_invoke`, as are high-risk slash commands such as `/permission`, `/timeline`, `/export`, `/import`, and auth/config/plugin commands. Use `dsh_session_manage` for controlled session actions and `dsh_session_send` for normal user messages.
- **Path policy (defense in depth, not OS isolation)**: protected targets include DSH credentials/auth/config (`$DSH_HOME/.credentials*`, `profiles/**`, `config/**`, `cordis*`, `settings*`), `$DSH_HOME/AGENTS.md`, `$DSH_HOME/skills/**`, bridge discovery/audit files, and `~/.agents/AGENTS.md` / `~/.agents/skills/**`. `apply_patch` is checked per Add/Update/Delete/Move path and paths are realpath-normalized through the nearest existing ancestor (Junction/symlink aware). 工作区 `.env` 按策略允许。
- Do not treat regex-based shell inspection as a hard security boundary: interpreters, string concatenation, encoded commands or new third-party tools can evade it. Rely on OS account/sandbox/ACL for isolation. Never try to read credentials, discovery tokens, or disabled config paths.

## 5. Troubleshooting Connection Errors

If a `dsh_*` call fails because the discovery file (`%USERPROFILE%\.dsh\state\agy-bridge.json`) is missing or the pipe is unreachable:

- Tell the user to start/restart `dsh web` so the linked `dsh-agy-bridge` Cordis plugin boots and recreates the Named Pipe.
- After restart, the next `dsh_*` call auto-rereads discovery and reconnects. For long waits, start a fresh `dsh-agy-wait` with the latest cursor.
- A `dsh_invoke` denial includes `security/tool-blocked`, `security/command-blocked`, or `BRIDGE_PROTECTED_PATH`; do not try to bypass it with another tool or obfuscated shell command.
