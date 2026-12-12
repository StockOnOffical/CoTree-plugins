# CoTree SEO 插件 (`cotree.seo` v0.2.0)

`cotree.seo` 是面向 CoTree 的端到端网站 SEO 工具集、规范技能包与桌面端运维工作台，覆盖：

- **技术 SEO 审计与 Monorepo 支持**：框架指纹识别（支持 `siteRoot` 指定 Monorepo 子应用根目录）、静态源码 P0–P3 缺陷扫描（含防作弊/Cloaking 检出）、运行态渲染 DOM vs 原始 HTML（CSR 水合缺口对比）、Google PageSpeed Insights v5 与 Core Web Vitals 快照。
- **原生对话内联富卡片（`ToolResult.presentation`）**：所有用户可见工具均返回经校验的 `UiBlockDocument`，在 CoTree Desktop 中直接渲染 KPI 指标、可搜索排序问题表、Raw vs Rendered 对比卡、Lighthouse / CWV 图表、内链拓扑图与快捷操作按钮（打开源码文件、填入修复指令）。
- **内容生产护栏与人工审签发布**：文章草稿与护栏自检（密钥泄露拦截、关键词密度、n-gram 查重、Schema 一致性）、内容哈希冻结与人工审批（`requiresApproval: true` 或 GitHub PR 实审）、宿主 Automation 定时发布、幂等发布与 `publish_unconfirmed` 故障对账、发布后线上实测核对与 IndexNow / GSC / 百度索引提交流水线。
- **持续 SEO 运维闭环（P2）**：关键词簇与防自相残杀（`plan_keywords`）、301/410 重定向图校验与多框架只读配置导出（`redirect_manage`）、内链拓扑/孤儿页/死链/抓取深度检测（`links_check`）、GSC OAuth / CSV 排名快照与 28 天衰减/近首页机会词监测（`track_metrics`）、四层证据链周期汇总报告（`report`）。
- **Desktop SEO 工作台面板（`ui.views`）**：自包含 4 标签页 Code View（`connect-src: none` 零外链 CSP，自适应亮暗主题），包含**站点健康总览**、**内容日历与审核台**、**发布与索引账本（含未确认发布高危警报）**、**定时与配置（Bridge v2 工作区配置编辑）**。所有变更操作一律通过 `composer.insert` 回流当前会话，绝不绕过主会话与人工审批门禁。

## 内置组件一览

### 工具（16 个）

| 源工具名 | 规范工具名 | 能力概述 |
| --- | --- | --- |
| `detect_site` | `PluginCoTreeSeoDetectSite` | 识别站点前后端框架、Monorepo `siteRoot`、SSR/CSR 能力并生成 `.seo/site.json` |
| `audit_static` | `PluginCoTreeSeoAuditStatic` | 静态源码 P0–P3 技术 SEO 审计（robots/sitemap/canonical/JSON-LD/hreflang/cloaking） |
| `audit_runtime` | `PluginCoTreeSeoAuditRuntime` | 运行态渲染 DOM、响应头检查及原始 HTML vs 渲染 DOM CSR 水合缺口对比 |
| `audit_pagespeed` | `PluginCoTreeSeoAuditPagespeed` | 查询 Google PageSpeed Insights v5 与 CWV（LCP/INP/CLS/TTFB）并记录趋势快照 |
| `article_manage` | `PluginCoTreeSeoArticleManage` | 管理文章草稿、执行内容护栏自检、冻结 `contentHash` 提交审核与归档 |
| `approve_article` | `PluginCoTreeSeoApproveArticle` | 人工审批卡确认或 GitHub PR 实审核验并绑定 `approvedContentHash`（`requiresApproval: true`） |
| `schedule_publish` | `PluginCoTreeSeoSchedulePublish` | 通过宿主 `Automation`（`CronJobService`）创建、改期、取消单次定时发布或周期巡检 |
| `publish_execute` | `PluginCoTreeSeoPublishExecute` | 幂等发布（GitHub PR 条件合并 / Plane C 交接包）、到期批处理与 `publish_unconfirmed` 对账 |
| `verify_release` | `PluginCoTreeSeoVerifyRelease` | 独立核对合并/部署、线上公网 HTML、canonical、robots 与生产 sitemap 证据 |
| `submit_indexing` | `PluginCoTreeSeoSubmitIndexing` | 向 IndexNow、GSC Sitemaps/Inspection、合规 Google Indexing API 或百度交接提交通知 |
| `plan_keywords` | `PluginCoTreeSeoPlanKeywords` | 管理 `.seo/keywords.json` 关键词簇、1:1 防冲突、跨文章蚕食检查与内链锚文本推荐 |
| `redirect_manage` | `PluginCoTreeSeoRedirectManage` | 管理 `.seo/redirects.json`、检测自环/循环/多跳链与归档漏配、只读导出多框架片段 |
| `links_check` | `PluginCoTreeSeoLinksCheck` | 构建内链图谱并检测孤儿页、死链、不可抓取链接、超深页面与泛化锚文本 |
| `track_metrics` | `PluginCoTreeSeoTrackMetrics` | 同步 GSC OAuth 或导入 CSV/JSON 排名快照，检测 28 天流量衰减与 5–20 位潜力词 |
| `report` | `PluginCoTreeSeoReport` | 汇总技术健康、内容流水线、发布索引账本与搜索表现生成四层证据链周期报告 |
| `workbench_snapshot` | `PluginCoTreeSeoWorkbenchSnapshot` | 仅供桌面端 SEO 工作台调用的只读工作区状态聚合器（`agentExposure: "never"`） |

### 技能（4 个）

- `cotree.seo.seo-technical-audit`：技术 SEO 证据链审计规范
- `cotree.seo.seo-code-implementation`：跨前后端框架 SEO 安全改码规范
- `cotree.seo.seo-content-pipeline`：内容护栏、人工审签、定时发布与索引流水线规范
- `cotree.seo.seo-ongoing-maintenance`：关键词规划、301/410 重定向、内链巡检、排名衰减与周月报运维规范

### 专员 Agent（3 个）

- `cotree.seo.seo-auditor`（`read_only`）：只读技术 SEO 审计专员
- `cotree.seo.seo-coder`（`workspace_write`）：框架原生 SEO 代码实现与复核专员
- `cotree.seo.seo-editor`（`workspace_write`）：关键词规划、合规文章起草与衰退内容刷新专员

### 桌面端工作台（1 个 Code View）

- `cotree.seo.workbench`（`desktop.surface.primary`，命令 `cotree.seo.open-workbench`）：可在已加载插件菜单或命令面板中直接打开。

## 数据目录与安全边界

- 所有状态均落盘至工作区可配置目录（默认 `.seo/`，可在设置中切换为 `seo/`），业务源码目录仅声明只读权限（支持 Monorepo `apps/**`、`packages/**`、`web/**` 等目录），代码改造由主会话/专员经正常写审批完成。
- 凭据（`SEO_PAGESPEED_API_KEY`、`SEO_GITHUB_TOKEN`、`SEO_GSC_OAUTH`）仅由宿主安全凭据代理向精确白名单域名注入，绝不落盘至工作区。
- 严格区分四层独立事实：**发布派发回执 ≠ 线上实测生效（`verify_release`）≠ 搜索引擎已收录（`submit_indexing`）≠ 搜索排名与点击表现（`track_metrics`）**。
