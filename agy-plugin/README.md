# DSH Bridge (Antigravity Plugin) v0.3.0

Connects Antigravity and a live **DeepSeek Harness (`dsh web`)** instance bidirectionally over a local Windows Named Pipe (`\\.\pipe\dsh-agy-bridge-*`) and Antigravity's loopback `ConversationService`, with per-boot 256-bit Bearer Token authentication and zero open extra TCP ports.

## What This Plugin Bundles

- **MCP Server (`dsh-agy-bridge`)**: Launches `dist/mcp-proxy/index.js` over stdio, forwards all 16 `dsh_*` tools to the running DSH Cordis plugin with compact JSON + ~14 KB soft budgets + end-to-end cancellation propagation, and best-effort registers the AGY reverse endpoint from env on startup.
- **SessionStart Hook (`hooks.json`)**: Runs `node ./scripts/run-dist.mjs register` on Antigravity session start to register the loopback `ANTIGRAVITY_LS_ADDRESS` and in-memory `ANTIGRAVITY_CSRF_TOKEN` with `dsh web`, unlocking DSH's 5 native `agy_conversation_*` tools (`create`, `list`, `wait`, `read`, `manage`) without writing tokens to disk.
- **Junction-safe Launcher (`scripts/run-dist.mjs`)**: Resolves `realpathSync` across Windows Junctions so `wait`, `register`, and `mcp` run cleanly from any workspace.
- **Skill (`dsh-bridge`)**: Guides Antigravity on zero-token background waiting (`dsh-agy-wait`), parallel multi-session DSH orchestration, low-token reading (`outline` -> `read` / `digest` / `final_only` -> `inspect`), human+agent Web UI co-piloting, approval sync, and reverse DSH → AGY collaboration.

## Prerequisites

1. Build the bridge repository (`npm run build` in your `dsh-agy-bridge` checkout) and run `npm run setup:agy` if you moved/cloned the repository to a new path.
2. Ensure `dsh-agy-bridge` is linked into the `web` profile (`dsh plugin --profile web add link:<repo>`).
3. Start (or restart) `dsh web` so the Cordis plugin opens the Named Pipe, writes `%USERPROFILE%\.dsh\state\agy-bridge.json`, mounts the 5 `agy_conversation_*` tools, and serves the read-only Web UI status badge (`/ext/agy-bridge/status`).
