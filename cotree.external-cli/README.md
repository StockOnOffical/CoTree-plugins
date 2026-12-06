# 外部 Agent CLI 管理器 (`cotree.external-cli` v0.8.8)

以非入侵 CoTree 核心的方式，通过 CoTree Plugin SDK (`manifestVersion: 4`, Service Runtime + `workspaceScope: "control"` + `outputPolicy: "rolling"` + `processEnvironmentInherit` + `session.wake`) 统一托管全部 9 个外部 Agent CLI（**Codex CLI**、**Claude Code CLI**、**Antigravity CLI (`agy`)**、**Gemini CLI**、**OpenCode**、**Qwen Code**、**Kiro CLI**、**Goose**、**自定义 ACP**）及白名单内可选本地 CLI（`aider`/`cline`/`cursor-agent`/`copilot`/`amp`/`droid`）的完整生命周期，并提供**双视图可视化控制面**（右侧 Sidecar 态势栏 + 主画布全屏 Transcript 会话详情页）。

## v0.8.8 变更说明（自 v0.8.5 / v0.8.7 升级）

1. **运行中插话与队列即时发送全链路修复**：
   - 将 `ENGINE_CAPABILITIES.antigravity.midTurnSteer` 修正为 `false`（如实反映 `agy --input-format stream-json` 仅在轮次边界读取下一行 stdin 的协议事实），避免对运行中的 Antigravity 误创建假 Turn #2 并卡在 stdin 缓冲。
   - 修复 `view.queue(action: "promote")` 在 `midTurnSteer: false` 引擎运行中反复重新入队的死循环；默认在运行中升级为 `interrupt_and_resume`（停止当前轮次并通过 `--conversation` / ACP `cancelTurn` 续聊），并在失败时自动回滚队列条目不丢消息。
   - Sidecar 与全屏 Composer 仅在用户实际更改模型/思考深度/权限/Plan/Fast 时随 `view.steer` 携带对应字段，修复 Codex 轮内插话被误判为配置变更而触发中断的问题；同时按引擎能力展示 `插话` / `打断插话` 与 `立即发` / `打断发送`，并即时清理 Codex/Claude 轮内插话后的乐观“发送中…”占位与过期队列提示。
2. **CLI 执行工具详情与输出完整展示**：
   - 将 Antigravity、Codex、Claude、ACP 协议解析层的工具输出上限提升至 `48,000` 字符，保留完整输出供 `blockFullText` 与“展开完整输出”按需拉取；同时修正 ACP `execute` 命令参数与对象/diff 输出提取。
   - 重构工具/命令折叠详情区：在折叠行显示耗时与智能摘要（`manage_task`/`update_steps`/`schedule`/`run_command`/文件路径），展开后展示带复制按钮的 `$ command` 命令栏、可点击跳转 CoTree 编辑器且带行号范围的文件路径芯片、`update_steps` 步骤清单、编辑参数 diff 视图以及带行数/复制的完整执行输出（解除 Sidecar 140px 高度压缩，并修复 `block.status` 切换完成态未重绘详情区的问题）。
3. **视图底色与顶栏统一**：
   - 对齐 CoTree Desktop 的 Focus（浅色 `#ffffff` / 深色 `#1b1c1f`）与 Aurora（`nous`）主题表面色，统一 Sidecar/全屏顶栏与画布背景色，与宿主右侧栏无缝衔接。

## v0.8.7 原子持久化、无损冷分页与内存加固（2026-12-05）

