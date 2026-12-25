# dsh-agy-bridge

面向 **DeepSeek Harness (`@deepseek-ai/dsh v0.3.0-rc.4`)** 与 **Google Antigravity (AGY)** 的零第三方运行时依赖本地桥接插件（v0.2.0）。

## 核心特性

1. **Web UI 实时联动**：作为 Cordis 插件挂载在 `dsh web`（默认 `127.0.0.1:3080`）同进程内，Antigravity 与你在 Web UI 中对同一会话的操作实时互见。
2. **双向审批 / 提问 / Plan Review 同步**：通过官方 `TypertGateway` Owner Peer 订阅 `$events`；同一 `eventId` 的并发应答在桥接侧单飞，live question 发送前校验题号与选项，已结算/取消的卡片及时失效。
3. **面向 AGY 上下文的读取与预算**：
   - `dsh_workspace_list`、`dsh_catalog`、`dsh_session_list` 和 `dsh_session_outline` 默认返回紧凑摘要，支持 filter/limit/detail 按需展开。
   - `dsh_session_read` 支持 `compact`、`digest`、`final_only`、`text_only`、`with_thinking`；`digest` 把连续成功常规工具与思考聚合为 `activity_summary`。
   - `dsh_session_wait` / `dsh_session_send(wait=true)` 默认 `digest`，默认约 14 KB 软响应预算；`final_only` 只返回最终 assistant 文本、极简 `activity` 统计与 pending 列表。
   - MCP `tools/call` 使用紧凑 JSON；`dsh_session_inspect` 对参数/结果/meta 统一限制并支持续读偏移。
4. **子代理可发现**：解析父会话的 `subagent/catalog`，工具卡可带 `childSessionId` / `subagentMode`，`dsh_session_outline` 返回精简 `subagents`；读取子代理时不串用父会话的 cursor/running 状态。
5. **长任务不受 AGY 180 秒 MCP 硬超时影响**：`dsh_session_wait` / `dsh_session_send(wait=true)` 的 `timeoutMs` 最大 150000、默认 60000。更长任务使用异步发送 + 零依赖后台 CLI `dsh-agy-wait`。
6. **安全守卫（纵深防御）**：`ctx.tools.guard` 拦截 `$DSH_HOME` 凭据/配置、profiles、`AGENTS.md`、skills、审计日志、discovery 文件，并解析 `apply_patch` 逐操作路径、对最近存在祖先做 realpath 规范化；详情与边界见下文。高风险的 shell/代码执行工具与危险 slash command 禁止通过 `dsh_invoke` 直调。

---

## 构建与测试

```powershell
cd D:\coding\dsh-agy-bridge
npm install
npm run check
```

`npm run check` 会依次执行 `npm run build`、`npm run typecheck`（覆盖 `src/` 与 `tests/` 全部 TypeScript 文件）与 `npm test`。`npm test` 包含一个导入 `dist/plugin/index.js` 的插件启动测试，所以单独运行 `npm test` 前应先执行 `npm run build`。

## 接入 `dsh`（推荐先无侵入试跑）

### 方式 1：无侵入试跑（不修改你的 profile 配置）

```powershell
dsh web --patch D:/coding/dsh-agy-bridge/cordis.dev.patch.yml
```

启动后日志会输出类似：

```text
[dsh-agy-bridge] listening on \\.\pipe\dsh-agy-bridge-xxxxxxxxxxxxxxxx (discovery: C:\Users\<you>\.dsh\state\agy-bridge.json)
```

### 方式 2：持久化链接安装到 `web` profile（推荐自举开发）

```powershell
dsh plugin --profile web add link:D:/coding/dsh-agy-bridge
```

之后每次修改源码需执行 `npm run build` 并重启 `dsh web`。

## 接入 Antigravity（AGY 插件方式）

仓库内置 [`agy-plugin/`](agy-plugin/) 标准目录（`plugin.json`、`mcp_config.json`、`skills/dsh-bridge/SKILL.md`）。按需把目录链接到全局插件目录，或按 `agy-plugin/mcp_config.json` 启动 `node dist/mcp-proxy/index.js`。

> 若自定义了 `DSH_HOME`，可传入 `DSH_HOME` 或 `DSH_AGY_BRIDGE_DISCOVERY`。重启 `dsh web` 后，下一次工具调用会通过新的 discovery 自动重连。

## AGY 上下文工程（v0.2.0 默认行为）

