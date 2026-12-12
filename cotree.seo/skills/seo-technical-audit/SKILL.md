---
name: seo-technical-audit
description: 按证据链执行网站技术 SEO 审计：识别栈 -> 静态源码审计 -> 运行态渲染 DOM 与原始 HTML 对比 -> 公网 PageSpeed/CWV -> 输出 P0-P3 优先级清单与验收方案。
---

执行网站技术 SEO 审计时，始终以实际观测证据为依据，不凭猜测编造问题或宣称已修复。

## 标准审计流程

1. **识别站点技术栈与基线**
   - 调用 `PluginCoTreeSeoDetectSite` 扫描工作区配置与目录结构，初始化或更新 `.seo/site.json`。
   - 若返回 `status: "needs_confirmation"`（置信度 `< 0.75` 或存在多模块 Monorepo），向用户确认目标站点根目录、生产主域（`primaryDomain`）与发布通道，不要猜测覆盖配置。

2. **静态源码与配置审计**
   - 调用 `PluginCoTreeSeoAuditStatic` 检查 `robots.txt`、`sitemap` 生成器、元信息/规范链接（`canonical`）、JSON-LD、硬编码 `noindex`、图片 `alt`/尺寸、多语言 `hreflang`、Spring Security 放行规则及 User-Agent 伪装（cloaking）分支。
   - 保留每条问题的 `severity`、`ownerFile`、`evidence`、`proposedChange`、`acceptance`、`rollback`。

3. **运行态审计（原始 HTML vs 渲染 DOM 对照）**
   - 当站点可在本地开发服、预览环境或公网访问时：
     - 优先使用宿主工具（如 `curl -sL -o .seo/cache/raw.html <url>`）抓取未执行 JS 的**原始首次 HTML** 落盘；
     - 调用 `PluginCoTreeSeoAuditRuntime`（传入 `url` 与 `rawHtmlFile: ".seo/cache/raw.html"`），经宿主浏览器（Plane B）采集渲染后 DOM、HTTP 状态码、重定向链与 `X-Robots-Tag`，并计算 `csrHydrationGap`。
   - 对无法观测的环节（如未启动本地服、缺少重定向首跳响应头或私有页面），如实列出缺口与补证步骤，不要从最终 200 推断整条重定向链正常。

4. **公网性能与 Core Web Vitals（公网可达时）**
   - 若页面公网可达，调用 `PluginCoTreeSeoAuditPagespeed` 获取移动端/桌面端 Lighthouse SEO 与 LCP/INP/CLS/TTFB 分数并落盘至 `.seo/snapshots/cwv-YYYY-MM.jsonl`。
   - 对 `localhost` 或内网预览页，不调用 PageSpeed API，如实注明仅完成了本地/预览态检查。

## 优先级分级与交付标准

按以下四个等级汇总可执行清单，并区分**静态推断 / 原始 HTTP 观察 / 渲染后观察**三种来源：

- **P0（可访问与索引事故）**：生产 `robots.txt` 全站 `Disallow: /`、误加全站 `noindex`、canonical/sitemap 指向 `localhost` 或预览域、主路由 5xx/重定向环、Spring Security 将 `/robots.txt` 或 `/sitemap*.xml` 重定向到 `/login`、Cloaking UA 内容分支、CSR-only 导致原始 HTML 无核心正文。
- **P1（抓取与语义）**：缺失 `robots.txt` / `sitemap.xml`、缺失或重复 `<title>` / `<h1>` / `canonical`、缺失 `<html lang>`、软 404、不可抓取的 `javascript:` 链接、客户端注入 canonical/JSON-LD。
- **P2（富结果与元数据）**：缺失 meta description、缺失或语法错误的 JSON-LD、缺失 OpenGraph、`hreflang` 缺 `x-default`、图片缺 `alt`。
- **P3（体验与抓取预算）**：图片缺显式 `width`/`height`（CLS 风险）、未规范化的 `?sort=`/`?filter=` 参数陷阱链接、永久迁移错用 302 跳转。
