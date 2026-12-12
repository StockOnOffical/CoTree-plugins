---
name: seo-code-implementation
description: 按前后端技术栈（Next.js/Nuxt/SPA/Node/Go/Python/Java）安全实施技术 SEO 代码修复，遵循基线记录、最小变更、构建与运行态复核闭环及严格禁止清单。
---

本技能用于指导主模型或 `cotree.seo.seo-coder` 在宿主原生编辑权限下安全修改前后端业务代码。`cotree.seo` 插件仅写 `.seo/**`，不修改业务源码；所有代码修改必须在清晰 Diff 与构建/运行态验证下完成。

## 改码前纪律

1. 先用宿主工具检查当前工作区改动（`git status`）与站点构建/测试脚本，保留无关未提交工作。
2. 对照 `PluginCoTreeSeoAuditStatic` 与 `PluginCoTreeSeoAuditRuntime` 的结果，按 P0 -> P1 -> P2 -> P3 顺序定位每个问题的 `ownerFile`、`proposedChange`、`acceptance` 与 `rollback`。
3. 记录改码前基线（受影响路由、当前状态码/title/canonical/HTML 证据）。高影响规则变更（修改 `robots.txt`、移除 `noindex`、大范围重定向）先向用户确认影响面。

## 主流前后端技术栈实施指南

- **Next.js（App Router）**：
  - 在 `app/layout.tsx` 配置生产 `metadataBase` 与 `title.template`；动态详情页实现 `generateMetadata()` 返回 `title`、`description`、`alternates.canonical`、`openGraph`；
  - 新增 `app/robots.ts` 与 `app/sitemap.ts`（仅输出 HTTP 200 可索引规范页与真实 `lastmod`）；
  - 在 Server Component 中渲染 `<script type="application/ld+json">`（切勿在 `'use client'` 组件导出 `metadata` 或手写 `<head>`）；
  - 永久重定向写入 `next.config.*` 的 `redirects()` 并设置 `permanent: true`（301/308）。
- **Next.js（Pages Router）**：使用 `next/head` 配合 `getStaticProps`/`getServerSideProps` 在服务端输出元数据，避免仅在 `useEffect` 更新。
- **Nuxt 3**：在 `nuxt.config.ts` 配置站点生产 URL；页面用服务端同步执行的 `useSeoMeta()` / `useHead()`；用 `routeRules` 配置 SSR/ISR 与 301 重定向；核查公开内容页未误配 `ssr: false`。
- **React SPA / Vue SPA（Vite/CRA）**：
  - 先基于 `audit_runtime` 的 `csrHydrationGap` 如实向用户呈现 CSR 风险，再按成本分级建议：① 对营销/博客/文档页试点构建期预渲染（`vite-ssg` / prerender）+ 静态 `robots.txt`/`sitemap.xml`；② 边缘层/同仓后端注入首屏 HTML；③ 核心内容路由迁移至 Next.js/Nuxt/Astro。
  - **严禁**仅安装 `react-helmet-async` 在客户端 `useEffect` 修改 `<title>` 就宣称已完成 SPA SEO。
- **Node（Express / Fastify / NestJS）**：在路由或中间件层统一规范化 301/308（协议、www、尾部斜杠，单跳无链），为 `/api`、预览及私有路径下发 `X-Robots-Tag: noindex, nofollow`，流式输出 `/sitemap.xml` 与 `/robots.txt`。
- **Go（Gin / Echo / `net/http`）**：通过 `html/template` 布局注入 `SeoMeta`，JSON-LD 经 `encoding/json` 序列化并转义 `</script>`；永久跳转显式用 `http.StatusMovedPermanently`（301）而非默认 302。
- **Python（Django / FastAPI / Flask）**：Django 复用 `django.contrib.sitemaps` 与基础模板 block；FastAPI/Flask 对 SSR 页面在 Jinja2 布局输出 canonical 与 JSON-LD，纯 API 响应附加 `X-Robots-Tag: noindex`；排查 `APPEND_SLASH` 与反代规则导致的跳转环。
- **Java（Spring Boot）**：Thymeleaf/FreeMarker 公共 layout 注入统一 `SeoMetadata`；`@RestController` 流式输出 sitemap XML；**务必检查 Spring Security，显式放行 `requestMatchers("/robots.txt", "/sitemap*.xml").permitAll()`**，防止爬虫被 302 重定向到 `/login`。

## 严格禁止清单（Do Not List）

1. **禁止未经确认修改线上 URL 结构**；若必须变更路径，必须同步提供 1:1 301/308 重定向映射。
2. **禁止盲目移除 `noindex` 或放开鉴权路由**：后台、登录、个人中心、购物车、站内搜索结果页与 staging 环境必须维持保护或 `noindex`。
3. **禁止把 `localhost`、`127.0.0.1` 或预览域名写死进 `canonical`、`metadataBase` 或 `sitemap.xml`**，也禁止直接信任请求 `Host` 头拼接生产 canonical。
4. **禁止任何黑帽或 Cloaking**：严禁按 `Googlebot`/`Baiduspider` UA 返回不同正文、隐藏文字或与可见内容不符的 JSON-LD。
5. **禁止仅凭「文件已修改」宣称优化生效**。

## 改码后验收闭环

1. 运行站点真实构建与相关测试（如 `pnpm build` / `next build` / `go test` / `pytest` / `mvn test`）。
2. 重新运行 `PluginCoTreeSeoAuditStatic` 确认目标 P0/P1 缺陷归零。
3. 启动本地/预览服务，抓取原始 HTML 并调用 `PluginCoTreeSeoAuditRuntime` 复核首页、列表页、详情页及 404 页的真实渲染结果；若环境无法运行构建或浏览器，明确报告未验证缺口。
