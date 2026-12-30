# dsh-agy-bridge

面向 **DeepSeek Harness (`@deepseek-ai/dsh v0.4.0-rc.2`)** 与 **Google Antigravity (AGY)** 的零第三方运行时依赖本地双向桥接插件（v0.3.0）。

## 核心特性

1. **AGY → DSH 实时协同（16 个 MCP 工具 + 零 Token 后台等待 CLI）**：
   - 作为 Cordis 插件挂载在 `dsh web`（默认 `127.0.0.1:3080`）同进程内，Antigravity 与你在 Web UI 中对同一会话的操作实时互见。
   - 支持多会话并行编排（Parallel Fan-Out）：同一时刻驱动多个独立 DSH 会话（或不同模型），并通过零依赖后台 CLI `dsh-agy-wait`（含 `--label` 标签）规避 AGY 180 秒 MCP 硬超时。
2. **DSH → AGY 反向协同（5 个 DSH 原生工具 + 零配置自动握手）**：
   - DSH 会话内置 `agy_conversation_create`、`agy_conversation_list`、`agy_conversation_wait`、`agy_conversation_read`、`agy_conversation_manage` 5 个工具，可直接调起、查看、等待和管理本地 Antigravity 对话（不暴露破坏性的 `DeleteConversation`，仅支持归档等注解修改）。
   - `agy-plugin/hooks.json` 在 `SessionStart` 时自动调用 `run-dist.mjs register` 将本地回环 `ANTIGRAVITY_LS_ADDRESS` 与内存级 `ANTIGRAVITY_CSRF_TOKEN` 推送给正在运行的 `dsh web`（`mcp-proxy` 启动时也会做 best-effort 兜底注册）；CSRF Token 绝不落盘、绝不进入日志。
3. **双向审批 / 提问 / Plan Review 同步**：通过官方 `TypertGateway` Owner Peer 订阅 `$events`；同一 `eventId` 的并发应答在桥接侧单飞，live question 发送前校验题号与选项，已结算/取消的卡片及时失效。
4. **面向 AGY 上下文的读取与预算**：
   - `dsh_workspace_list`、`dsh_catalog`、`dsh_session_list` 和 `dsh_session_outline` 默认返回紧凑摘要，支持 filter/limit/detail 按需展开。
   - `dsh_session_read` 支持 `compact`、`digest`、`final_only`、`text_only`、`with_thinking`；`digest` 把连续成功常规工具与思考聚合为 `activity_summary`。
   - `dsh_session_wait` / `dsh_session_send(wait=true)` 默认 `digest`，默认约 14 KB 软响应预算；`final_only` 只返回最终 assistant 文本、极简 `activity` 统计与 pending 列表。
   - MCP `tools/call` 使用紧凑 JSON；`dsh_session_inspect` 对参数/结果/meta 统一限制并支持续读偏移。
5. **零侵入安全边界（不干扰普通 DSH 会话）**：
   - 默认 `guardScope: "invoke-only"`：**不向 DSH 全局注册 `ctx.tools.guard`**，因此普通 DSH Web UI / CLI 会话的工具调用、附件读取与默认权限行为完全不受影响。
   - 桥接安全策略仅在 `dsh_invoke` 边界生效（阻断敏感 `$DSH_HOME` 路径、桥接 discovery/audit 文件、高风险 shell/代码执行工具、`agy_*` 递归直调与危险 slash command），配合控制面零凭据注入与全链路 `BridgeTokenScrubber`。如确需全局拦截，可在插件配置中显式启用 `guardScope: "all"`。
6. **端到端取消传播、结构化审计与只读 Web UI 状态徽章**：
   - MCP `notifications/cancelled`、stdin 关闭或 Named Pipe 断连会即时向 DSH 下游 handler 传播 `AbortSignal`（返回 `bridge/cancelled` 且不重试）。
   - 审计日志记录 `dsh_invoke` 分类（`ok` / `tool_error` / `guard_denied` / `blocked`）和 `agy_conversation_*` 元数据（绝不记录原始参数、正文或 Token），并对 `bridge/unauthorized` 做滑动窗口限流（默认 20 条 / 60 秒 + 汇总抑制计数）。
   - 提供只读 `GET /ext/agy-bridge/status`（经 DSH Host `connection.admit` / 同源闸门保护，仅输出 8 个白名单状态字段）以及零侵入的 Web UI 底部状态徽章（`client.js`，挂载于 `conversation.composer.dock`）。

---

## 构建与测试

```powershell
cd D:\coding\dsh-agy-bridge
npm install
npm run check
```

`npm run check` 会依次执行 `npm run build`、`npm run typecheck`（覆盖 `src/` 与 `tests/` 全部 TypeScript 文件）与 `npm test`。`npm test` 包含导入 `dist/plugin/index.js` 的插件启动测试，单独运行 `npm test` 前应先执行 `npm run build`。

## 接入 `dsh`

### 方式 1：无侵入试跑（不修改 profile 配置）

```powershell
dsh web --patch D:/coding/dsh-agy-bridge/cordis.dev.patch.yml
```

启动后日志会输出类似：

```text
[dsh-agy-bridge] listening on \\.\pipe\dsh-agy-bridge-xxxxxxxxxxxxxxxx (discovery: C:\Users\<you>\.dsh\state\agy-bridge.json)
```

