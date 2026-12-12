---
name: seo-content-pipeline
description: 执行 SEO 文章完整流水线：起草与护栏自检 -> submit_review 冻结哈希 -> 人工审批卡或 GitHub PR 审核 -> 宿主 Automation 定时发布 -> 幂等发布与对账 -> 线上页面与 sitemap 核对 -> IndexNow 索引提交。
---

本技能规范文章生产、人工审核、定时发布、发布后验证与索引通知的完整证据链。严禁跳过审核、自批稿件或盲目重试未确认发布。

## 1. 起草、护栏与提审

1. 确认 `.seo/site.json` 已建立生产主域（`primaryDomain`）、默认时区与发布适配器。
2. 调用 `PluginCoTreeSeoArticleManage(action: "create")` 创建草稿，或 `action: "update"` 迭代正文。文章必须包含真实面向读者的信息增益、可核对的一手来源（`sources[]`）、唯一 H1、图片 `alt`、至少 2 条相关内链，严禁堆词、近重复洗稿或写入任何密钥。
3. 调用 `PluginCoTreeSeoArticleManage(action: "submit_review")`：插件自动执行全量护栏（敏感信息扫描、关键词密度、站内 n-gram 查重、主词/URL 冲突、Schema 与正文一致性、日配额检查），全部 Blocker 通过后冻结 `contentHash` 并将状态转为 `pending_review`。

## 2. 跨天人工审核（严禁模型自批）

- 提审后将 `.seo/articles/<articleId>/draft.md` 路径与护栏报告交给人类编辑审阅，当前会话正常结束，**不要使用短时 `approvals.request` 挂起等待跨天回复**。
- 当用户明确指示批准（或编辑已在受保护 GitHub PR 上完成 Approve）后：
  - 本地审批模式：调用 `PluginCoTreeSeoApproveArticle({ articleId, expectedContentHash, mode: "local_approval" })`，由宿主弹出不可伪造的审批确认卡，冻结 `approvedContentHash` 与审批有效期窗口；
  - GitHub PR 模式：调用 `PluginCoTreeSeoApproveArticle({ articleId, expectedContentHash, mode: "github_pr", repo, prNumber })`，由插件直连 `api.github.com` 校验真实人工 Review 与变更文件白名单。
- 审核通过后若正文被修改 1 字节，内容哈希漂移会自动阻断发布（`SEO_CONTENT_HASH_DRIFT`）并退回 `pending_review`，必须重走审稿。

## 3. 定时发布（基于宿主 Automation）

- 默认采用**单篇一次性任务**：调用 `PluginCoTreeSeoSchedulePublish(action: "schedule_article", articleId, publishAt, timezone)`，在宿主 `CronJobService` 创建 `{ kind: "once", runAt }`、`target: { kind: "task_session" }` 的持久定时任务。
- 改期（`reschedule_article`）或取消（`cancel_article`）始终携带最新 `expectedRevision`；若改期超过已审有效期窗口，必须重新人工审签。
- 向用户说明边界：定时触发依赖 Desktop 或 Serve 在线；离线错过时间点时，宿主重启后会补跑一次；卸载插件不会删除宿主已保存的定时任务。

## 4. 幂等发布与异常对账

1. 到点唤醒或立即发布时调用 `PluginCoTreeSeoPublishExecute(action: "execute", articleId, expectedContentHash)`：
   - `github_pr` 适配器执行按 `expectedHeadSha` 的条件合并；
   - `git_static` / `mcp_bridge` / `workspace_cli_adapter` 生成校验后的暂存包（`.seo/publish-queue/<articleId>/`）与 `handoffPlan`，交由主模型或用户 MCP 在原宿主权限下执行，完成后必须回填 `action: "record_handoff_receipt"`。
2. **绝不盲目重试 `publish_unconfirmed`**：若发生超时、断连或 5xx 导致状态变为 `publish_unconfirmed`，先执行只读探测（查询 PR 是否已合并、目标仓库/CMS 是否已生成该条目），再调用 `action: "reconcile_unconfirmed"` 显式收敛为 `published_pending_verify` 或退回 `approved`。
3. 发布派发成功**只代表进入 `published_pending_verify`（待核对）**，不等于线上已生效。

## 5. 发布后核对与索引通知

1. 调用 `PluginCoTreeSeoVerifyRelease({ releaseId })` 依次核对：合并/提交证据、部署状态（若可用）、公开页 HTML（标题/正文特征、规范 `canonical`、无 `noindex`）以及生产 `sitemap.xml` 收录。若 CDN 缓存未更新，保持 `published_pending_verify` 并稍后用同一 `releaseId` 复核。
2. 仅在 `verify_release` 确认进入 `published` 后，调用 `PluginCoTreeSeoSubmitIndexing`：
   - **IndexNow（MVP 默认）**：仅提交本次新增/更新的规范 URL，不提交整站 sitemap；核验 `<key>.txt` 后记录 200/202 回执；
   - **Google**：普通文章走 Sitemap / GSC Sitemaps API（旧版 sitemap ping 已于 2023-06 废弃）；Google Indexing API 仅用于 `JobPosting` / `BroadcastEvent`；
   - **百度**：通过 `channel: "baidu_handoff"` 生成 Plane C 受控命令（从 `$env:SEO_BAIDU_TOKEN` 读取，严禁泄露 token 到日志或文件），执行后用 `baidu_record_receipt` 入账。
3. **证据归因纪律**：向用户汇报时严格区分三层事实——**发布/提交回执 ≠ 搜索引擎已抓取收录 ≠ 自然搜索排名与流量**。
