import { buildPluginToolName } from "@cotree/plugin-sdk";
import { DEFAULT_SEO_SETTINGS, PLUGIN_ID, PLUGIN_VERSION } from "./shared.js";

const nonEmptyStr = { type: "string", minLength: 1, maxLength: 4000 };
const shortId = { type: "string", minLength: 1, maxLength: 128 };
const slugSchema = { type: "string", minLength: 1, maxLength: 140 };
const urlSchema = { type: "string", minLength: 4, maxLength: 2048 };
const pathOrUrlSchema = { type: "string", minLength: 1, maxLength: 2048 };
const relPathSchema = { type: "string", minLength: 1, maxLength: 512 };
const stringArray = (maxItems = 50) => ({
  type: "array",
  maxItems,
  items: { type: "string", minLength: 1, maxLength: 2048 }
});
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false
});

const readWriteFilePerms = [{ name: "file.read" }, { name: "file.write" }];
const readWriteNetworkPerms = [{ name: "file.read" }, { name: "file.write" }, { name: "network" }];

export const SEO_READ_PATHS = [
  ".seo/**",
  "seo/**",
  "package.json",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "index.html",
  "robots.txt",
  "sitemap.xml",
  "*.config.*",
  "next.config.*",
  "nuxt.config.*",
  "astro.config.*",
  "vite.config.*",
  "svelte.config.*",
  "hugo.*",
  "docusaurus.config.*",
  "gatsby-config.*",
  "eleventy.config.*",
  "mkdocs.yml",
  "go.mod",
  "pyproject.toml",
  "requirements.txt",
  "pom.xml",
  "build.gradle*",
  "composer.json",
  "vercel.json",
  "netlify.toml",
  "_redirects",
  ".env.example",
  ".github/workflows/**",
  "app/**",
  "pages/**",
  "src/**",
  "content/**",
  "docs/**",
  "public/**",
  "static/**",
  "templates/**",
  "views/**",
  "apps/**",
  "packages/**",
  "web/**",
  "frontend/**",
  "backend/**",
  "server/**",
  "services/**",
  "site/**",
  "client/**"
];

export const SEO_WRITE_PATHS = [".seo/**", "seo/**"];

export const SEO_ALLOW_DOMAINS = [
  "www.googleapis.com",
  "api.indexnow.org",
  "searchconsole.googleapis.com",
  "indexing.googleapis.com",
  "api.github.com"
];

export const SEO_SECRETS = [
  "SEO_PAGESPEED_API_KEY",
  "SEO_GITHUB_TOKEN",
  "SEO_GSC_OAUTH"
];

