---
name: cotree.seo.seo-ongoing-maintenance
description: 网站 SEO 持续运营与日常维护 SOP：关键词集群与蚕食防治、301/410 重定向治理与配置片段导出、内链图谱与孤岛巡检、GSC/CSV 排名快照与衰退刷新、周期性四层证据链体检报告。
version: 0.2.0
---

本技能规范站点上线后的持续 SEO 运营与周期巡检流程。始终基于真实落盘快照与受控证据行动，严禁编造流量指标或跳过核对步骤直接覆盖线上配置。

## 1. 关键词集群规划与蚕食防治（`PluginCoTreeSeoPlanKeywords`）

1. **一词一页（1:1 映射）**：在 `.seo/keywords.json` 中通过 `action: "upsert"` 维护 `primaryKeyword`、`secondaryKeywords`、`intent`（`informational|commercial|transactional|navigational`）、`targetUrl`、`priority`（`P0-P3`）与 `articleId`。工具默认阻止主词或目标 URL 冲突，除非显式确认并记录 `allowOverride: true` 告警。
2. **开写前与月度蚕食检查**：运行 `action: "check_cannibalization"`（可传 `candidateKeyword` / `candidateUrl` 预检），自动交叉比对 `keywords.json` 与 `.seo/articles/` 活跃稿件，识别：
   - **High**：不同 URL 争抢同一归一化主关键词，或同一 URL 被不同主关键词声明；
   - **Medium**：不同页面主词 token/bigram 重叠度 `>= 0.6`。
   发现高危冲突时，合并目标页并配合 301 重定向，或重新划分搜索意图。
3. **上下文内链建议**：运行 `action: "suggest_internal_links"`（可指定 `articleId`、`sourceText` 或全站扫描），自动排除自链与已存在链接，按主/副词命中与主题相关度输出锚文本与目标页建议。

## 2. 301/410 重定向治理与只读片段导出（`PluginCoTreeSeoRedirectManage`）

1. **URL 迁移与下线必记账**：任何公开 URL 改名或文章归档，必须先通过 `action: "upsert"` 在 `.seo/redirects.json` 登记 `301`/`308`（永久迁移）或 `410`（永久下线）。工具会自动拦截直接自循环（`SEO_REDIRECT_SELF_LOOP`）并提示非生产目标域名。
2. **图校验（防环防链防漏）**：上线前运行 `action: "validate"` 检查：
   - 自循环与多跳重定向环（`A -> B -> A`）；
   - 多跳重定向链（`A -> B -> C`，按提示压平为 `A -> C`）；
   - 重复 `from`、非生产域名目标、`410` 残留 `to` 字段；
   - `.seo/articles/` 中已归档且配置了 `archiveRedirectTo` / `archiveGone410` 但尚未写入 `redirects.json` 的遗漏项。
3. **只读导出配置片段**：确认无环/无链后，运行 `action: "export"`（支持 `nextjs`、`nuxt`、`nginx`、`netlify`、`vercel` 或 `all`）。**严禁将导出动作视为自动改码**：该工具只生成只读配置片段，必须经人工审阅与 Git 版本控制合并到站点配置文件，并在部署后实测 HTTP 状态码。

## 3. 内链图谱、孤岛页与抓取深度巡检（`PluginCoTreeSeoLinksCheck`）

1. **定期构建全站内链快照**：运行 `PluginCoTreeSeoLinksCheck` 扫描工作区路由/模板文件（HTML/JSX/TSX/Vue/Svelte/Astro/Markdown）及 `.seo/articles/*/draft.md`，同时关联 `redirects.json`，落盘 `.seo/snapshots/crawl-graph.json`。
2. **重点清理四类结构隐患**：
   - **Broken Links（死链 / 指向 410）**：优先修复源码或草稿中的失效内链；
   - **Orphan Pages（孤岛页）**：除首页外入链为 `0` 的页面，结合 `suggest_internal_links` 补充导航或正文内链；
   - **Deep Pages（深度超标）**：距首页跳数超过 `maxDepth`（默认 `3`）的核心内容页，应通过专题枢纽页或分类页压平层级；
   - **Non-Crawlable & Redirected Internal Links**：清理 `javascript:` / `#` 空链，将指向旧 URL 的站内链接直接更新为最终规范 URL，并降低“点击这里 / read more”等泛化锚文本比例。

## 4. 排名快照采集、28 天衰退检测与机会词刷新（`PluginCoTreeSeoTrackMetrics`）

1. **两种真实数据入口（绝不伪造 0 值）**：
   - **GSC API**：配置 `SEO_GSC_OAUTH` 密钥后运行 `action: "sync_gsc"` 拉取最近 28 天 `page + query` 维度数据并追加到 `.seo/snapshots/rankings-YYYY-MM.jsonl`。若返回 `SEO_GSC_AUTH_EXPIRED`（Google OAuth token 约 1 小时过期）或 `SEO_GSC_AUTH_MISSING`，明确引导用户刷新凭证或改用 CSV 导入，绝不静默降级或编造数据。
   - **CSV / JSON 快照导入**：若未配置 OAuth，从 Google Search Console 导出 CSV 后运行 `action: "import_snapshot"`（传入 `csvText` 或 `rows` 及 `periodStart`/`periodEnd`），格式非法行会被拒绝或在 `skipInvalidRows: true` 下显式汇报跳过。
2. **衰退检测与近首页机会词（Position 5–20）**：
   - 至少积累两个周期快照后运行 `action: "detect_decay"`：识别点击量下降 `>= 25%`（基准点击 `>= 10`）或平均排名下滑 `>= 3.0` 位的衰退页面（自动关联 `.seo/articles/` 稿件），同时列出当前周期排名 5–20 位且曝光 `>= 50` 的高潜力机会词。
   - 仅在用户确认需要安排内容更新时传 `markArticlesNeedsRefresh: true`，将已发布且衰退的文章转为 `needs_refresh` 并刷新 `calendar.json`，随后按内容流水线重新编辑、质检、审签与发布。

## 5. 周期性 SEO 体检与运营周/月报（`PluginCoTreeSeoReport`）

- 定期运行 `PluginCoTreeSeoReport` 汇总全站状态并归档到 `.seo/reports/YYYY-MM-DD.md` 与 `.json`。
- 报告严格拆分四层独立证据：
  1. **Technical Health**：静态源码审计、运行态渲染/CSR 差距、Core Web Vitals；
  2. **Content Pipeline & Governance**：各状态文章分布、待审稿、排期队列、待刷新文章；
  3. **Publishing & Indexing Ledger**：已核对上线、待核对、**未确认发布（`publish_unconfirmed`，必须先只读探测再对账）**与索引通知回执；
  4. **Operations & Observed Search Performance**：词库、重定向、内链图谱与真实观测到的搜索点击/曝光变化（无快照时明确标为 `not_observed`）。

## 6. 真实性与边界纪律（强制遵守）

- **绝不编造指标**：缺少 GSC 快照、CWV 或审计记录时，明确报告“未观测（not observed）”及采集方式，不填补虚假 `0` 值或估算流量。
- **绝不混淆四层状态**：**发布派发回执 ≠ 线上实测生效（`verify_release`）≠ 搜索引擎已收录（`submit_indexing` 仅证明收到通知）≠ 自然搜索排名与点击表现**。
- **绝不越权改写业务配置**：`redirect_manage(action="export")` 仅输出只读片段，站点源码和部署配置修改仍需按 `seo-code-implementation` 规范经版本控制与构建复核完成。