1. **SQLite 原子多键提交与 Sync-Before-Ack 强一致**：
   - 借助 `ControlStore.batch(operations, guards)` 与 `control_state_epoch` 命名空间单调修订水位，将冷页（`tpage:`/`bpage:`）、会话清单（`session:<id>`）、v4 索引（`index`：`activeSessionIds` + 有界 `sessionIds`）与旧页/淘汰会话清理合并为单次 SQLite `BEGIN IMMEDIATE ... COMMIT` 原子事务，根除跨键撕裂、孤页泄漏与删除-重建修订号 ABA 问题。
   - 用户显式变更（`undoTurn`、`setModes`、`delete`、`view.setPreference`）统一采用 **Sync-Before-Ack** 与按会话模块级串行门闸（`withSessionMutationGate`）：所有写入必须先在 SQLite 原子提交成功后再更新内存并返回成功；遇并发修订冲突（`CONTROL_STATE_CONFLICT`）、存储 I/O 或配额错误直接显式拒绝且不篡改内存态、不堆积内存待重试队列。
   - 损坏清单严格隔离于 `quarantinedCorruptSessions`（拒绝变更与冷页回收并报 `EXTERNAL_CLI_MANIFEST_CORRUPT`）；启动遗留孤页扫描采用 fail-closed 策略并附带 `index` + 归属清单修订守卫。
2. **无损冷分页存储、热内存预算与 8 MiB 行缓冲上限**：
   - 超长活跃会话（> `historyLimits.hotWindowTurns`，默认 16 轮，可经 `COTREE_EXTERNAL_CLI_HOT_WINDOW_TURNS` 调整）及超大块正文（>12 KiB）无损落盘至 `tpage:`/`bpage:`（绝不截断 >60 块、长 prompt 或长标题），`view.transcript`、`view.transcriptPage`、`view.blockDetail`、`read(includeTranscript)`、`fork`、`handoff` 与 `undoTurn` 均支持跨重启按需冷读。
   - 终态已结算会话落盘脱水（`turnsColdOnDisk: true`）后迁出活跃 `sessions` Map，并统一受 `historyLimits.maxSessions`（默认 48，活跃/待审批会话由 `activeSessionIds` 独立保护不被淘汰）与全局热历史字节预算 `historyLimits.maxHotHistoryBytes`（默认 16 MiB，含聚焦会话已完成轮次）约束；触及存储配额时按最旧冷页原子回收并如实记录 `historyTruncation`。
   - `stdout`/`stderr` 行缓冲严格受 `COTREE_EXTERNAL_CLI_MAX_LINE_BUFFER_BYTES`（默认 8 MiB）约束，超限单行丢弃并记录 `process.truncated` 诊断。
3. **可配置交互式空闲休眠与严格 `executionSettled` 对账**：
   - 新增 `interactiveIdleTimeoutMs`（默认 `1_500_000` ms / 25 分钟，可经 `COTREE_EXTERNAL_CLI_INTERACTIVE_IDLE_MS` 调整，设为 `0` 关闭）：仅对 `idle`、无待审批干预、无排队消息且已捕获 `externalSessionId` 的交互式会话优雅停机休眠，并在收到 broker 肯定 `executionSettled === true` 回执后才标记结算。
   - 全部适配器停止路径严格校验 `executionSettled`，`CodexSharedHostPool.acquireHost` 在正常同键重试与停机路径统一经只读 `process.list({ requestKey })` 对账收敛 `dispatch_unconfirmed` 代次。

## v0.8.5 变更说明（自 v0.8.4 升级）

1. **彻底根治外部 CLI 流式中间输出重复渲染（全引擎适用）**：
   - 修复 `getOrCreateBlock` 与 `projectBlockForWire` 向 `pendingDeltas` 传入可变 `block` 引用导致首 45ms 内发出 `block.upsert(已含前缀)` + `block.append(同一前缀)` 重复拼接前缀的问题；所有 `block.upsert` 改为不可变快照并在同窗口内折叠后续 `block.append`。
   - 修复 `pushDelta` 在 `coalescePendingDelta` 与 `recordRecentDelta` 间共享可变 `delta` 对象导致第二片被拼接两次（如 `boundaity`）的问题，并将增量重放日志改为提交时不可变追加写（绝不改写已分发条目）。
   - 为 Transcript 增量流引入独立严格单调游标 `deltaSeq` / `latestDeltaSeq` / `afterDeltaSeq`（与时间线 `event.seq` 解耦）；`view.transcript` 读前自动 flush 缓冲增量，主画布与 Sidecar 双视图按 `selectApplicableDeltas` 严格幂等去重并在断层时自动对账，彻底消除切换焦点/标签/热缓存回切重复追加同一段回复的问题。
   - 新增 `reasoning_message` 协议动作，修复 Codex 与 Claude 在流式思考结束后完成帧误发 `reasoning_delta` 导致思考块重复两遍的问题。