### 方式 2：持久化链接安装到 `web` profile（推荐）

```powershell
dsh plugin --profile web add link:D:/coding/dsh-agy-bridge
```

之后每次修改源码需执行 `npm run build` 并重启 `dsh web`。

## 接入 Antigravity（AGY 插件方式）

仓库内置 [`agy-plugin/`](agy-plugin/) 标准目录（`plugin.json`、`mcp_config.json`、`hooks.json`、`scripts/run-dist.mjs`、`skills/dsh-bridge/SKILL.md`）。

1. **生成可移植的 MCP 配置路径**（自动将当前仓库的真实路径写入 `agy-plugin/mcp_config.json`）：
   ```powershell
   npm run setup:agy -- --dry-run   # 预览
   npm run setup:agy                # 写入
   ```
2. **链接到 Antigravity 全局插件目录**（如 Windows Junction `C:\Users\<you>\.gemini\config\plugins\dsh-agy-bridge -> <repo>\agy-plugin`）。
3. 重启 `dsh web` 并重载 Antigravity 中的 `dsh-agy-bridge` MCP 服务器即可启用双向桥接与 `SessionStart` 自动握手。

> 若自定义了 `DSH_HOME`，可传入 `DSH_HOME` 或 `DSH_AGY_BRIDGE_DISCOVERY`。重启 `dsh web` 后，下一次工具调用会自动重读 discovery 并重连。

## AGY 上下文工程与长任务异步等待

- **默认小响应**：目标单次结果约 **12–16 KB**（read/wait 默认 `maxResponseChars=14000`，按字符和 UTF-8 字节双约束）。
- **读取阶梯**：`dsh_session_list` → `dsh_session_outline` → `dsh_session_read(detail:"compact"|"digest")` → 按 `itemId` 调 `dsh_session_inspect`。只需要最终答案时用 `detail: "final_only"`。
- **长任务（> 2 分钟）**：用 `dsh_session_send(wait: false)` 异步派发，并在后台运行 Junction 安全的等待 CLI（零额外 LLM token，规避 180 秒 MCP 超时）：

```powershell
node C:/Users/<you>/.gemini/config/plugins/dsh-agy-bridge/scripts/run-dist.mjs wait `
  --session <sessionId> `
  --after-seq <cursor> `
  --detail final_only `
  --max-wait-ms 1800000
```

也可直接运行 `dsh-agy-wait`（`dist/cli/wait.js`）。支持 `--label <name>`（多会话并行标签）、`--detail final_only|digest|compact|text_only`、`--poll-timeout-ms`、`--max-wait-ms`、`--discovery`、`--json`。

退出码：`0` = `idle`；`2` = `input-required`；`3` = 总等待超时；`1` = 参数/连接/协议错误。

## DSH → AGY 反向协同工具

当 AGY 的 `SessionStart` hook（或 `mcp-proxy` 启动自动注册 / 环境变量 `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN`）完成握手后，`dsh` 会话可直接调用：

- `agy_conversation_create`：创建新的 AGY 对话（支持 `prompt`、`title`、`model`、`tags`、`wait`、`detail`、`maxChars`）
- `agy_conversation_list`：列出紧凑的 AGY 对话摘要（支持 `pageSize`、`pageToken`、`projectId`、`tags`、`includeArchived`）
- `agy_conversation_wait`：轮询等待 AGY 对话进入 `RUN_STATE_IDLE` / `RUN_STATE_CANCELLING` 并返回最终回复与 artifact 列表
- `agy_conversation_read`：读取对话元数据、`transcript.jsonl` 有界投影（`final_only` / `compact` / `turns`、`afterStepIndex`、`maxChars`）及 artifact 文件名
- `agy_conversation_manage`：仅更新用户可编辑注解（`title`、`archived`、`pinned`、`starred`、`tags`）；绝不提供删除接口

## 安全边界

- **控制面隔离**：插件永远不注入 `credentials`、`settings`、`pluginManager`、`deepseekAuth` 或 `mcpAccounts`。
- **零侵入执行边界**：默认 `guardScope: "invoke-only"`，不安装全局 `ctx.tools.guard`，完全不改变普通 DSH 会话行为；仅在 `dsh_invoke` 边界校验路径与黑名单工具/命令（含 `apply_patch` 逐路径 realpath 规范化；明确允许工作区 `.env` 与 `$DSH_HOME/attachments/**`）。
- **反向通道约束**：仅接受规范回环地址（`localhost:<port>`、`127.0.0.1:<port>`、`[::1]:<port>`），拒绝 HTTP 重定向（`redirect: "error"`），CSRF Token 仅驻留内存并注册至共享 `BridgeTokenScrubber`；Web 状态接口仅暴露只读白名单字段。

---

## 版本

- 当前版本：`0.3.0`（`package.json`、`agy-plugin/plugin.json`、`BRIDGE_VERSION`、MCP `serverInfo.version` 与 `bridge_ping` 单一版本源同步）。
- 目标基线：Node `^24.22.3 || >=26.13.1`，DSH `>=0.3.0-rc.1 <0.5.0-0`（按本机 `0.4.0-rc.2` 源码核对）。