- **默认小响应**：目标默认单次结果约 **12–16 KB**（read/wait 默认 `maxResponseChars=14000`，按字符和 UTF-8 字节双约束）。大结果优先返回摘要与 `truncated` / `omittedItems` / `nextBeforeSeq`，不要把它当作完整日志。
- **workspace**：`dsh_workspace_list` 默认只返回 `workspaceId/path/title/sessionCount/updatedAt` 和 `archivedCount/pinnedCount`。需要旧式数组时显式传 `includeSessionIds: true`。
- **catalog**：`models` 默认 `detail: "compact"`、`limit: 30`，用 `efforts: string[]`；需要描述/完整 effort 对象时传 `detail: "full"`。`tools` 默认仅返回 compact `name/description`；完整 schema 需 `toolName` 或 `includeSchemas: true`。
- **session**：`dsh_session_list` 默认 `limit: 20`，省略 false 布尔字段并精简 `modelSelection`。`dsh_session_outline` 的 `turnOutline` 默认保留最新 25 条（`maxTurns` 可调），附 `totalTurns/omittedTurns` 与 `subagents`。
- **读取阶梯**：`dsh_session_list` → `dsh_session_outline` → `dsh_session_read(detail:"compact"|"digest")` → 仅按 `itemId` 调 `dsh_session_inspect`。只需要最终答案时用 `detail: "final_only"`。
- **wait/send(wait)**：`timeoutMs` 默认 60000、最大 150000；`detail` 默认 `digest`，可用 `final_only`。响应顶部已有 `state`，`delta` 不再重复 `sessionId/cursor/running/pendingInput`。
- **inspect**：`itemIds` 一次最多 100；参数/结果/meta 均为有界文本信封；`limitChars`、`maxResponseChars`、`offsetChars` 一起限制总量。
- **dsh_invoke / job**：`dsh_invoke` 默认 `maxChars: 12000`，`dsh_job_manage(read_output)` 默认 `maxBytes: 12000`。

### 长任务（> 2 分钟）：异步发送 + 后台等待

AGY 的 MCP 调用在约 180 秒会硬断（`context deadline exceeded`）。因此：

1. 用 `dsh_session_send` **不带 wait 或 `wait:false`** 派发任务，记录返回的 `beforeCursor`（或 `dsh_session_outline` 的 `cursor`）。
2. 在后台启动零依赖等待 CLI，它会通过 Named Pipe 循环调用 `dsh_session_wait`（每跳默认 120 秒），总时长由 `--max-wait-ms` 控制（默认 30 分钟，`0` 为无限）：

```powershell
node D:/coding/dsh-agy-bridge/dist/cli/wait.js `
  --session <sessionId> `
  --after-seq <cursor> `
  --detail final_only `
  --max-wait-ms 1800000
```

也可使用注册的 bin：`dsh-agy-wait --session <id> --after-seq <n> --detail final_only`。

参数：`--session`（必填）、`--after-seq`、`--detail final_only|digest|compact|text_only`（默认 `final_only`）、`--max-wait-ms`、`--poll-timeout-ms`（默认 120000，500–150000）、`--discovery`、`--json`。

退出码：`0` = `idle`（stdout 只输出最终报告）；`2` = `input-required`（stdout 输出待审批/提问摘要）；`3` = 总等待超时（stdout 给出最新 cursor 与摘要）；`1` = 参数/连接/协议错误。

> Windows 上由 AGY 启动后台进程时，访问 Named Pipe 通常需要 `BypassSandbox: true`（或在受控终端中显式放行）。若运行环境禁止后台命令，回退为轻量的后台 watcher subagent：它只负责运行上述等待 CLI 并在完成后汇报最终文本，不要在前台循环轮询或反复拉起长 `dsh_session_wait`（单次仍受 150 秒/180 秒上限约束）。

## 安全边界（务必按真实定位理解）

- **生效层面**：守卫安装在 DSH 的工具执行流水线中，对通过 registry 的工具调用生效（包括 `dsh_invoke` 工具）。它能阻断已知 rc.4 文件工具对受保护目标的访问，包括逐条解析 `apply_patch` 的 Add/Update/Delete/Move 路径，并对最近存在祖先做 `realpathSync` 规范化以识别 Junction/symlink。受保护范围包括 `$DSH_HOME` 的 `.credentials*`、`profiles/**`、`config/**`、`cordis*`、`settings*`、`AGENTS.md`、`skills/**`、审计日志、discovery 文件及 `~/.agents/AGENTS.md`、`~/.agents/skills/**`。
- **工作区 `.env` 明确允许**（属于用户开发工作区，不属于 DSH 凭据区）。
- **重要限制**：shell 命令检查是字符串启发式，不是 PowerShell/bash 的完整解析器，也不是 OS 级隔离。解释器（Node/Python/PowerShell 编码命令）、变量拼接、符号链接竞态或第三方工具的新参数名都可能绕过。`dsh_invoke` 已默认禁止直接调用 shell/代码执行工具和高风险 slash command（如 `/permission`、`/timeline` 等），但正常会话中由其他路径启动的任意代码仍应以 OS 账户/沙箱/ACL 作为最终边界。不要把它宣传为“不可绕过的 OS 级隔离”。

---

## 版本

- 当前版本：`0.2.0`（`package.json`、`agy-plugin/plugin.json` 与 MCP `serverInfo.version` 同步）。
- 目标基线：Node `^24.22.3 || >=26.13.1`，DSH `>=0.3.0-rc.1 <0.4.0`（按本机 `0.3.0-rc.4` 源码核对）。
