---
name: cotree.external-cli.external-cli
description: 直接托管并控制全部 9 个外部 Agent CLI（Codex、Claude Code、Antigravity / agy、Gemini、OpenCode、Qwen Code、Kiro、Goose、自定义 ACP）：直调 8 个精简核心工具、原生外部 git worktree 隔离、事件驱动 waitRef 监听，以及多 CLI 自治 Peer Room（一键 preset + 成员简写，无需 CoTree 中间传话）。
---

# 外部 Agent CLI 托管使用指南 (v0.10.2)

**直接通过 `ToolSearch` 调用本插件的 8 个核心工具**，不要再套一层 CoTree 子智能体；所有会话与协作房间都会实时同步到右侧「外部 CLI 侧栏」与主画布「外部 CLI 会话详情」。

## 常用最小调用示例

1. **查可用引擎与模型**（不要先用 Bash 跑 `--version` / `--help`）：
   ```json
   {}
   ```
   → `PluginCoTreeExternalCliInspect`（传 `{"view":"nativeSessions"}` 可查本机原生会话）。

2. **启动单个 CLI 会话**（默认 `interactive` + `full_access` + `autoSubscribe: true`）：
   ```json
   {"engine":"codex","prompt":"修复登录校验并运行单测"}
   ```
   → `PluginCoTreeExternalCliStart`。并行改代码时加 `"isolation":"worktree"`（自动在工作区外 `plugin-worktrees` 建 detached worktree）。低频项（`mode`、`resumeSessionId`、`worktreeBaseRef`、`keepWorktreeOnStop`、`serviceTier`、`command`/`args`/`extraArgs`/`env`、`waitMs`、`autoSubscribe`）放进可选 `advanced: {...}`；`attachments` 只需传 `[{"path":"..."}]`。

3. **事件驱动等待（零轮询）**：
   - `start` / `steer` / `respond` / `handoff` / `room(create)` 默认直接返回 `waitRef`。
   - 独立会话结束当前回复即可自动唤醒；多路并行或需要汇合屏障时直接调 `Task({"action":"wait","targets":[waitRef1, waitRef2]})`。

4. **追问 / 插话 / 切换模型**（忙碌时自动排队，无需单独队列工具）：
   ```json
   {"cliSessionId":"cli_codex_xxx","message":"顺便补一个边界测试"}
   ```
   → `PluginCoTreeExternalCliSteer`（支持 `model`、`reasoningEffort`、`interactionMode: "plan"`、`strategy: "queue"`）。

5. **一键开多 CLI 自治协作房间（零 CoTree 中间传话）**：
   ```json
   {"action":"create","preset":"dev_review","members":["codex","claude"],"task":"实现功能 X 并互相审查直到通过"}
   ```
   → `PluginCoTreeExternalCliRoom`：
   - **预设工作流**：`dev_review`（自动分配 `dev` 可写 + `reviewer` 只读）、`dev_test_fix`（2 人 `dev`/`tester`，3 人 `dev`/`reviewer`/`tester`）、`debate`（轮流讨论，默认只读）。
   - **`members` 支持简写**：直接传引擎名（`"codex"`）或已有会话 ID（`"cli_..."`），也可传对象定制 `alias` / `role` / `canWrite` / `isolation: "worktree"` / `model` / `transport` / `advanced`。
   - **传输自动融合**：`claude`（进程内 SDK MCP）、`codex` 与 ACP 引擎（`127.0.0.1` loopback `peer.bridge` stdio MCP shim）原生使用 `peer_list`/`peer_send`/`peer_ask`/`peer_inbox`/`peer_done`；`antigravity`（`agy`）及中途加入的已有会话诚实降级为 `<<<PEER_SEND ...>>>` 通用信封。
   - **单点唤醒**：创建后用 `Task({"action":"wait","targets":[roomWaitRef]})` 挂起；仅在 `converged`、`tripped`（触发 `maxHops`/`maxWallTimeMs`/`maxNoDiffRounds`）、`needs_intervention` 或成员失败时唤醒 CoTree。
   - **写冲突护栏**：同一目录默认最多 1 个 `canWrite: true` 成员；多写者请配 `isolation: "worktree"`。

## 8 个对模型可见工具

| 工具 | 用途 | 必填参数 |
|---|---|---|
| `PluginCoTreeExternalCliInspect` | 查看 9 引擎状态、`authStatus`、模型目录、托管会话与房间 | 无 |
| `PluginCoTreeExternalCliStart` | 启动托管 CLI（支持 `isolation: "worktree"` 与 `advanced`） | `engine`, `prompt` |
| `PluginCoTreeExternalCliSteer` | 追问/插话/排队，或切换模型、思考深度与 Plan 模式 | `cliSessionId`, `message` |
| `PluginCoTreeExternalCliRespond` | 回应审批（`decision`）或提问（`text` / `answers`；`antigravity` 用 `text`） | `cliSessionId` |
| `PluginCoTreeExternalCliRead` | 读取快照、Transcript、事件或日志尾段；省略 ID 列出全部会话 | 无 |
| `PluginCoTreeExternalCliStop` | `mode: "interrupt"` 软中断（默认）或 `mode: "kill"` 终止进程 | `cliSessionId` |
| `PluginCoTreeExternalCliHandoff` | 将会话结构化上下文跨引擎交接（如 `claude` → `codex`） | `cliSessionId`, `targetEngine` |
| `PluginCoTreeExternalCliRoom` | 多 CLI 自治协作房间（`create`/`status`/`send`/`join`/`leave`/`pause`/`resume`/`close`） | `action` |

*说明：`wait`、`queue`、`fork`、`compact`、`undoTurn`、`importNative`、`listNativeSessions` 已设为 `agentExposure: "never"` 以降低工具干扰；侧栏与全屏详情页中的对应 UI 按钮全部照常可用（需恢复外部会话 ID 可用 `start.advanced.resumeSessionId`）。*

## 严禁伪造能力

- 任何引擎或成员返回 `unsupported: true`、`degradedReason`、`transport: "envelope"` 或 `authStatus.status !== "ok"` 时，必须如实报告，不得假装原生能力已生效或跳过真实验证。
