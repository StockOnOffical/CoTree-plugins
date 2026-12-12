# 外部 Agent CLI 管理器 (`cotree.external-cli` v0.10.2)

以非入侵 CoTree 核心的方式，通过 CoTree Plugin SDK (`manifestVersion: 4`, Service Runtime + `workspaceScope: "control"` + `outputPolicy: "rolling"` + `processEnvironmentInherit` + `session.wake` + `peer.bridge` + `workspace.worktree`) **直接托管**全部 9 个外部 Agent CLI（**Codex CLI**、**Claude Code CLI**、**Antigravity CLI (`agy`)**、**Gemini CLI**、**OpenCode**、**Qwen Code**、**Kiro CLI**、**Goose**、**自定义 ACP**）及白名单内可选本地 CLI（`aider`/`cline`/`cursor-agent`/`copilot`/`amp`/`droid`）的完整生命周期，并提供**双视图可视化控制面**（右侧 Sidecar 态势栏 + 主画布全屏 Transcript 会话详情页）。

## v0.10.2 变更说明

- **模型工具面大幅瘦身（14 → 8 个可见工具，模型侧 `name+description+inputSchema` 体积直降 53.7%：`32,265 → 14,948` 字符；完整声明 `35,864 → 17,734` 字符，`-50.6%`）**：
  - 仅保留 8 个高频/核心工具对模型可见：`inspect`、`start`、`steer`、`respond`、`read`、`stop`、`handoff`、`room`，并补齐精准 `discovery.intents`；所有工具 `description` 压缩至 220 字符以内，彻底消除宿主 512 字符安全截断。
  - 将 7 个低频/偏 UI/冗余工具设为 `agentExposure: "never"`（`wait`、`queue`、`fork`、`compact`、`undoTurn`、`importNative`、`listNativeSessions`），**全部底层 handler、直调兼容与面板 `view.*` UI 按钮 100% 保留**。
- **`start` 与 `room` 成员参数分层**：`start` 顶层仅保留 10 个常用字段 + 可选 `advanced` 对象（后端 `handleStart` 仍同时兼容旧扁平顶层参数）；`attachments` 放宽为仅 `path` 必填（自动补全 `fileName` 与 `attachmentId`）。
- **`room` 支持一键简写（纯结构化预设展开）**：`create` 支持 `members: ["codex", "claude"]`（或已有 `"cli_..."` 会话 ID）+ 顶层 `task` 简写，按 `preset` 自动分配 `alias`、`role`、`canWrite` 与首轮 `kickoff`；`join` 同步支持简写与可选 `alias`；校验报错附带活跃房间/别名列表与最小可复制 JSON 示例。
- 补齐 [index.ts](src/index.ts) 中遗漏的 `room` fallback 委托注册。

## v0.10.1 变更说明

- **ReUI（`base-nova` × CoTree · Focus）双视图视觉与空间升级**：移除紫色主色，改为浅/深双主题自适应中性墨色主操作（`#18181b` / `#eceef2`）与克制钢蓝语义色；侧栏头部压缩为紧凑 2 行 + ReUI 线型标签页；新建面板默认收起由页头唯一 `+ 新建` 主按钮展开；会话列表升级为 ReUI `Frame stacked` 单外框 + `1px` 分隔线高密度行布局（整行点击进入详情，移除每行重复实心按钮，精简活跃行元信息防止挤压截断）；修复 `peer-rooms` 样式变量并优化窄侧栏 `peer_message` 跳转按钮对齐。
- **全屏 Transcript 左侧会话栏支持拖拽调宽**：新增 `#rail-resizer`（`208–440px`、`localStorage` 持久化、双击重置、方向键微调）。

## v0.10.0 变更说明（自 v0.8.8 升级）

1. **彻底去套娃化：移除全部 11 个冗余 CLI 智能体模板（`11 → 0`）**：
   - 关闭 `capabilities.agents: false` 并移除全部 `*-worker` / `cli-worker` / `coordinator` 包装模板及多余 `permissions.tools`（`SessionQuery`/`SessionMessage`/`SessionControl`/`SessionWorktree`）。
   - CoTree 主会话或任意普通子会话直接通过 `ToolSearch` 调用插件工具即可并行启动/管理全部 9 个外部 CLI，不再先启 CoTree 子智能体再去套壳调用 CLI 智能体。
