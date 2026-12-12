import type { PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import type { JsonObject } from "./types.js";
import { analyzeHtmlDocument, isPathBlockedByRobots, parseRobotsTxt, parseSitemapXml } from "./html.js";
import { buildStaticAuditPresentation } from "./presentation.js";
import {
  SCHEMA_VERSION,
  SeoToolError,
  assertSafeRelativePath,
  createShortId,
  isNonProductionHost,
  isRecord,
  normalizeLineEndings,
  nowIso,
  okResult
} from "./shared.js";
import {
  createRetainedJsonArtifact,
  listEntriesIfAccessible,
  loadSiteProfile,
  readTextIfAccessible,
  resolveEffectiveSettings,
  seoPath,
  writeJsonGuarded,
  writeTextGuarded
} from "./storage.js";
import type { AuditFinding, AuditSeverity, AuditSummary } from "./types.js";

export type AuditStaticInput = {
  paths?: string[];
  siteRoot?: string;
  focus?: Array<"all" | "technical" | "meta" | "schema" | "i18n" | "compliance" | "performance">;
  maxFiles?: number;
  saveReport?: boolean;
};

const SOURCE_FILE_EXT = /\.(?:tsx?|jsx?|mjs|cjs|vue|svelte|astro|html?|xml|txt|java|kt|go|py|php|erb|twig|njk|css|scss|json|toml|ya?ml)$/i;
const TEMPLATE_OR_PAGE_FILE = /(?:^|\/)(?:index\.html|layout\.[jt]sx?|page\.[jt]sx?|_document\.[jt]sx?|_app\.[jt]sx?|app\.vue|root\.[jt]sx?|[^/]+\.(?:astro|html|ejs|njk|hbs|twig|blade\.php|jinja2?|j2))$/i;

export async function runAuditStatic(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as AuditStaticInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);

  let siteRoot: string | undefined;
  if (input.siteRoot !== undefined) {
    if (typeof input.siteRoot !== "string") {
      throw new SeoToolError("SEO_INVALID_PATH", "siteRoot must be a safe workspace-relative path string.", {
        output: { execution: "not_started", executionSettled: true, field: "siteRoot" }
      });
    }
    const validated = assertSafeRelativePath(input.siteRoot, "siteRoot").replace(/\/+$/, "");
    if (!validated) {
      throw new SeoToolError("SEO_INVALID_PATH", "siteRoot must not be empty.", {
        output: { execution: "not_started", executionSettled: true, field: "siteRoot" }
      });
    }
    if (validated !== ".") siteRoot = validated;
  } else if (siteProfile?.stack.siteRoot) {
    const saved = assertSafeRelativePath(siteProfile.stack.siteRoot, "siteProfile.stack.siteRoot").replace(/\/+$/, "");
    if (saved && saved !== ".") siteRoot = saved;
  }

  const focusSet = new Set(input.focus?.length ? input.focus : ["all"]);
  const focusIncludes = (area: "technical" | "meta" | "schema" | "i18n" | "compliance" | "performance") =>
    focusSet.has("all") || focusSet.has(area);

  const maxFiles = input.maxFiles ?? 200;
  const skippedOutOfScope = new Set<string>();
  const candidateFiles = await collectAuditFiles(context, input.paths, siteRoot, maxFiles, skippedOutOfScope);
  const fileContents = new Map<string, string>();
  for (const relPath of candidateFiles) {
    context.signal.throwIfAborted();
    const text = await readTextIfAccessible(context, relPath, skippedOutOfScope, 262144);
    if (text !== undefined) {
      fileContents.set(relPath, normalizeLineEndings(text));
    }
  }

  const issues: AuditFinding[] = [];
  const notes: string[] = [];
  if (skippedOutOfScope.size > 0) {
    notes.push(`Skipped ${skippedOutOfScope.size} path(s) outside current host read scope.`);
  }
  let seq = 1;
  const pushIssue = (finding: Omit<AuditFinding, "id">) => {
    issues.push({ id: `STATIC-${String(seq++).padStart(3, "0")}`, ...finding });
  };

  const fileList = [...fileContents.keys()];

  // 1. Robots.txt / robots.ts checks
  const robotsFiles = fileList.filter((f) => /(?:^|\/)robots\.(?:txt|ts|tsx|js|mjs)$/i.test(f));
  let parsedRobotsTxt: ReturnType<typeof parseRobotsTxt> | undefined;
  if (focusIncludes("technical")) {
    if (robotsFiles.length === 0) {
      const fileGuess = guessRobotsTarget(siteProfile?.stack.framework, siteRoot);
      pushIssue({
        severity: "P1",
        category: "crawlability",
        rule: "SEO_ROBOTS_MISSING",
        evidence: "No robots.txt or framework robots route (e.g. app/robots.ts) found in scanned workspace paths.",
        ownerFile: fileGuess,
        fileGuess,
        proposedChange: `Add ${fileGuess} allowing public content routes, disallowing private/admin routes, and declaring Sitemap: <production-origin>/sitemap.xml.`,
        acceptance: "GET /robots.txt returns HTTP 200 text/plain with expected Allow/Disallow rules and canonical production Sitemap URL.",
        rollback: `Remove or revert ${fileGuess} via git checkout.`,
        fixGuidance: "Define explicit crawl rules and a canonical Sitemap directive without blocking public pages."
      });
    } else {
      for (const robotsFile of robotsFiles) {
        const content = fileContents.get(robotsFile) ?? "";
        if (robotsFile.endsWith(".txt")) {
          const parsed = parseRobotsTxt(content);
          parsedRobotsTxt = parsed;
          if (parsed.blocksAllForWildcard) {
            pushIssue({
              severity: "P0",
              category: "indexability",
              rule: "SEO_ROBOTS_DISALLOW_ALL",
              file: robotsFile,
              line: findLineNumber(content, /disallow:\s*\/\s*$/im),
              evidence: `${robotsFile} contains 'User-agent: *' with 'Disallow: /' and no Allow overrides, blocking all search engine crawling.`,
              ownerFile: robotsFile,
              proposedChange: "Replace blanket 'Disallow: /' with 'Allow: /' and disallow only private/non-indexable paths (e.g. /admin, /api, /checkout). Keep staging blocks gated by environment.",
              acceptance: "Public routes are permitted by robots.txt while protected routes remain disallowed.",
              rollback: `Restore prior ${robotsFile} content from version control.`,
              fixGuidance: "Never ship a staging Disallow: / robots.txt to production."
            });
          }
          if (parsed.sitemaps.length === 0) {
            pushIssue({
              severity: "P2",
              category: "crawlability",
              rule: "SEO_ROBOTS_NO_SITEMAP",
              file: robotsFile,
              evidence: `${robotsFile} has no 'Sitemap:' directive.`,
              ownerFile: robotsFile,
              proposedChange: "Append 'Sitemap: https://<canonical-production-domain>/sitemap.xml' to robots.txt.",
              acceptance: "robots.txt declares the canonical production sitemap URL.",
              rollback: `Revert ${robotsFile}.`,
              fixGuidance: "Google deprecated sitemap ping in 2023-06; declaring Sitemap in robots.txt and GSC is the active standard."
            });
          }
          for (const smUrl of parsed.sitemaps) {
            try {
              const hostCheck = isNonProductionHost(new URL(smUrl).hostname);
              if (hostCheck.isNonProduction) {
                pushIssue({
                  severity: "P0",
                  category: "indexability",
                  rule: "SEO_NON_PROD_HOST_IN_SITEMAP",
                  file: robotsFile,
                  line: findLineNumber(content, new RegExp(escapeRegex(smUrl))),
                  evidence: `robots.txt Sitemap directive points to non-production host (${hostCheck.reason}): ${smUrl}`,
                  ownerFile: robotsFile,
                  proposedChange: "Replace the localhost/preview Sitemap URL with the canonical HTTPS production origin.",
                  acceptance: "All Sitemap directives in robots.txt point to the verified production domain.",
                  rollback: `Revert ${robotsFile}.`,
                  fixGuidance: "Drive sitemap origins from a production environment variable with fallback validation."
                });
              }
            } catch {
              // ignore non-URL
            }
          }
        } else {
          // Programmatic robots.ts / robots.js check
          if (/disallow\s*:\s*(?:["']\/["']|\[\s*["']\/["']\s*\])/i.test(content) && !/allow\s*:/i.test(content)) {
            pushIssue({
              severity: "P0",
              category: "indexability",
              rule: "SEO_ROBOTS_DISALLOW_ALL",
              file: robotsFile,
              line: findLineNumber(content, /disallow\s*:/i),
              evidence: `${robotsFile} programmatically configures disallow: "/" without allow rules.`,
              ownerFile: robotsFile,
              proposedChange: "Allow public routes in production and gate blanket disallow strictly on non-production environment checks.",
              acceptance: "Built /robots.txt allows public routes in production mode.",
              rollback: `Revert ${robotsFile}.`,
              fixGuidance: "Ensure robots route only blocks crawlers on staging/preview deployments."
            });
          }
        }
      }
    }
  }

  // 2. Sitemap checks
  const sitemapFiles = fileList.filter((f) => /(?:^|\/)sitemap(?:-\d+|_index|-index)?\.(?:xml|ts|tsx|js|mjs)$/i.test(f));
  const depManifestText = [...fileContents.entries()]
    .filter(([rel]) => /(?:^|\/)(?:package\.json|pyproject\.toml|requirements\.txt)$/i.test(rel))
    .map(([, text]) => text)
    .join("\n");
  const hasSitemapPkg = /next-sitemap|@astrojs\/sitemap|@nuxtjs\/sitemap|@nuxtjs\/seo|gatsby-plugin-sitemap|django\.contrib\.sitemaps/i.test(
    depManifestText
  );

  if (focusIncludes("technical")) {
    if (sitemapFiles.length === 0 && !hasSitemapPkg) {
      const fileGuess = guessSitemapTarget(siteProfile?.stack.framework, siteRoot);
      pushIssue({
        severity: "P1",
        category: "crawlability",
        rule: "SEO_SITEMAP_MISSING",
        evidence: "No sitemap.xml, framework sitemap generator (e.g. app/sitemap.ts), or sitemap package detected.",
        ownerFile: fileGuess,
        fileGuess,
        proposedChange: `Implement ${fileGuess} emitting canonical HTTP 200 indexable URLs with accurate lastmod dates.`,
        acceptance: "GET /sitemap.xml returns valid XML <urlset> containing canonical production URLs (status 200, non-noindex).",
        rollback: `Remove ${fileGuess}.`,
        fixGuidance: "Generate sitemap from your authoritative route/content source; exclude 3xx/4xx/noindex/auth pages."
      });
    }

    for (const smFile of sitemapFiles) {
      if (!smFile.endsWith(".xml")) continue;
      const xml = fileContents.get(smFile) ?? "";
      const parsed = parseSitemapXml(xml);
      if (parsed.kind === "invalid") {
        pushIssue({
          severity: "P1",
          category: "crawlability",
          rule: "SEO_SITEMAP_INVALID_XML",
          file: smFile,
          evidence: `${smFile} failed sitemap XML parsing: ${parsed.error ?? "invalid XML structure"}.`,
          ownerFile: smFile,
          proposedChange: "Emit valid XML sitemap with <urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">.",
          acceptance: "Sitemap parses cleanly as urlset or sitemapindex with valid <loc> entries.",
          rollback: `Revert ${smFile}.`,
          fixGuidance: "Escape XML entities in URLs and validate output during build."
        });
      } else if (parsed.kind === "urlset") {
        if (parsed.urls.length > 50000) {
          pushIssue({
            severity: "P2",
            category: "crawlability",
            rule: "SEO_SITEMAP_URL_LIMIT",
            file: smFile,
            evidence: `${smFile} contains ${parsed.urls.length} URLs, exceeding the 50,000 URL per-file sitemap protocol limit.`,
            ownerFile: smFile,
            proposedChange: "Split into multiple <=50,000-URL sitemap files referenced by a sitemap-index.xml.",
            acceptance: "Each sitemap file contains <= 50,000 URLs and is under 50 MB uncompressed.",
            rollback: `Revert ${smFile}.`,
            fixGuidance: "Use a sitemap index when URL count approaches 50,000."
          });
        }
        for (const entry of parsed.urls.slice(0, 500)) {
          try {
            const parsedUrl = new URL(entry.loc);
            const hostCheck = isNonProductionHost(parsedUrl.hostname);
            if (hostCheck.isNonProduction) {
              pushIssue({
                severity: "P0",
                category: "indexability",
                rule: "SEO_NON_PROD_HOST_IN_SITEMAP",
                file: smFile,
                evidence: `Sitemap URL uses non-production host (${hostCheck.reason}): ${entry.loc}`,
                ownerFile: smFile,
                proposedChange: "Generate sitemap <loc> entries using the canonical HTTPS production domain.",
                acceptance: "Zero localhost/staging/preview URLs remain in sitemap.xml.",
                rollback: `Revert ${smFile}.`,
                fixGuidance: "Never hardcode local dev or preview hosts in sitemap URLs."
              });
              break;
            }
            if (parsedRobotsTxt && isPathBlockedByRobots(parsedRobotsTxt, parsedUrl.pathname)) {
              pushIssue({
                severity: "P0",
                category: "indexability",
                rule: "SEO_SITEMAP_URL_BLOCKED_BY_ROBOTS",
                file: smFile,
                evidence: `Sitemap lists ${entry.loc}, whose path ${parsedUrl.pathname} is disallowed by robots.txt.`,
                ownerFile: smFile,
                proposedChange: "Either remove non-indexable URLs from sitemap.xml or permit the public route in robots.txt.",
                acceptance: "No URL listed in sitemap.xml is disallowed by robots.txt.",
                rollback: `Revert ${smFile} / robots.txt.`,
                fixGuidance: "Keep robots.txt and sitemap.xml strictly consistent."
              });
              break;
            }
          } catch {
            // malformed URL
          }
        }
      }
    }
  }

  // 3. Per-file source/template analysis
  let foundAnyMetadata = false;
  let foundAnyCanonical = false;
  let foundAnyJsonLd = false;
  let foundAnyOpenGraph = false;
  let hasTemplateFiles = false;
  const hreflangLocales = new Set<string>();

  for (const [filePath, content] of fileContents.entries()) {
    if (filePath.startsWith(`${seoDir}/`) || /(?:^|\/)package\.json$/i.test(filePath) || filePath.endsWith(".lock")) continue;

    // Compliance: Cloaking User-Agent detection (P0)
    if (focusIncludes("compliance") || focusIncludes("technical")) {
      const cloakingLine = detectCloakingBranch(content);
      if (cloakingLine !== undefined) {
        pushIssue({
          severity: "P0",
          category: "compliance",
          rule: "SEO_CLOAKING_UA_BRANCH",
          file: filePath,
          line: cloakingLine,
          evidence: `Detected crawler User-Agent conditional logic (Googlebot/Baiduspider/Bingbot) in ${filePath}:${cloakingLine}. Serving different content to search crawlers than human users violates Google spam policies (cloaking).`,
          ownerFile: filePath,
          proposedChange: "Remove crawler-specific content branching and serve identical primary content to humans and search crawlers via standard SSR/SSG.",
          acceptance: "No User-Agent-based content divergence exists between crawler and regular user requests.",
          rollback: `Revert ${filePath}.`,
          fixGuidance: "Use SSR, SSG, or prerendering for all users instead of UA-conditional responses."
        });
      }
    }

    // Hardcoded noindex (P0)
    if (focusIncludes("technical") || focusIncludes("meta")) {
      const metaNoindex = /<meta\b[^>]*name\s*=\s*["']robots["'][^>]*content\s*=\s*["'][^"']*noindex/i.exec(content);
      const nextNoindex = /\brobots\s*:\s*\{[^}]*\bindex\s*:\s*false\b/i.exec(content);
      const headerNoindex = /["']X-Robots-Tag["']\s*[,:]\s*["'][^"']*noindex/i.exec(content);
      const hit = metaNoindex ?? nextNoindex ?? headerNoindex;
      if (hit && !isProtectedOrStagingGuardedFile(filePath, content, hit.index)) {
        pushIssue({
          severity: "P0",
          category: "indexability",
          rule: "SEO_HARDCODED_NOINDEX",
          file: filePath,
          line: lineNumberAt(content, hit.index),
          evidence: `${filePath} sets noindex without an apparent staging/preview or private-route guard: ${hit[0].slice(0, 120)}`,
          ownerFile: filePath,
          proposedChange: "Remove hardcoded noindex from public layouts/pages, or gate it strictly to non-production/private routes.",
          acceptance: "Public production pages render without meta robots noindex or X-Robots-Tag: noindex.",
          rollback: `Revert ${filePath}.`,
          fixGuidance: "Confirm whether this route is intentionally private (e.g. /admin, /checkout) before removing noindex."
        });
      }

      // Non-production host in canonical / metadataBase / og:url (P0)
      const nonProdCanonical =
        /(?:canonical|metadataBase|og:url)\s*[:=]\s*(?:new\s+URL\s*\(\s*)?["'](https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|[^"']+\.(?:vercel\.app|netlify\.app|pages\.dev))[^"']*)["']/i.exec(
          content
        );
      if (nonProdCanonical) {
        pushIssue({
          severity: "P0",
          category: "indexability",
          rule: "SEO_NON_PROD_CANONICAL",
          file: filePath,
          line: lineNumberAt(content, nonProdCanonical.index),
          evidence: `${filePath} hardcodes a local/preview URL in canonical/metadataBase: ${nonProdCanonical[1]}`,
          ownerFile: filePath,
          proposedChange: "Replace hardcoded localhost/preview URL with the canonical production origin from site configuration.",
          acceptance: "Rendered canonical links and metadataBase use the verified production origin.",
          rollback: `Revert ${filePath}.`,
          fixGuidance: "Read NEXT_PUBLIC_SITE_URL / SITE_URL with explicit production validation."
        });
      }

      // Spring Security blocking /robots.txt or /sitemap*.xml (P0)
      if (/\.(?:java|kt)$/.test(filePath) && /SecurityFilterChain|HttpSecurity|authorizeHttpRequests/.test(content)) {
        const permitsRobots = /robots\.txt/.test(content);
        const permitsSitemap = /sitemap/.test(content);
        if (!permitsRobots || !permitsSitemap) {
          pushIssue({
            severity: "P0",
            category: "indexability",
            rule: "SEO_SPRING_SECURITY_BLOCKS_ROBOTS",
            file: filePath,
            line: findLineNumber(content, /authorizeHttpRequests|SecurityFilterChain/),
            evidence: `${filePath} defines Spring Security rules without explicitly permitting /robots.txt and /sitemap*.xml (common cause of 302 redirect to /login for crawlers).`,
            ownerFile: filePath,
            proposedChange: "Add requestMatchers(\"/robots.txt\", \"/sitemap*.xml\").permitAll() before authenticated catch-all rules.",
            acceptance: "Unauthenticated GET /robots.txt and /sitemap.xml return HTTP 200 instead of 302/401/403.",
            rollback: `Revert ${filePath}.`,
            fixGuidance: "Never disable authentication globally; permit only public SEO endpoints."
          });
        }
      }

      // Next.js 'use client' component exporting generateMetadata or using <head>
      if (
        /\.(?:tsx?|jsx?)$/.test(filePath) &&
        /^["']use client["']/.test(content.trimStart()) &&
        (/\bexport\s+(?:async\s+)?function\s+generateMetadata\b|\bexport\s+const\s+metadata\b/.test(content) ||
          /<head[\s>]/i.test(content))
      ) {
        pushIssue({
          severity: "P1",
          category: "metadata",
          rule: "SEO_NEXT_CLIENT_METADATA",
          file: filePath,
          line: 1,
          evidence: `${filePath} has 'use client' while defining Next.js metadata or <head>, which App Router ignores or breaks SSR metadata.`,
          ownerFile: filePath,
          proposedChange: "Move metadata / generateMetadata into a Server Component page.tsx or layout.tsx and keep only interactive islands in 'use client' components.",
          acceptance: "Server-rendered HTML includes expected <title>, <meta description>, and <link rel='canonical'>.",
          rollback: `Revert ${filePath}.`,
          fixGuidance: "Next.js App Router metadata exports only execute in Server Components."
        });
      }
    }

    // Track metadata / canonical / JSON-LD / OG signals
    if (
      /<title[\s>]/i.test(content) ||
      /\bgenerateMetadata\b|\bexport\s+const\s+metadata\b|\buseSeoMeta\b|\buseHead\b|<Head[\s>]/i.test(content)
    ) {
      foundAnyMetadata = true;
    }
    if (/rel\s*=\s*["']canonical["']|\balternates\s*:\s*\{[^}]*\bcanonical\b/i.test(content)) {
      foundAnyCanonical = true;
    }
    if (/application\/ld\+json/i.test(content)) {
      foundAnyJsonLd = true;
    }
    if (/property\s*=\s*["']og:|\bopenGraph\s*:/i.test(content)) {
      foundAnyOpenGraph = true;
    }

    // hreflang tracking
    if (focusIncludes("i18n")) {
      for (const match of content.matchAll(/hreflang\s*=\s*["']([^"']+)["']/gi)) {
        if (match[1]) hreflangLocales.add(match[1].toLowerCase());
      }
      if (/\balternates\s*:\s*\{[^}]*\blanguages\s*:\s*\{([^}]+)\}/i.test(content)) {
        const block = /\balternates\s*:\s*\{[^}]*\blanguages\s*:\s*\{([^}]+)\}/i.exec(content)?.[1] ?? "";
        for (const m of block.matchAll(/["']?([a-z]{2}(?:-[A-Za-z]{2,4})?|x-default)["']?\s*:/gi)) {
          if (m[1]) hreflangLocales.add(m[1].toLowerCase());
        }
      }
    }

    // Template/HTML specific checks
    if (TEMPLATE_OR_PAGE_FILE.test(filePath)) {
      hasTemplateFiles = true;
      if (filePath.endsWith(".html") || filePath.endsWith(".htm")) {
        const doc = analyzeHtmlDocument(content);
        if (focusIncludes("meta") && !doc.lang) {
          pushIssue({
            severity: "P1",
            category: "i18n",
            rule: "SEO_MISSING_HTML_LANG",
            file: filePath,
            line: findLineNumber(content, /<html\b/i),
            evidence: `${filePath} omits lang attribute on <html>.`,
            ownerFile: filePath,
            proposedChange: `Add lang="${siteProfile?.defaultLocale ?? settings.defaultLocale}" to the <html> tag.`,
            acceptance: "Rendered HTML starts with <html lang=\"...\"> matching the page locale.",
            rollback: `Revert ${filePath}.`,
            fixGuidance: "Declare primary language on <html> for search engines and accessibility."
          });
        }
        if (focusIncludes("technical") && doc.hasSpaEmptyRoot) {
          pushIssue({
            severity: "P1",
            category: "indexability",
            rule: "SEO_CSR_ONLY_SPA_SHELL",
            file: filePath,
            line: findLineNumber(content, /id\s*=\s*["'](?:root|app)["']/i),
            evidence: `${filePath} renders an empty root container (<div id="root"></div>) with ${doc.wordCount} initial words.`,
            ownerFile: filePath,
            proposedChange: "Pilot build-time prerendering (e.g. vite-ssg / prerender) for public content routes or migrate public marketing/blog routes to SSR/SSG while keeping authenticated app routes CSR.",
            acceptance: "curl initial HTML for public pages contains H1, main body text, title, and canonical without executing client JS.",
            rollback: "Revert prerender/SSR routing configuration.",
            fixGuidance: "Do not treat client-side react-helmet updates alone as fixing CSR crawlability or social previews."
          });
        }
        for (const ld of doc.jsonLdBlocks) {
          if (!ld.valid && focusIncludes("schema")) {
            pushIssue({
              severity: "P2",
              category: "structured_data",
              rule: "SEO_INVALID_JSON_LD",
              file: filePath,
              evidence: `Invalid JSON-LD block #${ld.index} in ${filePath}: ${ld.error ?? "parse error"}`,
              ownerFile: filePath,
              proposedChange: "Fix JSON syntax in the application/ld+json script block and verify schema properties match visible content.",
              acceptance: "JSON.parse succeeds and schema fields match visible page content.",
              rollback: `Revert ${filePath}.`,
              fixGuidance: "Serialize structured data with JSON.stringify (escaping '</script>') rather than string concatenation."
            });
          }
        }
      } else if (/(?:^|\/)layout\.[jt]sx?$/i.test(filePath) && /<html\b/i.test(content) && !/<html\b[^>]*\blang\s*=/i.test(content)) {
        if (focusIncludes("meta") || focusIncludes("i18n")) {
          pushIssue({
            severity: "P1",
            category: "i18n",
            rule: "SEO_MISSING_HTML_LANG",
            file: filePath,
            line: findLineNumber(content, /<html\b/i),
            evidence: `${filePath} renders <html> without a lang attribute.`,
            ownerFile: filePath,
            proposedChange: `Add lang="${siteProfile?.defaultLocale ?? settings.defaultLocale}" to <html> in ${filePath}.`,
            acceptance: "Rendered document has a valid BCP-47 lang attribute on <html>.",
            rollback: `Revert ${filePath}.`,
            fixGuidance: "Set lang dynamically per locale for multi-language sites."
          });
        }
      }

      // Multiple <h1> tags in a single template
      if (focusIncludes("meta")) {
        const h1Matches = [...content.matchAll(/<h1\b[^>]*>/gi)];
        if (h1Matches.length > 1) {
          pushIssue({
            severity: "P1",
            category: "metadata",
            rule: "SEO_MULTIPLE_H1",
            file: filePath,
            line: lineNumberAt(content, h1Matches[1]!.index ?? 0),
            evidence: `${filePath} contains ${h1Matches.length} <h1> elements in one template.`,
            ownerFile: filePath,
            proposedChange: "Keep exactly one primary <h1> per page template and demote secondary headings to <h2>/<h3>.",
            acceptance: "Rendered page exposes a single <h1> describing the primary topic.",
            rollback: `Revert ${filePath}.`,
            fixGuidance: "Maintain logical H1 -> H2 -> H3 heading hierarchy."
          });
        }
      }
    }

    // Image alt & dimension checks in JSX/TSX/HTML/Vue/Astro
    if (/\.(?:tsx|jsx|html?|vue|astro|svelte)$/i.test(filePath)) {
      if (focusIncludes("meta") || focusIncludes("performance")) {
        for (const match of content.matchAll(/<(?:img|Image)\b([^>]*?)\/?>/g)) {
          const attrs = match[1] ?? "";
          const line = lineNumberAt(content, match.index ?? 0);
          if (focusIncludes("meta") && !/\balt\s*=/.test(attrs)) {
            pushIssue({
              severity: "P2",
              category: "metadata",
              rule: "SEO_IMAGE_MISSING_ALT",
              file: filePath,
              line,
              evidence: `Image tag at ${filePath}:${line} is missing an alt attribute: ${match[0].slice(0, 120)}`,
              ownerFile: filePath,
              proposedChange: "Add descriptive alt text (or alt=\"\" only for purely decorative images).",
              acceptance: "All content images have meaningful alt attributes in rendered HTML.",
              rollback: `Revert ${filePath}.`,
              fixGuidance: "Describe the image naturally without stuffing keywords."
            });
          }
          if (
            focusIncludes("performance") &&
            !/\bfill\b/.test(attrs) &&
            (!/\bwidth\s*=/.test(attrs) || !/\bheight\s*=/.test(attrs))
          ) {
            pushIssue({
              severity: "P3",
              category: "performance",
              rule: "SEO_IMAGE_MISSING_DIMENSIONS",
              file: filePath,
              line,
              evidence: `Image tag at ${filePath}:${line} lacks explicit width/height attributes, increasing Cumulative Layout Shift (CLS) risk.`,
              ownerFile: filePath,
              proposedChange: "Specify intrinsic width and height (or Next.js Image fill with sized container).",
              acceptance: "Images reserve layout space prior to load (CLS < 0.1).",
              rollback: `Revert ${filePath}.`,
              fixGuidance: "Add explicit width/height and fetchPriority='high' on hero LCP images."
            });
          }
        }
      }

      // Crawl budget trap links (P3)
      if (focusIncludes("technical") || focusIncludes("performance")) {
        const trapMatch = /href\s*=\s*["']([^"']*[?&](?:sort|filter|facet|order)=[^"']*)["']/i.exec(content);
        if (trapMatch) {
          pushIssue({
            severity: "P3",
            category: "crawlability",
            rule: "SEO_CRAWL_BUDGET_QUERY_TRAP",
            file: filePath,
            line: lineNumberAt(content, trapMatch.index),
            evidence: `${filePath} links to parameterized filter/sort URL (${trapMatch[1]}), which can multiply crawlable duplicates.`,
            ownerFile: filePath,
            proposedChange: "Ensure parameterized listing routes emit canonical to the clean category URL (or noindex,follow when appropriate) and stay excluded from sitemap.xml.",
            acceptance: "Parameterized filter URLs are absent from sitemap.xml and canonicalize properly.",
            rollback: `Revert ${filePath}.`,
            fixGuidance: "Prevent unbounded facet/sort URL combinations from diluting crawl budget."
          });
        }
      }
    }

    // 302 temporary redirect config check (P3)
    if (
      focusIncludes("technical") &&
      (/(?:next\.config\.|vercel\.json|_redirects)/.test(filePath))
    ) {
      const tempRedirect = /permanent\s*:\s*false|statusCode\s*:\s*302|\s302(?:\s|$)/.exec(content);
      if (tempRedirect) {
        pushIssue({
          severity: "P3",
          category: "crawlability",
          rule: "SEO_TEMPORARY_REDIRECT_302",
          file: filePath,
          line: lineNumberAt(content, tempRedirect.index),
          evidence: `${filePath} configures a temporary 302 redirect (${tempRedirect[0].trim()}). Permanent URL migrations should use 301/308.`,
          ownerFile: filePath,
          proposedChange: "Switch permanent URL migrations to permanent: true (301/308) while keeping intentionally temporary redirects as 302.",
          acceptance: "Permanent route migrations return HTTP 301 or 308 in a single hop.",
          rollback: `Revert ${filePath}.`,
          fixGuidance: "Avoid multi-hop redirect chains (A -> B -> C)."
        });
      }
    }
  }

  // Site-wide aggregate checks
  if (hasTemplateFiles) {
    if (focusIncludes("meta") && !foundAnyMetadata) {
      const guess = guessLayoutTarget(siteProfile?.stack.framework, siteRoot);
      pushIssue({
        severity: "P1",
        category: "metadata",
        rule: "SEO_MISSING_TITLE_METADATA",
        evidence: "No <title>, Next.js metadata/generateMetadata, Nuxt useSeoMeta/useHead, or <Head> declarations detected across scanned templates.",
        ownerFile: guess,
        fileGuess: guess,
        proposedChange: `Add framework-native page title and meta description definitions starting in ${guess}.`,
        acceptance: "Every public route outputs a unique <title> (~50-60 chars EN / ~25-30 chars ZH) and <meta name='description'>.",
        rollback: `Revert ${guess}.`,
        fixGuidance: "Use title templates in root layout and dynamic generateMetadata/useSeoMeta on detail pages."
      });
    }
    if (focusIncludes("meta") && !foundAnyCanonical) {
      const guess = guessLayoutTarget(siteProfile?.stack.framework, siteRoot);
      pushIssue({
        severity: "P1",
        category: "indexability",
        rule: "SEO_MISSING_CANONICAL",
        evidence: "No <link rel=\"canonical\"> or alternates.canonical declarations found across scanned templates.",
        ownerFile: guess,
        fileGuess: guess,
        proposedChange: `Configure metadataBase and per-route self-referencing canonical URLs in ${guess} and dynamic page routes.`,
        acceptance: "Each indexable page outputs an absolute production self-referencing <link rel='canonical'>.",
        rollback: `Revert ${guess}.`,
        fixGuidance: "Always resolve canonical against a fixed production origin, never request Host headers or localhost."
      });
    }
    if (focusIncludes("schema") && !foundAnyJsonLd) {
      const guess = guessLayoutTarget(siteProfile?.stack.framework, siteRoot);
      pushIssue({
        severity: "P2",
        category: "structured_data",
        rule: "SEO_MISSING_JSON_LD",
        evidence: "No application/ld+json structured data script detected across scanned templates.",
        ownerFile: guess,
        fileGuess: guess,
        proposedChange: "Add server-rendered JSON-LD (WebSite/Organization in root layout; Article/BlogPosting + BreadcrumbList on content pages) matching visible text.",
        acceptance: "Rendered HTML contains valid JSON-LD whose fields match visible page content.",
        rollback: `Revert ${guess}.`,
        fixGuidance: "Never emit JSON-LD claims (ratings, FAQs, authors) absent from the visible page."
      });
    }
    if (focusIncludes("meta") && !foundAnyOpenGraph) {
      const guess = guessLayoutTarget(siteProfile?.stack.framework, siteRoot);
      pushIssue({
        severity: "P2",
        category: "metadata",
        rule: "SEO_MISSING_OPEN_GRAPH",
        evidence: "No OpenGraph (og:title/og:description/og:image or openGraph metadata) declarations found.",
        ownerFile: guess,
        fileGuess: guess,
        proposedChange: "Declare OpenGraph metadata (title, description, url, image) alongside standard meta tags.",
        acceptance: "Rendered <head> includes og:title, og:description, og:url, and og:image.",
        rollback: `Revert ${guess}.`,
        fixGuidance: "Ensure OpenGraph tags are present in initial SSR HTML for social crawlers."
      });
    }
  } else {
    notes.push("No layout/page template files were found inside the allowed scan paths; template-level checks were skipped.");
  }

  if (focusIncludes("i18n") && hreflangLocales.size > 0 && !hreflangLocales.has("x-default")) {
    pushIssue({
      severity: "P2",
      category: "i18n",
      rule: "SEO_HREFLANG_MISSING_X_DEFAULT",
      evidence: `Detected hreflang locales (${[...hreflangLocales].join(", ")}) without an 'x-default' fallback.`,
      proposedChange: "Add hreflang=\"x-default\" pointing to the default locale or language selector URL and verify bidirectional return links.",
      acceptance: "Every localized URL includes self-referential hreflang, mutual alternates, and x-default.",
      rollback: "Revert alternates/hreflang link changes.",
      fixGuidance: "Ensure hreflang annotations match canonical URLs."
    });
  }

  // Sort P0 -> P1 -> P2 -> P3
  const severityRank: Record<AuditSeverity, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
  issues.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);

  const counts: Record<AuditSeverity, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const item of issues) counts[item.severity] += 1;
  const score = Math.max(0, 100 - counts.P0 * 25 - counts.P1 * 10 - counts.P2 * 4 - counts.P3 * 1);

  const auditId = createShortId("static");
  const summary: AuditSummary = {
    schemaVersion: SCHEMA_VERSION,
    auditId,
    kind: "static",
    createdAt: nowIso(),
    score,
    counts,
    scannedFiles: fileContents.size,
    issues,
    notes
  };

  let summaryPath: string | undefined;
  let reportPath: string | undefined;
  if (input.saveReport !== false) {
    summaryPath = seoPath(seoDir, "audits", auditId, "summary.json");
    reportPath = seoPath(seoDir, "audits", auditId, "report.md");
    await writeJsonGuarded(context, summaryPath, summary);
    await writeTextGuarded(context, reportPath, formatStaticAuditMarkdown(summary));
  }

  const artifactRef = await createRetainedJsonArtifact(
    context,
    summary,
    `Static SEO audit ${auditId}: score ${score}/100 (P0:${counts.P0} P1:${counts.P1} P2:${counts.P2} P3:${counts.P3})`
  );

  const presentation = buildStaticAuditPresentation({
    summary,
    ...(reportPath ? { reportPath } : {}),
    ...(siteRoot ? { siteRoot } : {})
  });

  return okResult(
    {
      ...summary,
      ...(siteRoot ? { siteRoot } : {}),
      ...(summaryPath ? { summaryPath } : {}),
      ...(reportPath ? { reportPath } : {}),
      ...(artifactRef ? { artifactRef } : {})
    } as unknown as JsonObject,
    `Static SEO audit completed (${fileContents.size} files, score ${score}/100, P0:${counts.P0}, P1:${counts.P1}, P2:${counts.P2}, P3:${counts.P3}).`,
    {
      ...(artifactRef ? { artifacts: [artifactRef] } : {}),
      ...(presentation ? { presentation } : {})
    }
  );
}

const DEFAULT_SITE_SUBDIRS = ["public", "static", "app", "pages", "src", "content", "templates", "views", "docs"] as const;
const MONOREPO_FALLBACK_DIRS = ["apps", "web", "frontend", "site", "client"] as const;
const ROOT_DEPLOY_SEO_FILES = /^(?:robots\.(?:txt|ts|tsx|js|mjs)|sitemap(?:-\d+|_index|-index)?\.(?:xml|ts|tsx|js|mjs)|_redirects|vercel\.json|netlify\.toml|package\.json|pyproject\.toml|requirements\.txt)$/i;

async function collectAuditFiles(
  context: PluginToolContext,
  explicitPaths: string[] | undefined,
  siteRoot: string | undefined,
  maxFiles: number,
  skippedOutOfScope: Set<string>
): Promise<string[]> {
  const results = new Set<string>();
  const rootsToScan: string[] = [];

  if (explicitPaths?.length) {
    for (const p of explicitPaths) {
      rootsToScan.push(assertSafeRelativePath(p, "paths[]"));
    }
  } else if (siteRoot) {
    // Collect top-level files directly inside siteRoot (e.g. index.html, robots.txt, next.config.*, package.json)
    context.signal.throwIfAborted();
    const subRootList = await listEntriesIfAccessible(context, siteRoot, skippedOutOfScope, {
      recursive: false,
      maxEntries: 120
    });
    for (const entry of subRootList) {
      if (results.size >= maxFiles) break;
      if (entry.kind === "file" && SOURCE_FILE_EXT.test(entry.path)) {
        results.add(entry.path);
      }
    }

    // Also inspect workspace root-level robots.txt, vercel.json, netlify.toml, etc.
    context.signal.throwIfAborted();
    const workspaceRootList = await listEntriesIfAccessible(context, ".", skippedOutOfScope, {
      recursive: false,
      maxEntries: 100
    });
    for (const entry of workspaceRootList) {
      if (results.size >= maxFiles) break;
      if (entry.kind === "file" && ROOT_DEPLOY_SEO_FILES.test(entry.path)) {
        results.add(entry.path);
      }
    }

    for (const dir of DEFAULT_SITE_SUBDIRS) {
      rootsToScan.push(`${siteRoot}/${dir}`);
    }
  } else {
    context.signal.throwIfAborted();
    const rootList = await listEntriesIfAccessible(context, ".", skippedOutOfScope, { recursive: false, maxEntries: 100 });
    const rootDirs = new Set<string>();
    for (const entry of rootList) {
      if (entry.kind === "directory") {
        rootDirs.add(entry.path);
      } else if (entry.kind === "file" && SOURCE_FILE_EXT.test(entry.path)) {
        results.add(entry.path);
      }
    }
    for (const dir of DEFAULT_SITE_SUBDIRS) {
      rootsToScan.push(dir);
    }
    for (const monoDir of MONOREPO_FALLBACK_DIRS) {
      if (rootDirs.has(monoDir)) {
        rootsToScan.push(monoDir);
      }
    }
  }

  for (const target of rootsToScan) {
    context.signal.throwIfAborted();
    if (results.size >= maxFiles) break;
    if (SOURCE_FILE_EXT.test(target)) {
      results.add(target);
      continue;
    }
    const entries = await listEntriesIfAccessible(context, target, skippedOutOfScope, { recursive: true, maxEntries: 300 });
    for (const entry of entries) {
      if (results.size >= maxFiles) break;
      if (entry.kind !== "file") continue;
      if (/(?:^|\/)(?:node_modules|\.next|dist|build|coverage|\.git)(?:\/|$)/.test(entry.path)) continue;
      if (SOURCE_FILE_EXT.test(entry.path)) results.add(entry.path);
    }
  }
  return [...results].slice(0, maxFiles);
}

function detectCloakingBranch(content: string): number | undefined {
  const botPattern = /\b(?:googlebot|baiduspider|bingbot|yandexbot|duckduckbot|slurp)\b/i;
  const uaPattern = /user-agent|userAgent|navigator\.userAgent/i;
  if (!botPattern.test(content) || !uaPattern.test(content)) return undefined;
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (botPattern.test(lines[i] ?? "")) {
      const windowText = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 4)).join("\n");
      if (uaPattern.test(windowText) && /\b(?:if|switch|\?)\b/.test(windowText)) {
        return i + 1;
      }
    }
  }
  return undefined;
}

function isProtectedOrStagingGuardedFile(filePath: string, content: string, matchIndex: number): boolean {
  if (/(?:^|\/)(?:admin|login|signin|auth|checkout|cart|account|dashboard|preview|staging)(?:\/|\.)/i.test(filePath)) {
    return true;
  }
  const before = content.slice(Math.max(0, matchIndex - 260), matchIndex);
  return /(?:NODE_ENV|VERCEL_ENV|APP_ENV|STAGING|PREVIEW|isPreview|isStaging|isProduction)/i.test(before);
}

function lineNumberAt(text: string, index: number): number {
  return text.slice(0, Math.max(0, index)).split("\n").length;
}

function findLineNumber(text: string, regex: RegExp): number | undefined {
  const match = regex.exec(text);
  return match ? lineNumberAt(text, match.index) : undefined;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function prefixSiteRoot(relPath: string, siteRoot?: string): string {
  return siteRoot ? `${siteRoot}/${relPath}` : relPath;
}

function guessRobotsTarget(framework?: string, siteRoot?: string): string {
  if (framework === "nextjs-app-router") return prefixSiteRoot("app/robots.ts", siteRoot);
  if (framework === "nuxt") return prefixSiteRoot("public/robots.txt", siteRoot);
  if (framework === "astro" || framework === "nextjs-pages-router" || framework?.includes("vite")) {
    return prefixSiteRoot("public/robots.txt", siteRoot);
  }
  return prefixSiteRoot("public/robots.txt", siteRoot);
}

function guessSitemapTarget(framework?: string, siteRoot?: string): string {
  if (framework === "nextjs-app-router") return prefixSiteRoot("app/sitemap.ts", siteRoot);
  if (framework === "nuxt") return prefixSiteRoot("server/routes/sitemap.xml.ts", siteRoot);
  if (framework === "astro") return prefixSiteRoot("astro.config.mjs", siteRoot);
  return prefixSiteRoot("public/sitemap.xml", siteRoot);
}

function guessLayoutTarget(framework?: string, siteRoot?: string): string {
  if (framework === "nextjs-app-router") return prefixSiteRoot("app/layout.tsx", siteRoot);
  if (framework === "nextjs-pages-router") return prefixSiteRoot("pages/_app.tsx", siteRoot);
  if (framework === "nuxt") return prefixSiteRoot("nuxt.config.ts", siteRoot);
  if (framework === "astro") return prefixSiteRoot("src/layouts/Layout.astro", siteRoot);
  return prefixSiteRoot("index.html", siteRoot);
}

function formatStaticAuditMarkdown(summary: AuditSummary): string {
  const lines: string[] = [
    `# Static SEO Audit Report (${summary.auditId})`,
    "",
    `- **Created At**: ${summary.createdAt}`,
    `- **Score**: ${summary.score} / 100`,
    `- **Scanned Files**: ${summary.scannedFiles ?? 0}`,
    `- **Issues**: P0=${summary.counts.P0}, P1=${summary.counts.P1}, P2=${summary.counts.P2}, P3=${summary.counts.P3}`,
    ""
  ];
  if (summary.issues.length === 0) {
    lines.push("No static SEO issues detected within the scanned paths.");
  } else {
    for (const issue of summary.issues) {
      lines.push(
        `## [${issue.severity}] ${issue.rule} (${issue.id})`,
        "",
        `- **Category**: ${issue.category}`,
        ...(issue.file ? [`- **Location**: \`${issue.file}${issue.line ? `:${issue.line}` : ""}\``] : []),
        ...(issue.ownerFile ? [`- **Owner File**: \`${issue.ownerFile}\``] : []),
        `- **Evidence**: ${issue.evidence}`,
        `- **Proposed Change**: ${issue.proposedChange}`,
        `- **Acceptance**: ${issue.acceptance}`,
        `- **Rollback**: ${issue.rollback}`,
        ""
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
