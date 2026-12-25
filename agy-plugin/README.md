# DSH Bridge (Antigravity Plugin)

Connects Antigravity to a live **DeepSeek Harness (`dsh web`)** instance over a local Windows Named Pipe (`\\.\pipe\dsh-agy-bridge-*`) with per-boot 256-bit Bearer Token authentication and zero open TCP ports.

## What This Plugin Bundles

- **MCP Server (`dsh-agy-bridge`)**: Launches `D:/coding/dsh-agy-bridge/dist/mcp-proxy/index.js` over stdio and forwards all 16 `dsh_*` tools to the running DSH Cordis plugin.
- **Skill (`dsh-bridge`)**: Guides Antigravity on low-token session reading (`outline` -> `read` -> `inspect`), human+agent Web UI co-piloting, atomic approval sync, and security guardrails.

## Prerequisites

1. Build the bridge repository (`npm run build` in `D:/coding/dsh-agy-bridge`).
2. Ensure `dsh-agy-bridge` is linked into the `web` profile (`dsh plugin --profile web add link:D:/coding/dsh-agy-bridge`).
3. Start (or restart) `dsh web` so the Cordis plugin opens the Named Pipe and writes `%USERPROFILE%\.dsh\state\agy-bridge.json`.