2. **原生 `git worktree` 隔离（`start` 与 `room` 内联成员均支持）**：
   - 新增宿主能力 `workspace.worktree`：为插件分配位于被追踪代码库**外部**的隔离目录（`<agentDir>/plugin-worktrees/<pluginId>/<serviceId>/<cliSessionId>`），自动加入该 Service 的受控 `allowedWorkspaceRoots`。
   - 调用 `start({ engine, prompt, isolation: "worktree", worktreeBaseRef?, keepWorktreeOnStop? })` 即可直接拿到独立 detached `git worktree` 并行执行，默认保留以便审阅合并，删除会话或显式传 `keepWorktreeOnStop: false` 时自动清理。
3. **统一 `Peer Hub` 多 CLI 自治协作房间（融合 Workflow + Envelope + Peer-Bus MCP，零 CoTree 中间传话）**：
   - 新增聚合工具 **`room`**（`create` / `status` / `send` / `join` / `leave` / `pause` / `resume` / `close`），所有 CLI-to-CLI 互传均在 `cli-runner` 内部直接路由，**中间 N 轮零 CoTree 主模型轮次与 Token 消耗**。
   - **三种适配器共享同一内核与护栏**：
     - **Workflow 工作流环（方案 3）**：内置预设 `dev_review`、`dev_test_fix`、`debate` 及自定义结构化边（`turn_completed` / `review_changes_requested` / `review_approved`，不依赖自然语言正则猜测）。
     - **Envelope 通用信封协议（方案 1）**：9/9 全引擎开箱即用，支持显式 `<<<PEER_SEND to="..." kind="request|reply|handoff|review|done" verdict="approved|changes_requested">>>...<<<END_PEER_SEND>>>` 块。
     - **Peer-Bus MCP 原生工具（方案 2）**：暴露 `peer_list` / `peer_send` / `peer_ask` / `peer_inbox` / `peer_done` 5 个工具：
       - **Claude Code（interactive）**：基于 `@anthropic-ai/claude-agent-sdk` `createSdkMcpServer` 进程内直连，零端口零子进程。
       - **Codex / ACP（Gemini/OpenCode/Qwen/Kiro/Goose/自定义 ACP）/ Claude oneshot**：通过宿主受控 `peer.bridge`（仅监听 `127.0.0.1` 随机端口 + 每成员 256-bit 随机 Bearer Token + 256 KiB 有界负载 + Service 停止自动销毁）与内置轻量 stdio MCP shim（`dist/peer-mcp-shim.mjs`）直连。
       - **Antigravity (`agy`)**：无单会话 `--mcp-config` 开关（不污染用户全局配置），诚实降级为 `envelope` 传输并在 `room.status` 如实标注 `transportReason`。
   - **完整护栏**：`maxHops`（默认 8，上限 32）、`maxWallTimeMs`（默认 30 分钟）、`maxNoDiffRounds`（可选 Git 无变更熔断）、短窗内容哈希去重、`peer_ask` 有向等待图环路死锁检测、同目录多写者冲突护栏（默认禁止 >1 个可写成员共享同一目录，要求 `isolation: "worktree"` 或 `canWrite: false`）、以及人工 `view.steer` 时自动暂停房间转发。
   - **房间级单点唤醒**：`room(action="create")` 返回单个 `subscriptionId` + `waitRef`（配合 `Task({ action: "wait", targets: [waitRef] })`），**仅在收敛（`converged`）、熔断（`tripped`）、成员待审批（`needs_intervention`）或异常失败时唤醒 CoTree**。
4. **双视图 UI 升级**：
   - 右侧 Sidecar 与全屏 Transcript 均新增 **自治协作房间卡片区**（`Hop X/Y`、状态徽章、成员传输标记 `MCP/信封`、一键 **暂停 / 恢复 / 查看消息流 / 停组并关闭**）、启动器 `isolation: "worktree"` 选项、全屏页 **新建协作房间向导**、**跨会话消息流弹窗（含人工插话）**，以及 Transcript 内带方向徽章和 **一键跳转对方会话** 的 `peer_message` 卡片。
   - 保留全部现有 `view.*` RPC 与全部历史能力（默认 `full_access` 权限、单会话删除、事件驱动 `waitRef`、`handoff`/`fork`/`compact`/`undoTurn`/`queue`/`importNative`）。

## Agent 工具列表（15 个声明：8 个对模型可见 / 7 个 `agentExposure: "never"`）

- **对模型可见（8）**：`inspect`（支持 `view="nativeSessions"`）、`start`（支持 `isolation="worktree"` 与 `advanced`）、`steer`、`respond`、`read`、`stop`、`handoff`、`room`（支持 `members` 简写与 `task`）。
- **隐藏兼容 / 仅 UI（7，`agentExposure: "never"`）**：`wait`、`queue`、`fork`、`compact`、`undoTurn`、`importNative`、`listNativeSessions`（面板 `view.*` 与直调保持完全兼容）。