## v0.8.4 变更说明（自 v0.8.3 升级）

1. **Codex CLI 0.170+ `approvalPolicy` 兼容与参数校验修复**：
   - 将 `permissionMode: "accept_edits"` 映射为 Codex 0.170+ 合法的 `{ approvalPolicy: "on-request", sandbox: "workspace-write" }`（`codex-cli 0.170.0` 已移除旧 `"on-failure"` 枚举）；移除 manifest `approvalPolicy` 中的废弃值并在运行时归一化遗留 `"on-failure"` → `"on-request"`。
   - 明确 `permissionMode` 描述（非交互/无头引擎如 `antigravity` 在受限模式下会自动拒绝 shell 命令，需按需指定 `full_access`）。
2. **派发前确定性失败归因与订阅生命周期对齐**：
   - `handleStart`/`handleRespond`/`handleStop` 及 `launchEngineProcess` 在真正派发到外部引擎进程/协议前发生的失败统一抛出 `ExternalCliPreDispatchError`（`execution: "not_started", executionSettled: true`），避免把参数/握手失败误标为 `state: "unknown"` 未结算副作用而永久阻断会话持久休眠。
   - 唤醒载荷显式携带 `subscriptionClosed` 与 `cliSessionSettled`，与宿主侧订阅清理及 `Task.list` 终态视图对齐。
   - `start(waitMs > 0)` 初始短等待结束后若会话仍在健康运行，返回 `reason: "running", initialWaitElapsed: true`（不再误报 `reason: "timeout"`）。

## v0.8.3 变更说明（自 v0.8.2 升级）

1. **高并发流式事件合并、字节硬预算与防 `PLUGIN_SERVICE_EVENT_LIMIT` 根治**：
   - `pushDelta` 对同块 `block.upsert`/`block.append`/`block.status` 及 `turn.upsert`/`session.status`/`queue.set`/`interventions.set`/`checkpoint.updated` 全量覆盖合并；`appendBlockText` 越过 `WIRE_BLOCK_OMIT_THRESHOLD`（8 KiB）后节流重型块刷新（500 ms）并切分超大单块。
   - 全部 `events.emit` 统一经 `safeEmitEvent` 与拆批 `flushSessionEmit` 约束在 `<= 256 KiB`（远低于 `maxEventBytes: 2 MiB`），`session.wake` 严格约束在 `<= 48 KiB`，多会话（12+）同时高突发刷屏不触发事件超限雪崩。
   - 为 `blockFullText` 增加单会话（4 MiB）与全局（48 MiB）LRU 上限、为 `recentDeltas` 增加字节上限（512 KiB）、移除 `CodexSharedHost.stderrLineBuffer` 无界增长、按活跃会话数自适应合并/落盘间隔，并将服务配额提升至 `memoryMb: 1024` / `maxPendingCalls: 512` / `maxEventBytes: 2 MiB` / `storage: 32 MiB`。
2. **免 `wait` / 轻量等待体验优化**：
   - `start` / `steer` / `respond` 与带 `prompt` 的 `handoff` 默认自动订阅并附带 `wakeGuidance`；`read` 回显当前调用方的 `activeSubscriptions`；`wait` 对已落盘历史会话返回已结算快照（不再误报 not found）；Agent Run 内显式 `wait(mode="block")` 上限收束至 30 s 并在超时后自动升级为 `event_push` 订阅，避免多会话长期占用 RPC 槽位。

## v0.8.1 变更说明（自 v0.8.0 升级）