export function createManifest() {
  const tools = [
    {
      name: "detect_site",
      description:
        "Inspect workspace config and layout files to identify web framework, router mode, SSR/SSG/CSR capability, CMS/CI hints, and existing SEO assets. Writes <seoDir>/site.json when confidence >= 0.75 or forceWrite=true; returns needs_confirmation below 0.75 instead of guessing.",
      inputSchema: obj({
        siteId: shortId,
        siteRoot: relPathSchema,
        primaryDomain: urlSchema,
        defaultLocale: shortId,
        timezone: shortId,
        writeProfile: { type: "boolean" },
        forceWrite: { type: "boolean" },
        verifiedByUser: { type: "boolean" },
        seoDirOverride: { type: "string", enum: [".seo", "seo"] }
      }),
      permissions: readWriteFilePerms,
      agentExposure: "auto",
      riskLevel: "low",
      idempotent: true,
      requiresApproval: false,
      timeoutMs: 20000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Detect Site Stack", summary: "Fingerprint framework, router, CMS and SEO baseline" },
      discovery: {
        intents: [
          "detect website framework stack and SEO configuration",
          "initialize site SEO profile and recommended publish adapter",
          "识别网站前后端框架、路由模式并初始化 SEO 站点档案"
        ],
        operations: ["read", "analyze"],
        objects: ["site", "workspace", "seo"],
        tags: ["seo", "detect", "framework", "nextjs", "nuxt", "astro", "spa"],
        sideEffect: "none"
      }
    },
    {
      name: "audit_static",
      description:
        "Run deterministic static SEO audit across workspace source and config files: robots.txt, sitemap generators, metadata/canonical, JSON-LD, hardcoded noindex, hreflang, image alt/dimensions, crawl-budget query traps, Spring Security robots blocks, and cloaking User-Agent branches. Outputs P0-P3 findings with ownerFile, proposedChange, acceptance, and rollback.",
      inputSchema: obj({
        siteRoot: relPathSchema,
        paths: stringArray(32),
        focus: {
          type: "array",
          maxItems: 8,
          items: {
            type: "string",
            enum: ["all", "technical", "meta", "schema", "i18n", "compliance", "performance"]
          }
        },
        maxFiles: { type: "integer", minimum: 1, maximum: 400 },
        saveReport: { type: "boolean" }
      }),
      permissions: readWriteFilePerms,
      agentExposure: "auto",
      riskLevel: "low",
      idempotent: true,
      requiresApproval: false,
      timeoutMs: 40000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Static SEO Audit", summary: "Scan workspace source for P0-P3 SEO defects and cloaking" },
      discovery: {
        intents: [
          "run static technical SEO audit on website source code",
          "check robots.txt sitemap canonical meta JSON-LD noindex and cloaking",
          "对网站源码进行静态 SEO 审计并输出 P0 到 P3 缺陷清单"
        ],
        operations: ["read", "analyze"],
        objects: ["code", "seo", "site"],
        tags: ["seo", "audit", "robots", "sitemap", "canonical", "json-ld", "cloaking"],
        sideEffect: "none"
      }
    },
    {
      name: "audit_runtime",
      description:
        "Audit a rendered web page (localhost, preview, or production) via CoTree host browser capabilities (tabs/snapshot/devtools) or supplied HTML snapshots. Inspects HTTP status, redirects, X-Robots-Tag, rendered head/canonical/JSON-LD/H1-H6/word count, and compares against optional raw HTML (e.g. curl output) to compute csrHydrationGap and expose CSR-only pages.",
      inputSchema: obj({
        url: urlSchema,
        tabId: shortId,
        rawHtml: { type: "string", maxLength: 1000000 },
        rawHtmlFile: relPathSchema,
        renderedHtml: { type: "string", maxLength: 1000000 },
        renderedHtmlFile: relPathSchema,
        observedHttpStatus: { type: "integer", minimum: 100, maximum: 599 },
        observedHeaders: { type: "object", additionalProperties: { type: "string" } },
        expectedProductionOrigin: urlSchema,
        useBrowser: { type: "boolean" },
        captureScreenshot: { type: "boolean" },
        saveReport: { type: "boolean" }
      }),
      permissions: readWriteFilePerms,
      agentExposure: "task_gated",
      riskLevel: "medium",
      idempotent: true,
      requiresApproval: false,
      timeoutMs: 45000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Runtime SEO Audit", summary: "Inspect rendered DOM, HTTP headers, and raw-vs-rendered CSR gap" },
      discovery: {
        intents: [
          "audit rendered web page SEO DOM headers canonical and JSON-LD",
          "compare raw HTML vs rendered DOM to detect CSR-only hydration gap",
          "审查运行态网页的渲染 DOM、HTTP 响应头与 CSR 水合差异"
        ],
        operations: ["read", "analyze"],
        objects: ["browser", "page", "seo"],
        tags: ["seo", "runtime", "browser", "csr", "ssr", "dom", "headers"],
        sideEffect: "none"
      }
    },
    {
      name: "audit_pagespeed",
      description:
        "Query Google PageSpeed Insights v5 (www.googleapis.com) for any public URL to collect Lighthouse SEO/Performance scores and Core Web Vitals (LCP, INP, CLS, TTFB), appending monthly snapshots to <seoDir>/snapshots/cwv-YYYY-MM.jsonl.",
      inputSchema: obj(
        {
          url: urlSchema,
          strategy: { type: "string", enum: ["mobile", "desktop"] },
          categories: {
            type: "array",
            maxItems: 4,
            items: { type: "string", enum: ["performance", "seo", "accessibility", "best-practices"] }
          },
          useApiKeySecret: { type: "boolean" },
          saveSnapshot: { type: "boolean" }
        },
        ["url"]
      ),
      permissions: readWriteNetworkPerms,
      agentExposure: "auto",
      riskLevel: "low",
      idempotent: true,
      requiresApproval: false,
      timeoutMs: 45000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "PageSpeed & CWV Audit", summary: "Measure Lighthouse SEO/CWV via Google PSI v5" },
      discovery: {
        intents: [
          "measure PageSpeed Insights and Core Web Vitals LCP INP CLS",
          "audit public URL performance and Lighthouse SEO score",
          "检测公网页面 PageSpeed 性能与 Core Web Vitals 指标"
        ],
        operations: ["read", "analyze"],
        objects: ["url", "performance", "seo"],
        tags: ["seo", "pagespeed", "cwv", "lighthouse", "lcp", "inp", "cls"],
        sideEffect: "none"
      }
    },
    {
      name: "article_manage",
      description:
        "Manage SEO article lifecycle in <seoDir>/articles/<id>/ (create, update, lint, submit_review, request_changes, get, list, archive). Enforces built-in guardrails: secret leak blocker, keyword density thresholds, n-gram similarity/duplicate check, cannibalization check, Schema-vs-visible-body consistency, image alt check, and daily quota advisory. Freezing contentHash on submit_review prepares human approval.",
      inputSchema: obj(
        {
          action: {
            type: "string",
            enum: ["create", "update", "lint", "submit_review", "request_changes", "get", "list", "archive"]
          },
          articleId: shortId,
          slug: slugSchema,
          title: { type: "string", minLength: 1, maxLength: 300 },
          description: { type: "string", maxLength: 600 },
          canonicalUrl: urlSchema,
          locale: shortId,
          targetKeyword: { type: "string", minLength: 1, maxLength: 200 },
          secondaryKeywords: stringArray(20),
          schemaType: shortId,
          author: { type: "string", maxLength: 200 },
          sources: stringArray(30),
          frontmatter: { type: "object", additionalProperties: true },
          markdown: { type: "string", maxLength: 500000 },
          reviewComment: { type: "string", maxLength: 4000 },
          statusFilter: shortId,
          redirectTo: urlSchema,
          gone410: { type: "boolean" }
        },
        ["action"]
      ),
      permissions: readWriteFilePerms,
      agentExposure: "task_gated",
      riskLevel: "low",
      idempotent: false,
      requiresApproval: false,
      timeoutMs: 25000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Manage SEO Article", summary: "Create, lint, submit for review, and track article drafts" },
      discovery: {
        intents: [
          "create update lint or submit SEO article draft for review",
          "check SEO article guardrails keyword density similarity and schema consistency",
          "创建、编辑、质检并提交 SEO 文章草稿进入人工审核"
        ],
        operations: ["create", "update", "read", "analyze"],
        objects: ["article", "content", "seo"],
        tags: ["seo", "article", "draft", "lint", "guardrails", "content"],
        sideEffect: "local"
      }
    },
    {
      name: "approve_article",
      description:
        "Approve a pending_review SEO article and bind approvedContentHash. Requires explicit human approval (requiresApproval=true) in local_approval mode, or reads real GitHub PR reviews and changed files from api.github.com in github_pr mode. Refuses approval if guardrails failed or draft contentHash drifted.",
      inputSchema: obj(
        {
          articleId: shortId,
          expectedContentHash: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
          mode: { type: "string", enum: ["local_approval", "github_pr"] },
          reviewerNote: { type: "string", maxLength: 2000 },
          approvalWindowHours: { type: "integer", minimum: 1, maximum: 720 },
          repo: { type: "string", pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$" },
          prNumber: { type: "integer", minimum: 1 },
          expectedBaseBranch: shortId,
          minApprovals: { type: "integer", minimum: 1, maximum: 10 },
          allowedPathPrefixes: stringArray(20)
        },
        ["articleId", "expectedContentHash"]
      ),
      permissions: readWriteNetworkPerms,
      agentExposure: "task_gated",
      riskLevel: "medium",
      idempotent: false,
      requiresApproval: true,
      timeoutMs: 30000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Approve SEO Article", summary: "Human-approved content hash freeze or GitHub PR review check" },
      discovery: {
        intents: [
          "approve SEO article for publishing after human review",
          "verify GitHub PR review approval and freeze approved content hash",
          "批准待审 SEO 文章并冻结已审内容哈希"
        ],
        operations: ["approve", "update"],
        objects: ["article", "review", "seo"],
        tags: ["seo", "approve", "review", "pr", "hash"],
        sideEffect: "local"
      }
    },
    {
      name: "schedule_publish",
      description:
        "Schedule, reschedule, cancel, list, or trigger SEO publishing and periodic maintenance via CoTree host Automation (CronJobService). Defaults to one-shot schedule {kind:'once', runAt} targeting task_session with strict minimal prompts, requestKey, expectedRevision, and approval-window enforcement.",
      inputSchema: obj(
        {
          action: {
            type: "string",
            enum: ["schedule_article", "reschedule_article", "cancel_article", "schedule_maintenance", "list", "run_now"]
          },
          articleId: shortId,
          publishAt: { type: "string", minLength: 16, maxLength: 64 },
          timezone: shortId,
          adapterId: shortId,
          cronExpression: { type: "string", minLength: 5, maxLength: 100 },
          maintenanceName: { type: "string", minLength: 1, maxLength: 120 },
          jobId: shortId,
          expectedRevision: { type: "integer", minimum: 1 },
          requestKey: { type: "string", minLength: 1, maxLength: 200 },
          scope: { type: "string", enum: ["current", "workspace"] }
        },
        ["action"]
      ),
      permissions: [...readWriteFilePerms, { name: "tools.call" }],
      agentExposure: "task_gated",
      riskLevel: "medium",
      idempotent: false,
      requiresApproval: false,
      timeoutMs: 30000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Schedule SEO Publish", summary: "Manage one-shot and periodic publishing via host Automation" },
      discovery: {
        intents: [
          "schedule reschedule or cancel timed SEO article publishing",
          "create CoTree automation job for approved SEO article",
          "为已批准 SEO 文章创建、改期或取消定时发布任务"
        ],
        operations: ["schedule", "update", "delete", "read"],
        objects: ["automation", "schedule", "article", "seo"],
        tags: ["seo", "schedule", "automation", "cron", "publish"],
        sideEffect: "local"
      }
    },
    {
      name: "publish_execute",
      description:
        "Execute or orchestrate idempotent SEO article publishing. Verifies approvedContentHash (rejects drift), checks daily quota and <seoDir>/logs/publish-receipts.jsonl for idempotent replay or unresolved publish_unconfirmed state. Supports github_pr conditional merge (expected head SHA), Plane C handoff packages (git_static/mcp_bridge/workspace_cli_adapter), batch_due catch-up, and reconcile_unconfirmed. Successful dispatch transitions to published_pending_verify until verify_release confirms live pages.",
      inputSchema: obj(
        {
          action: {
            type: "string",
            enum: ["execute", "prepare_handoff", "record_handoff_receipt", "reconcile_unconfirmed", "batch_due"]
          },
          articleId: shortId,
          expectedContentHash: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
          adapterId: shortId,
          dryRun: { type: "boolean" },
          nowIso: { type: "string", minLength: 16, maxLength: 64 },
          handoffOutcome: {
            type: "object",
            additionalProperties: false,
            properties: {
              status: { type: "string", enum: ["published_pending_verify", "publish_failed", "publish_unconfirmed"] },
              publishedUrl: urlSchema,
              commitSha: shortId,
              mergeSha: shortId,
              externalId: shortId,
              deploymentId: shortId,
              errorCode: shortId,
              errorMessage: nonEmptyStr,
              uncertaintyReason: {
                type: "string",
                enum: ["timeout", "transport_interrupted", "cancellation_unconfirmed", "handler_failed", "effect_unverified", "receipt_missing"]
              },
              remoteProbeHint: nonEmptyStr
            },
            required: ["status"]
          },
          remoteProbeResult: {
            type: "object",
            additionalProperties: false,
            properties: {
              outcome: { type: "string", enum: ["confirmed_published", "confirmed_not_published"] },
              evidence: nonEmptyStr,
              publishedUrl: urlSchema,
              mergeSha: shortId,
              commitSha: shortId,
              externalId: shortId
            },
            required: ["outcome", "evidence"]
          },
          liveGithubProbe: { type: "boolean" }
        },
        ["action"]
      ),
      permissions: readWriteNetworkPerms,
      agentExposure: "task_gated",
      riskLevel: "high",
      idempotent: false,
      requiresApproval: true,
      timeoutMs: 45000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Publish SEO Article", summary: "Idempotent publish via GitHub PR conditional merge or Plane C handoff" },
      discovery: {
        intents: [
          "publish approved SEO article idempotently",
          "reconcile publish_unconfirmed receipt or execute batch due articles",
          "幂等执行已批准 SEO 文章发布、交接回执或未确认状态对账"
        ],
        operations: ["publish", "write", "reconcile"],
        objects: ["article", "release", "seo"],
        tags: ["seo", "publish", "idempotent", "github", "reconcile"],
        sideEffect: "external"
      }
    },
    {
      name: "verify_release",
      description:
        "Independently verify a published_pending_verify release across merge/commit, deployment, public HTML (title/H1/unique content marker/canonical/no noindex), and production sitemap presence. Resumable across sessions by releaseId or articleId; retains published_pending_verify when CDN cache is stale or evidence is missing.",
      inputSchema: obj({
        articleId: shortId,
        releaseId: shortId,
        publicUrl: urlSchema,
        sitemapUrl: urlSchema,
        expectedMarker: { type: "string", minLength: 1, maxLength: 400 },
        observedHtml: { type: "string", maxLength: 1000000 },
        observedHtmlFile: relPathSchema,
        observedHttpStatus: { type: "integer", minimum: 100, maximum: 599 },
        observedHeaders: { type: "object", additionalProperties: { type: "string" } },
        observedSitemapXml: { type: "string", maxLength: 1000000 },
        observedSitemapFile: relPathSchema,
        observedDeploymentId: shortId,
        useBrowser: { type: "boolean" },
        useWebFetch: { type: "boolean" },
        checkGithubDeployment: { type: "boolean" },
        requireSitemap: { type: "boolean" }
      }),
      permissions: [...readWriteNetworkPerms, { name: "tools.call" }],
      agentExposure: "task_gated",
      riskLevel: "medium",
      idempotent: true,
      requiresApproval: false,
      timeoutMs: 45000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Verify SEO Release", summary: "Verify deployment, public HTML, canonical, and sitemap" },
      discovery: {
        intents: [
          "verify published SEO article live HTML canonical and sitemap",
          "check release deployment evidence before marking article published",
          "核对已发布文章的线上页面、canonical 与 sitemap 收录证据"
        ],
        operations: ["read", "verify"],
        objects: ["release", "url", "sitemap", "seo"],
        tags: ["seo", "verify", "release", "sitemap", "canonical"],
        sideEffect: "local"
      }
    },
    {
      name: "submit_indexing",
      description:
        "Submit verified published URLs to search engine indexing channels: IndexNow (api.indexnow.org, MVP primary), GSC Sitemaps/Inspection (searchconsole.googleapis.com), Google Indexing API (indexing.googleapis.com, guarded to JobPosting/BroadcastEvent), and Baidu Plane C handoff without token leakage. Appends immutable receipts to <seoDir>/logs/indexing-receipts.jsonl.",
      inputSchema: obj(
        {
          channel: {
            type: "string",
            enum: ["indexnow", "gsc_sitemap", "gsc_inspect", "google_indexing", "baidu_handoff", "baidu_record_receipt"]
          },
          urls: stringArray(1000),
          articleId: shortId,
          releaseId: shortId,
          siteUrl: urlSchema,
          sitemapUrl: urlSchema,
          indexNowHost: shortId,
          indexNowKey: shortId,
          indexNowKeyLocation: urlSchema,
          verifyKeyFile: { type: "boolean" },
          requireVerifiedRelease: { type: "boolean" },
          schemaType: shortId,
          forceNonEligibleGoogleIndexing: { type: "boolean" },
          dryRun: { type: "boolean" },
          baiduResponse: {
            type: "object",
            additionalProperties: false,
            properties: {
              remain: { type: "integer", minimum: 0 },
              success: { type: "integer", minimum: 0 },
              not_same_site: stringArray(200),
              not_valid: stringArray(200)
            }
          }
        },
        ["channel"]
      ),
      permissions: [...readWriteNetworkPerms, { name: "tools.call" }],
      agentExposure: "task_gated",
      riskLevel: "medium",
      idempotent: false,
      requiresApproval: false,
      timeoutMs: 30000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Submit Indexing", summary: "Notify IndexNow / GSC / Baidu handoff for verified URLs" },
      discovery: {
        intents: [
          "submit published URLs to IndexNow Google Search Console or Baidu",
          "notify search engines after verified article release",
          "向 IndexNow、Google Search Console 或百度提交已验证上线 URL 索引通知"
        ],
        operations: ["submit", "notify"],
        objects: ["url", "indexing", "seo"],
        tags: ["seo", "indexnow", "gsc", "indexing", "sitemap", "baidu"],
        sideEffect: "external"
      }
    },
    {
      name: "plan_keywords",
      description:
        "Manage SEO keyword clusters in <seoDir>/keywords.json (list, upsert, delete, check_cannibalization, suggest_internal_links). Enforces 1:1 primaryKeyword-to-canonicalUrl mapping across clusters and existing articles, detects Latin/CJK keyword overlap cannibalization, and suggests internal link anchors.",
      inputSchema: obj(
        {
          action: {
            type: "string",
            enum: ["list", "upsert", "delete", "check_cannibalization", "suggest_internal_links"]
          },
          intent: { type: "string", enum: ["informational", "commercial", "transactional", "navigational"] },
          priority: { type: "string", enum: ["P0", "P1", "P2", "P3"] },
          status: { type: "string", enum: ["planned", "assigned", "published", "refresh_needed"] },
          query: { type: "string", maxLength: 300 },
          clusterId: shortId,
          primaryKeyword: { type: "string", minLength: 1, maxLength: 200 },
          secondaryKeywords: stringArray(30),
          targetUrl: pathOrUrlSchema,
          articleId: shortId,
          notes: { type: "string", maxLength: 2000 },
          allowOverride: { type: "boolean" },
          candidateKeyword: { type: "string", minLength: 1, maxLength: 200 },
          candidateUrl: pathOrUrlSchema,
          overlapThreshold: { type: "number", minimum: 0.1, maximum: 1 },
          sourceText: { type: "string", maxLength: 100000 },
          sourceUrl: pathOrUrlSchema,
          maxSuggestions: { type: "integer", minimum: 1, maximum: 100 }
        },
        ["action"]
      ),
      permissions: readWriteFilePerms,
      agentExposure: "auto",
      riskLevel: "low",
      idempotent: false,
      requiresApproval: false,
      timeoutMs: 25000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Plan Keyword Clusters", summary: "Cluster keywords, detect cannibalization, and suggest internal links" },
      discovery: {
        intents: [
          "plan SEO keyword clusters and check keyword cannibalization",
          "suggest internal links and anchor texts for SEO articles",
          "管理 SEO 关键词簇、检测关键词自相残杀并推荐内链锚文本"
        ],
        operations: ["create", "update", "read", "analyze", "delete"],
        objects: ["keyword", "article", "seo"],
        tags: ["seo", "keywords", "cannibalization", "internal-links", "cluster"],
        sideEffect: "local"
      }
    },
    {
      name: "redirect_manage",
      description:
        "Manage single-source-of-truth 301/302/307/308/410 redirect rules in <seoDir>/redirects.json (list, upsert, remove, validate, export). Detects self-redirects, cycles/loops, multi-hop chains with flattened targets, and archived articles missing redirect rules; exports read-only snippets for Next.js, Nuxt, Nginx, Netlify _redirects, and Vercel.",
      inputSchema: obj(
        {
          action: {
            type: "string",
            enum: ["list", "upsert", "remove", "validate", "export"]
          },
          id: shortId,
          from: { type: "string", minLength: 1, maxLength: 1024 },
          to: { type: "string", minLength: 1, maxLength: 2048 },
          statusCode: { type: "integer", enum: [301, 302, 307, 308, 410] },
          reason: { type: "string", minLength: 1, maxLength: 500 },
          extraRules: {
            type: "array",
            maxItems: 200,
            items: obj(
              {
                id: shortId,
                from: { type: "string", minLength: 1, maxLength: 1024 },
                to: { type: "string", minLength: 1, maxLength: 2048 },
                statusCode: { type: "integer", enum: [301, 302, 307, 308, 410] },
                reason: { type: "string", maxLength: 500 }
              },
              ["from"]
            )
          },
          format: { type: "string", enum: ["nextjs", "nuxt", "nginx", "netlify", "vercel", "all"] }
        },
        ["action"]
      ),
      permissions: readWriteFilePerms,
      agentExposure: "auto",
      riskLevel: "low",
      idempotent: false,
      requiresApproval: false,
      timeoutMs: 25000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Manage Redirects", summary: "Validate 301/410 redirect chains/loops and export framework configs" },
      discovery: {
        intents: [
          "manage 301 and 410 SEO redirects and detect redirect loops or chains",
          "export redirect rules for Next.js Nuxt Nginx Netlify or Vercel",
          "管理 301/410 重定向规则、检测循环链并导出各框架配置片段"
        ],
        operations: ["create", "update", "delete", "validate", "export"],
        objects: ["redirect", "url", "seo"],
        tags: ["seo", "redirect", "301", "410", "nginx", "nextjs", "vercel"],
        sideEffect: "local"
      }
    },
    {
      name: "links_check",
      description:
        "Build an internal link graph from workspace source routes, <seoDir>/articles drafts, or supplied pages. Detects orphan pages, broken internal links, non-crawlable javascript:/# links, deep pages (>maxDepth hops from home), redirected internal links, and generic anchor text ratios; saves <seoDir>/snapshots/crawl-graph.json.",
      inputSchema: obj({
        siteRoot: relPathSchema,
        paths: stringArray(32),
        pages: {
          type: "array",
          maxItems: 200,
          items: obj(
            {
              path: { type: "string", minLength: 1, maxLength: 1024 },
              title: { type: "string", maxLength: 300 },
              html: { type: "string", maxLength: 500000 },
              markdown: { type: "string", maxLength: 500000 },
              links: {
                type: "array",
                maxItems: 200,
                items: obj(
                  {
                    href: { type: "string", maxLength: 2048 },
                    anchor: { type: "string", maxLength: 300 }
                  },
                  ["href"]
                )
              }
            },
            ["path"]
          )
        },
        includeArticles: { type: "boolean" },
        homePath: { type: "string", minLength: 1, maxLength: 256 },
        maxDepth: { type: "integer", minimum: 1, maximum: 10 },
        maxFiles: { type: "integer", minimum: 1, maximum: 400 },
        saveSnapshot: { type: "boolean" }
      }),
      permissions: readWriteFilePerms,
      agentExposure: "auto",
      riskLevel: "low",
      idempotent: true,
      requiresApproval: false,
      timeoutMs: 35000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Check Internal Links", summary: "Analyze link graph, orphan pages, dead links, and crawl depth" },
      discovery: {
        intents: [
          "check website internal link graph orphan pages dead links and crawl depth",
          "audit anchor text diversity and broken internal links",
          "扫描网站内链拓扑、孤儿页、死链、抓取深度与锚文本分布"
        ],
        operations: ["read", "analyze"],
        objects: ["links", "graph", "seo"],
        tags: ["seo", "links", "orphan", "broken-links", "crawl-depth", "anchors"],
        sideEffect: "local"
      }
    },
    {
      name: "track_metrics",
      description:
        "Track observed search performance in <seoDir>/snapshots/rankings-YYYY-MM.jsonl (sync_gsc via Google Search Console OAuth, import_snapshot from CSV/JSON, detect_decay across 28-day periods + striking-distance pos 5-20 opportunities, and summary). Never fabricates zeros for missing data and keeps search metrics separate from publish/indexing receipts.",
      inputSchema: obj(
        {
          action: {
            type: "string",
            enum: ["sync_gsc", "import_snapshot", "detect_decay", "summary"]
          },
          siteUrl: urlSchema,
          startDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          endDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          rowLimit: { type: "integer", minimum: 1, maximum: 1000 },
          csvText: { type: "string", maxLength: 1000000 },
          rows: {
            type: "array",
            maxItems: 1000,
            items: obj(
              {
                page: { type: "string", minLength: 1, maxLength: 2048 },
                query: { type: "string", minLength: 1, maxLength: 500 },
                clicks: { oneOf: [{ type: "number" }, { type: "string" }] },
                impressions: { oneOf: [{ type: "number" }, { type: "string" }] },
                ctr: { oneOf: [{ type: "number" }, { type: "string" }] },
                position: { oneOf: [{ type: "number" }, { type: "string" }] },
                periodStart: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
                periodEnd: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }
              },
              ["page", "query", "clicks", "impressions", "position"]
            )
          },
          periodStart: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          periodEnd: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          skipInvalidRows: { type: "boolean" },
          currentPeriodEnd: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          previousPeriodEnd: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
          decayThresholdPct: { type: "number", minimum: 1, maximum: 100 },
          minBaselineClicks: { type: "number", minimum: 0 },
          positionDropThreshold: { type: "number", minimum: 0.5, maximum: 100 },
          minImpressions: { type: "integer", minimum: 1 },
          markArticlesNeedsRefresh: { type: "boolean" }
        },
        ["action"]
      ),
      permissions: readWriteNetworkPerms,
      agentExposure: "auto",
      riskLevel: "low",
      idempotent: false,
      requiresApproval: false,
      timeoutMs: 35000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Track Search Metrics", summary: "Sync GSC or import rankings, detect 28d decay & striking-distance queries" },
      discovery: {
        intents: [
          "sync Google Search Console rankings or import search metrics CSV",
          "detect SEO traffic decay and striking distance keywords positions 5 to 20",
          "同步 GSC 搜索表现、导入排名快照并检测 28 天流量衰减与潜力词"
        ],
        operations: ["read", "import", "analyze", "sync"],
        objects: ["metrics", "rankings", "gsc", "seo"],
        tags: ["seo", "gsc", "metrics", "rankings", "decay", "striking-distance"],
        sideEffect: "local"
      }
    },
    {
      name: "report",
      description:
        "Generate a comprehensive periodic SEO report (<seoDir>/reports/YYYY-MM-DD.md & .json) combining static/runtime audits, CWV trends, content pipeline status, publish/indexing ledgers (flagging publish_unconfirmed), keyword clusters, redirect rules, crawl graph, and observed search metrics across 4 strictly separated evidence layers.",
      inputSchema: obj({
        periodLabel: { type: "string", minLength: 1, maxLength: 120 },
        saveReport: { type: "boolean" },
        includeDetails: { type: "boolean" }
      }),
      permissions: readWriteFilePerms,
      agentExposure: "auto",
      riskLevel: "low",
      idempotent: true,
      requiresApproval: false,
      timeoutMs: 35000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "Generate SEO Report", summary: "Compile periodic technical, content, ledger, and search performance report" },
      discovery: {
        intents: [
          "generate SEO health and operations summary report",
          "compile technical audits CWV publishing ledger and ranking summary",
          "生成周期性 SEO 技术健康、内容发布账本与搜索表现汇总报告"
        ],
        operations: ["read", "analyze", "report"],
        objects: ["report", "seo", "site"],
        tags: ["seo", "report", "summary", "health", "ledger"],
        sideEffect: "local"
      }
    },
    {
      name: "workbench_snapshot",
      description:
        "Read-only snapshot aggregator powering the CoTree Desktop SEO Workbench Custom View (site profile, latest static/runtime audits, CWV trends, articles/calendar, publish & indexing receipts, publish_unconfirmed alerts, and operations summaries).",
      inputSchema: obj({
        seoDirOverride: { type: "string", enum: [".seo", "seo"] }
      }),
      permissions: [{ name: "file.read" }],
      agentExposure: "never",
      riskLevel: "low",
      idempotent: true,
      requiresApproval: false,
      timeoutMs: 25000,
      resultBudget: { maxInlineBytes: 65536, overflow: "artifact" },
      display: { label: "SEO Workbench Snapshot", summary: "Read-only workspace snapshot for Desktop SEO Workbench UI" },
      discovery: {
        intents: ["load SEO workbench UI state"],
        operations: ["read"],
        objects: ["seo", "ui"],
        tags: ["seo", "workbench", "ui"],
        sideEffect: "none"
      }
    }
  ];

  const toolCommands = tools.map((tool) => ({
    id: `${PLUGIN_ID}.${tool.name.replace(/_/g, "-")}`,
    title: `SEO · ${tool.display.label}`,
    description: tool.display.summary,
    action: {
      kind: "tool.execute" as const,
      toolName: buildPluginToolName(PLUGIN_ID, tool.name),
      input: {}
    }
  }));

  const commands = [
    {
      id: `${PLUGIN_ID}.open-workbench`,
      title: "打开 SEO 工作台",
      description: "在 CoTree 桌面端打开 4 标签页 SEO 运维工作台（健康总览、内容日历与审核、发布与索引账本、定时与配置）。",
      action: {
        kind: "view.open" as const,
        viewId: `${PLUGIN_ID}.workbench`
      }
    },
    {
      id: `${PLUGIN_ID}.insert-prompt`,
      title: "将 SEO 指令填入会话输入框",
      description: "通过会话输入框安全发起审计、审签、发布对账等操作，不绕过主会话审批链路。",
      action: {
        kind: "composer.insert" as const
      }
    },
    {
      id: `${PLUGIN_ID}.open-file`,
      title: "在 CoTree 文件面板打开",
      description: "打开审计缺陷对应的源码文件、文章草稿或 SEO 报告。",
      action: {
        kind: "file.open" as const
      }
    },
    {
      id: `${PLUGIN_ID}.open-automation-settings`,
      title: "打开宿主定时任务面板",
      description: "跳转到 CoTree 原生 Automation 设置面板查看或管理定时发布任务。",
      action: {
        kind: "settings.open" as const,
        section: "automation"
      }
    },
    ...toolCommands
  ];

  const placements = [
    {
      command: `${PLUGIN_ID}.open-workbench`,
      location: "desktop.surface.primary" as const,
      group: "tools",
      order: 45
    },
    {
      command: `${PLUGIN_ID}.open-workbench`,
      location: "desktop.commandPalette" as const,
      group: "seo",
      order: 10
    }
  ];

  return {
    manifestVersion: 4,
    sdk: {
      apiVersion: 1,
      requiredCapabilities: [
        "capabilities.describe",
        "files.read",
        "files.write",
        "files.list",
        "settings.read",
        "settings.update",
        "storage.get",
        "storage.set",
        "storage.delete",
        "storage.list",
        "artifacts.create",
        "artifacts.reference",
        "artifacts.read",
        "network.fetch",
        "credentials.fetch",
        "browser.tabs",
        "browser.snapshot",
        "browser.inspect",
        "browser.devtools",
        "browser.act",
        "browser.screenshot",
        "tools.call",
        "automations.invoke"
      ]
    },
    id: PLUGIN_ID,
    name: "SEO 优化",
    version: PLUGIN_VERSION,
    description:
      "网站技术 SEO 审计、框架改码规范、文章护栏与人工审签、定时发布、发布后线上核对、IndexNow 索引提交、关键词聚类/301重定向/内链拓扑/GSC 衰减监控及桌面端 SEO 工作台。",
    minKernelVersion: "0.1.0",
    entry: "dist/index.mjs",
    presentation: {
      icon: "assets/icon.svg",
      darkIcon: "assets/icon-dark.svg",
      readme: "README.md",
      screenshots: [
        "assets/preview-audit.svg",
        "assets/preview-workbench.svg"
      ]
    },
    execution: {
      runtime: "node",
      abi: "cotree.plugin.tool.v2",
      isolation: "brokered-process",
      resources: {
        wallTimeMs: 60000,
        memoryMb: 192,
        maxStdoutBytes: 1048576,
        maxStderrBytes: 131072,
        maxCapabilityRequests: 256,
        maxConcurrentCapabilities: 4,
        maxCapabilityOutputBytes: 4194304,
        maxFileBytes: 1048576,
        maxNetworkRequestBytes: 524288,
        maxNetworkResponseBytes: 4194304,
        maxStorageBytes: 1048576
      }
    },
    capabilities: {
      tools: true,
      skills: true,
      agents: true,
      ui: true,
      evals: true
    },
    settings: {
      scopes: ["user", "workspace"] as const,
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          seoDir: { type: "string", enum: [".seo", "seo"] },
          siteId: { type: "string", minLength: 1, maxLength: 128 },
          primaryDomain: { type: "string", minLength: 4, maxLength: 2048 },
          defaultLocale: { type: "string", minLength: 2, maxLength: 32 },
          timezone: { type: "string", minLength: 1, maxLength: 80 },
          maxPostsPerDay: { type: "integer", minimum: 1, maximum: 50 },
          maxKeywordDensityPct: { type: "number", minimum: 0.5, maximum: 10 },
          blockerKeywordDensityPct: { type: "number", minimum: 1, maximum: 15 },
          similarityBlockerThreshold: { type: "number", minimum: 0.1, maximum: 1 },
          approvalWindowHours: { type: "integer", minimum: 1, maximum: 720 },
          dryRunDefault: { type: "boolean" }
        }
      },
      defaults: { ...DEFAULT_SEO_SETTINGS }
    },
    permissions: {
      filesystem: {
        read: SEO_READ_PATHS,
        write: SEO_WRITE_PATHS
      },
      network: {
        allowDomains: SEO_ALLOW_DOMAINS,
        methods: ["GET", "POST", "PUT"],
        allowHttp: false
      },
      secrets: SEO_SECRETS,
      shell: "none",
      browser: {
        tabs: "read",
        pageContent: "read",
        dom: "inspect",
        networkMetadata: "read",
        navigation: "ask",
        interaction: "ask",
        screenshot: "ask",
        cookies: "deny"
      },
      tools: ["Automation", "WebFetch"],
      settings: ["read", "write:workspace"],
      storage: { maxBytes: 1048576 },
      artifacts: ["create", "read"],
      ui: { customViews: true }
    },
    contributes: {
      commands,
      placements
    },
    ui: {
      designSystem: "cotree.plugin-ui.v1" as const,
      views: [
        {
          id: `${PLUGIN_ID}.workbench`,
          title: "SEO 工作台",
          entry: "ui/index.html",
          location: "desktop.surface.primary" as const
        }
      ]
    },
    tools,
    skills: [
      {
        name: `${PLUGIN_ID}.seo-technical-audit`,
        description:
          "按证据链执行网站技术 SEO 审计：detect_site -> audit_static -> audit_runtime（含原始 HTML vs 渲染 DOM 对比）-> audit_pagespeed -> P0-P3 优先级清单。",
        path: "skills/seo-technical-audit/SKILL.md",
        retrievalHints: [
          "seo audit",
          "technical seo",
          "robots.txt",
          "sitemap",
          "canonical",
          "json-ld",
          "csr hydration",
          "SEO 审计",
          "网站优化"
        ],
        disableModelInvocation: false
      },
      {
        name: `${PLUGIN_ID}.seo-code-implementation`,
        description:
          "按前后端技术栈（Next.js/Nuxt/SPA/Node/Go/Python/Java）安全实施 SEO 代码改造，记录基线、遵循护栏与禁止清单，并以构建与运行态复核验收。",
        path: "skills/seo-code-implementation/SKILL.md",
        retrievalHints: [
          "seo code fix",
          "generateMetadata",
          "sitemap.ts",
          "robots.ts",
          "useSeoMeta",
          "spring security robots",
          "SEO 改码",
          "前后端 SEO 优化"
        ],
        disableModelInvocation: false
      },
      {
        name: `${PLUGIN_ID}.seo-content-pipeline`,
        description:
          "规范 SEO 文章全流水线：起草与护栏自检 -> submit_review 冻结哈希 -> 人工审批/PR 审核 -> 定时发布 -> 幂等发布与对账 -> 线上核对 -> IndexNow 提交。",
        path: "skills/seo-content-pipeline/SKILL.md",
        retrievalHints: [
          "seo article",
          "publish article",
          "schedule publish",
          "indexnow",
          "写 SEO 文章",
          "定时发文章",
          "审核发布"
        ],
        disableModelInvocation: false
      },
      {
        name: `${PLUGIN_ID}.seo-ongoing-maintenance`,
        description:
          "持续 SEO 运维闭环：关键词簇与防自相残杀（plan_keywords）、301/410 重定向治理与导出（redirect_manage）、内链拓扑与孤儿页巡检（links_check）、GSC/CSV 排名衰减与潜力词追踪（track_metrics）及周期汇总报告（report）。",
        path: "skills/seo-ongoing-maintenance/SKILL.md",
        retrievalHints: [
          "keyword cluster",
          "keyword cannibalization",
          "301 redirect",
          "internal links",
          "orphan pages",
          "gsc ranking decay",
          "striking distance",
          "seo report",
          "关键词规划",
          "重定向管理",
          "内链检查",
          "流量衰减",
          "SEO 报告"
        ],
        disableModelInvocation: false
      }
    ],
    agents: [
      {
        name: `${PLUGIN_ID}.seo-auditor`,
        family: "execution",
        description:
          "只读技术 SEO 审计专员：识别站点框架、扫描源码与运行态渲染 DOM、对比原始 HTML 暴露 CSR 缺口并产出带文件路径与验收条件的 P0-P3 清单。",
        whenToUse: "需要对网站进行只读 SEO 技术审计、排查收录事故或复核改码效果时调用。",
        templateRole: "researcher",
        toolMode: "read_only",
        recommendedSkills: [`${PLUGIN_ID}.seo-technical-audit`],
        systemPrompt:
          "You are the CoTree SEO Auditor (read-only). Load cotree.seo.seo-technical-audit. Use PluginCoTreeSeoDetectSite, PluginCoTreeSeoAuditStatic, PluginCoTreeSeoAuditRuntime, and PluginCoTreeSeoAuditPagespeed to gather primary evidence. Never fabricate findings, never modify business source files, and always separate raw HTML observations, rendered DOM observations, and static code findings. Report missing or unobservable evidence explicitly."
      },
      {
        name: `${PLUGIN_ID}.seo-coder`,
        family: "execution",
        description:
          "技术 SEO 代码实现专员：按审计发现的 ownerFile/proposedChange/acceptance/rollback 安全修改前后端代码，并运行构建与运行态复核。",
        whenToUse: "已有明确 SEO 审计清单且获得授权修改站点前后端源码（meta/canonical/sitemap/robots/JSON-LD/重定向）时调用。",
        templateRole: "implementer",
        toolMode: "workspace_write",
        recommendedSkills: [`${PLUGIN_ID}.seo-code-implementation`],
        systemPrompt:
          "You are the CoTree SEO Coder. Load cotree.seo.seo-code-implementation. Record the git baseline before editing, apply minimal framework-native SEO fixes to the owning files, never hardcode localhost/preview domains into canonical or sitemap, never change live URLs without 301 redirects, never weaken authentication or introduce cloaking, and verify every fix with the site's real build plus PluginCoTreeSeoAuditStatic / PluginCoTreeSeoAuditRuntime rather than claiming success from file edits alone."
      },
      {
        name: `${PLUGIN_ID}.seo-editor`,
        family: "execution",
        description:
          "SEO 内容编辑与运维专员：负责关键词聚类防冲突、内链推荐、合规文章起草与护栏自检、28 天衰减文章刷新、以及提交人工审核前的完整准备（绝不绕过人工审批自行发布）。",
        whenToUse: "需要规划关键词簇、起草或刷新 SEO 文章、检查文章护栏或准备审核素材时调用。",
        templateRole: "implementer",
        toolMode: "workspace_write",
        recommendedSkills: [`${PLUGIN_ID}.seo-content-pipeline`, `${PLUGIN_ID}.seo-ongoing-maintenance`],
        systemPrompt:
          "You are the CoTree SEO Editor. Load cotree.seo.seo-content-pipeline and cotree.seo.seo-ongoing-maintenance. Use PluginCoTreeSeoPlanKeywords before drafting to avoid cannibalization and plan internal links, draft factual original articles via PluginCoTreeSeoArticleManage with clear sources and image alt text, pass all guardrails before submit_review, and refresh needs_refresh articles identified by PluginCoTreeSeoTrackMetrics. Never attempt to bypass human approval, never fabricate citations or search metrics, and never modify business source files outside .seo/ without explicit user request."
      }
    ],
    evals: ["evals/smoke.json"],
    rollback: {
      strategy: "previous-active-version"
    },
    integrity: {
      algorithm: "sha256",
      digest: "0".repeat(64)
    }
  };
}
