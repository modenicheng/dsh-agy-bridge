# dsh-agy-bridge

面向 **DeepSeek Harness (`@deepseek-ai/dsh v0.3.0-rc.4`)** 与 **Google Antigravity (AGY)** 的高安全、零第三方运行时依赖的实时联动桥接插件。

## 核心特性

1. **Web UI 实时联动**：作为 Cordis 插件挂载在 `dsh web`（默认 `127.0.0.1:3080`）同进程内，Antigravity 与你在 Web UI 中对同一会话的所有操作实时互见。
2. **原子级双向审批 / 提问 / Plan Review 同步**：以官方 `TypertGateway` Owner Peer 身份订阅 `$events`，你在 Web UI 点击确认或 Antigravity 调工具响应，另一端卡片会**瞬间同步消失**；即使未打开浏览器也能正常审批。
3. **人机共编 UI-Parity 消息阅读与按需钻取**：
   - `dsh_session_outline`：极低 token 消耗获取会话全貌、状态与完整轮次目录。
   - `dsh_session_read`：自动区分 `human_web` 与 `agy_mcp` 发言者，将工具调用、思考链、命令折叠为带稳定 `itemId` 的单行卡片，支持 `afterSeq` 增量追平与子 Agent 会话读取。
   - `dsh_session_inspect`：按 `itemIds` 批量展开、按工具名/报错/关键字搜索或按 `seqRange` 钻取，支持字符/行切片与 `grepLines`。
4. **全会话与模型/权限管理**：覆盖 Workspaces、Sessions（建/列/搜/重命名/分叉/发消息/中途 steer/队列编辑/取消/等待）、模型自由切换（只读安全目录）、全审批设置与权限预设自由切换、Plan Mode、Goals、后台 Jobs，以及**不污染对话流**的受控工具/命令直调（`dsh_invoke`）。
5. **硬安全边界**：
   - 零开放 TCP 端口（Windows Named Pipe + 每次启动随机 256-bit Bearer Token 恒定时间校验）。
   - 控制面物理隔离：绝不注入 `credentials`、`settings`、`pluginManager`、`deepseekAuth`、`mcpAccounts`。
   - 执行面 `ctx.tools.guard` 单调守卫（即使切到 `danger-full-access` 也不可绕过）：拦截 `$DSH_HOME/.credentials*`、`profiles/**/cordis*.yml`、`config/**`、`agy-bridge.json`、`plugin_manager` 写操作及显式窃密 Shell 命令；**按约定放行项目工作区内的 `.env`**。

---

## 构建与测试

```powershell
cd D:\coding\dsh-agy-bridge
npm install
npm run build
npm test
```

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

该方式会在 `%USERPROFILE%\.dsh\profiles\web\node_modules\dsh-agy-bridge` 建立指向本仓库的目录链接，并将 `dsh-agy-bridge` 写入 `dsh.profile.bundles`。之后每次修改源码只需执行 `npm run build` 并重启 `dsh web` 即刻生效。

## 接入 Antigravity（AGY 插件方式）

本仓库内置了标准 Antigravity 插件目录 [`agy-plugin/`](agy-plugin/)（包含 `plugin.json`、`mcp_config.json` 与协作技能 `skills/dsh-bridge/SKILL.md`）。

在 Windows 下直接通过目录 Junction 链接到全局插件目录（改源码/Skill 实时同步）：

```powershell
New-Item -ItemType Junction `
  -Path "$env:USERPROFILE\.gemini\config\plugins\dsh-agy-bridge" `
  -Target "D:\coding\dsh-agy-bridge\agy-plugin"
```

也可以按需手动在 `mcp_config.json` 中单独挂载：

```json
{
  "mcpServers": {
    "dsh-agy-bridge": {
      "command": "node",
      "args": ["D:/coding/dsh-agy-bridge/dist/mcp-proxy/index.js"]
    }
  }
}
```

> 若自定义了 `DSH_HOME`，可一并传入环境变量 `DSH_HOME` 或 `DSH_AGY_BRIDGE_DISCOVERY`。重启 `dsh web` 后 `mcp-proxy` 会在下一次工具调用时自动重新读取 discovery 文件并无感重连。