1. **派发前确定性拒绝归因修复（`ExternalCliPreDispatchError`）**：对尚未启动外部进程或未发送输入的派发前拒绝（如 `oneshot` 引擎不支持运行中 `steer`、未知/失效会话参数校验等）显式附带 `{ execution: "not_started", executionSettled: true }`，避免 Group Session 中将派发前校验失败误标为 `unknown` 未结算副作用而级联中止同组子任务。

## v0.8.0 变更说明（自 v0.7.5 升级）

1. **事件驱动 `wait(mode="subscribe")` 持续监听（彻底消除 9/10/15 分钟超时上限）**：
   - 新增宿主能力 `session.wake`（仅授权给发起 `start`/`wait` 的 `runId` + `sessionId`，负载严格有界 <= 64 KiB，取消/结束即吊销、零幽灵唤醒）。
   - `wait` 新增 `mode: "subscribe"`：立即返回 `{ ok: true, pending: true, subscriptionId, nextAfterSeq, resume, summary }`；当 CLI 状态变化时，Service 主动发送 `cli.session.updated` 并经宿主唤醒发起等待的 Run/Session，长任务（>20 分钟乃至数小时）无超时、中间零额外模型轮次。
   - 保持 100% 向后兼容：省略 `mode` 默认仍走 `block` 阻塞等待（上限提升至 `870_000` ms，刚好低于宿主 15 分钟硬上限，仅作兼容降级）。
   - 锁定活跃 CLI 进程存在时 Service 不会被 `idleTimeoutMs` 回收。
2. **Agent 工具层与 UI 能力完全对齐（7 → 14 个工具）**：
   - 新增 `handoff`、`fork`、`compact`、`undoTurn`、`queue`（完整 6 动作：`add`/`edit`/`remove`/`clear`/`resume`/`promote`）、`listNativeSessions`、`importNative` 7 个 Agent 工具，全部复用现有 Service handler。
   - `start` / `steer` / `queue` 暴露 `attachments` schema（最多 12 个附件引用）。
   - `inspect` / `start` 描述全面更新为 9 个引擎；全部现有 `view.*` RPC 100% 保留。
3. **可扩展本机 CLI 与诊断增强**：
   - `engine="acp"` 支持 `command` / `args` / `env` 覆盖，解析顺序严格遵循 `settings.customCliAllowlist -> declared nativeExecutables -> 拒绝`，严禁任意绝对路径执行。
   - 新增可选系统 CLI 声明（`aider`、`cline`、`cursor-agent`、`copilot`、`amp`、`droid`，仅 PATH 查找，不硬编码不存在路径）。
   - `inspect` 输出每引擎 `command`、`resolvedPath`、`version`、`authStatus`（`ok`/`missing`/`unverified` + 可执行错误码与修复命令）、`capabilities`、`unsupported` 列表、`optionalExecutables`、`resourceQuotas` 与 `effectiveSettings`。
4. **引擎能力诚实降级（禁止静默 no-op）**：
   - `antigravity`：`stop(mode="interrupt")` 在运行中尝试 `stdin_eof` 软中断并在未确认时返回显式 `unsupported` + `nextAction`；`respond` 不支持结构化决策时返回显式 `unsupported` 并提示使用 `text` 模式。
   - 不支持 `midTurnSteer` 的引擎（`gemini`/`opencode`/`qwen`/`goose`/`acp`）：运行中调用 `steer` 自动降级为 `queue` 并返回 `effectiveStrategy` + `degradedReason`。
   - `reasoningEffort` / `serviceTier="fast"` / `interactionMode="plan"` / `attachments`：支持的引擎（如 `opencode`/`acp` 的 `reasoningEffort`）真实映射，不支持的引擎显式返回 `unsupported: true` + `unsupportedOptions`。
   - `undoTurn` 对非原生回滚引擎明确走 CoTree 隐藏 Git 检查点并标注 `rollbackStrategy`，在主工作区外强制保留 `forceRevertFiles` 护栏。
5. **Manifest `settings` 显式配置**：
   - 声明 `user`/`workspace` 双作用域 `settings`：`allowedWorkspaceRoots`（默认空）、`extraEnvAllowlist`（默认空，仅宿主直接继承，值不进入插件 JS 与日志）、`defaultPermissionMode`（默认 `full_access`，可在插件设置或单会话中切回 `supervised`/`accept_edits`/`auto`）、`acpSilenceTimeoutMs`（默认 900_000，范围 60_000..3_600_000）、`historyLimits`（默认 48/64，上限 500/500）、`acpCommandOverride`、`customCliAllowlist`。
6. **Worker 模板与编排补齐（4 → 11 个内置 Agent）**：
   - 新增 `opencode-worker`、`qwen-worker`、`gemini-worker`、`kiro-worker`、`goose-worker`、`acp-worker` 与通用 `cli-worker`，更新 `coordinator` 覆盖全部 9 个引擎并说明 `handoff` / `fork` 与 `wait(mode="subscribe")` 用法。

## 支持引擎能力矩阵

| 引擎 | 默认命令 | 协议 | 运行中插话 | 软中断 | 结构化审批 | 原生分支 / 回滚 | Reasoning / Fast |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `codex` | `codex` | `codex.app-server.v2.jsonrpc` | 支持 | 支持 | 支持 | 原生 Fork / 原生 Revert | 支持 / 支持 |
| `claude` | `claude` | `claude.agent-sdk.v1` | 支持 | 支持 | 支持 | 原生 Fork / 原生 ResumeAt | 支持 / 支持 |
| `antigravity` | `agy` | `antigravity.stream-json.ndjson` | 不支持（自动升级打断续聊） | `stdin_eof` 探测 + `kill` 回退 | 降级 `text` 帧 | 便携交接 / Git 检查点 | `unsupported` / `unsupported` |
| `gemini` | `gemini` | `acp.v1-v2.jsonrpc` / `stream-json` | 自动降级 `queue` | 支持 | 支持 | 便携交接 / Git 检查点 | `unsupported` / `unsupported` |
| `opencode` | `opencode` | `acp.v1-v2.jsonrpc` / `run` | 自动降级 `queue` | 支持 | 支持 | 原生 Fork / Git 检查点 | 支持 / `unsupported` |
| `qwen` | `qwen` | `acp.v1-v2.jsonrpc` / `stream-json` | 自动降级 `queue` | 支持 | 支持 | 便携交接 / Git 检查点 | `unsupported` / `unsupported` |
| `kiro` | `kiro-cli` | `acp.v1-v2.jsonrpc` | 支持 | 支持 | 支持 | 原生 Fork / Git 检查点 | `unsupported` / `unsupported` |
| `goose` | `goose` | `acp.v1-v2.jsonrpc` | 自动降级 `queue` | 支持 | 支持 | 便携交接 / Git 检查点 | `unsupported` / `unsupported` |
| `acp` | `acp-agent`（可覆盖） | `acp.v1-v2.jsonrpc` | 自动降级 `queue` | 支持 | 支持 | 原生 Fork / Git 检查点 | 支持 / `unsupported` |

## Agent 工具列表（13 个代理可见 + 1 个兼容入口）

`inspect`、`start`、`wait`、`steer`、`respond`、`stop`、`read`、`handoff`、`fork`、`compact`、`undoTurn`、`queue`、`importNative`。代理使用 `inspect({view:"nativeSessions",engine,limit})` 列出可导入的会话；旧 `listNativeSessions` 入口供宿主兼容。默认 inspect 仍返回托管清单。

## 视图控制面

- **右侧 Sidecar 态势栏（`cotree.external-cli.panel`）**：实时展示会话列表、引擎状态、审批处理、快捷插话、单会话删除（卡片删除按钮与内联详情 `...` 菜单）与内联会话详情。
- **主画布会话内容展示页（`cotree.external-cli.transcript`）**：统一 Transcript IR、Markdown 渲染、命令/Diff 折叠卡片、斜杠命令、队列管理、Handoff / Fork / Undo、左侧栏行内及顶栏 `...` 菜单删除会话（失败/已结束会话一键删除，活跃会话二次确认防误删，持久删除不复活）与原始协议帧查看。
