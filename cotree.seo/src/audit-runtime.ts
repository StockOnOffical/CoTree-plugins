import type { PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import type { JsonObject } from "./types.js";
import { analyzeHtmlDocument, compareRawVsRendered, type CsrHydrationGap } from "./html.js";
import { buildRuntimeAuditPresentation } from "./presentation.js";
import {
  SCHEMA_VERSION,
  SeoToolError,
  assertSafeRelativePath,
  createShortId,
  extractErrorCode,
  extractErrorMessage,
  isNonProductionHost,
  isRecord,
  nowIso,
  okResult
} from "./shared.js";
import {
  createRetainedJsonArtifact,
  loadSiteProfile,
  readTextIfExists,
  resolveEffectiveSettings,
  seoPath,
  writeJsonGuarded,
  writeTextGuarded
} from "./storage.js";
import type { AuditFinding, AuditSeverity, AuditSummary } from "./types.js";

export type AuditRuntimeInput = {
  url?: string;
  tabId?: string;
  rawHtml?: string;
  rawHtmlFile?: string;
  renderedHtml?: string;
  renderedHtmlFile?: string;
  observedHttpStatus?: number;
  observedHeaders?: Record<string, string>;
  expectedProductionOrigin?: string;
  useBrowser?: boolean;
  captureScreenshot?: boolean;
  saveReport?: boolean;
};

type BrowserObservation = {
  source: "browser_devtools" | "browser_snapshot" | "supplied_html";
  url?: string;
  finalUrl?: string;
  tabId?: string;
  renderedHtml?: string;
  snapshotText?: string;
  snapshotTitle?: string;
  httpStatus?: number;
  redirectChain: Array<{ url: string; status: number }>;
  xRobotsTag?: string;
  contentType?: string;
  cacheControl?: string;
  screenshotArtifact?: JsonObject;
  missingEvidence: string[];
};

export async function runAuditRuntime(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as AuditRuntimeInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);

  // Load optional raw HTML (e.g. saved by `curl -sL -o .seo/cache/raw.html`)
  let rawHtml = input.rawHtml;
  if (!rawHtml && input.rawHtmlFile) {
    const safeRaw = assertSafeRelativePath(input.rawHtmlFile, "rawHtmlFile");
    rawHtml = await readTextIfExists(context, safeRaw, 1048576);
    if (rawHtml === undefined) {
      throw new SeoToolError("SEO_RAW_HTML_NOT_FOUND", `rawHtmlFile does not exist: ${safeRaw}`, {
        output: { execution: "not_started", executionSettled: true, path: safeRaw }
      });
    }
  }

  let suppliedRenderedHtml = input.renderedHtml;
  if (!suppliedRenderedHtml && input.renderedHtmlFile) {
    const safeRendered = assertSafeRelativePath(input.renderedHtmlFile, "renderedHtmlFile");
    suppliedRenderedHtml = await readTextIfExists(context, safeRendered, 1048576);
    if (suppliedRenderedHtml === undefined) {
      throw new SeoToolError("SEO_RENDERED_HTML_NOT_FOUND", `renderedHtmlFile does not exist: ${safeRendered}`, {
        output: { execution: "not_started", executionSettled: true, path: safeRendered }
      });
    }
  }

  const observation = suppliedRenderedHtml !== undefined
    ? buildSuppliedObservation(input, suppliedRenderedHtml)
    : await observeViaHostBrowser(input, context);

  const renderedHtml = observation.renderedHtml ?? "";
  const renderedDoc = renderedHtml
    ? analyzeHtmlDocument(renderedHtml, observation.finalUrl ?? observation.url)
    : analyzeHtmlDocument(
        `<html><head><title>${observation.snapshotTitle ?? ""}</title></head><body>${observation.snapshotText ?? ""}</body></html>`,
        observation.finalUrl ?? observation.url
      );

  const rawDoc = rawHtml ? analyzeHtmlDocument(rawHtml, observation.url ?? observation.finalUrl) : undefined;
  const csrHydrationGap: CsrHydrationGap | undefined = rawDoc ? compareRawVsRendered(rawDoc, renderedDoc) : undefined;

  const expectedProdOrigin = input.expectedProductionOrigin ?? siteProfile?.primaryDomain;
  const issues: AuditFinding[] = [];
  let seq = 1;
  const pushIssue = (finding: Omit<AuditFinding, "id">) => {
    issues.push({
      id: `RUNTIME-${String(seq++).padStart(3, "0")}`,
      ...(observation.finalUrl ?? observation.url ? { url: observation.finalUrl ?? observation.url } : {}),
      ...finding
    });
  };

  // HTTP status & redirects
  if (observation.httpStatus !== undefined && observation.httpStatus >= 400) {
    pushIssue({
      severity: "P0",
      category: "indexability",
      rule: "SEO_RUNTIME_HTTP_ERROR",
      evidence: `Observed HTTP status ${observation.httpStatus} for ${observation.finalUrl ?? observation.url ?? "target page"}.`,
      proposedChange: "Fix server/route handler so indexable pages return HTTP 200 and intentionally missing pages return true 404/410.",
      acceptance: "Target public URL responds with HTTP 200.",
      rollback: "Revert route handler changes.",
      fixGuidance: "Inspect server logs and routing rules for 4xx/5xx failures."
    });
  }
  if (observation.redirectChain.length > 1) {
    pushIssue({
      severity: "P1",
      category: "crawlability",
      rule: "SEO_RUNTIME_REDIRECT_CHAIN",
      evidence: `Observed ${observation.redirectChain.length}-hop redirect chain: ${observation.redirectChain.map((r) => `${r.status} ${r.url}`).join(" -> ")}`,
      proposedChange: "Collapse multi-hop redirects into a single direct 301/308 hop to the canonical URL.",
      acceptance: "Initial URL redirects directly in at most 1 hop with HTTP 301/308.",
      rollback: "Revert redirect rule changes.",
      fixGuidance: "Check CDN, reverse proxy, and app-level trailing-slash/www redirect rules together."
    });
  }

  // X-Robots-Tag and meta robots
  const xRobotsNoindex = Boolean(observation.xRobotsTag && /\bnoindex\b/i.test(observation.xRobotsTag));
  const metaRobotsNoindex = renderedDoc.metaRobots.some((val) => /\bnoindex\b/i.test(val));
  if (xRobotsNoindex || metaRobotsNoindex) {
    pushIssue({
      severity: "P0",
      category: "indexability",
      rule: "SEO_RUNTIME_NOINDEX_ACTIVE",
      evidence: xRobotsNoindex
        ? `Response header X-Robots-Tag includes noindex: ${observation.xRobotsTag}`
        : `Rendered DOM includes meta robots noindex: ${renderedDoc.metaRobots.join("; ")}`,
      proposedChange: "If this page is intended for organic search indexing, remove the noindex directive from its response header or layout.",
      acceptance: "Production page returns neither X-Robots-Tag: noindex nor <meta name='robots' content='noindex'>.",
      rollback: "Restore noindex if page is private or staging.",
      fixGuidance: "Verify environment flag and route protection policy before removing noindex."
    });
  }

  // CSR hydration gap
  if (csrHydrationGap?.csrOnlyDetected) {
    pushIssue({
      severity: "P0",
      category: "indexability",
      rule: "SEO_CSR_HYDRATION_GAP",
      evidence: `Raw HTML has ${csrHydrationGap.rawWordCount} words (H1=${csrHydrationGap.rawHasH1}) vs rendered DOM ${csrHydrationGap.renderedWordCount} words (H1=${csrHydrationGap.renderedHasH1}); ratio=${csrHydrationGap.rawToRenderedWordRatio}.`,
      proposedChange: "Enable SSR, SSG, or build-time prerendering for this route so raw HTML includes primary content, H1, title, canonical, and JSON-LD.",
      acceptance: "Raw HTML word count and H1 match rendered DOM without requiring client JS execution.",
      rollback: "Revert rendering mode configuration.",
      fixGuidance: csrHydrationGap.diagnosis
    });
  } else if (csrHydrationGap && (csrHydrationGap.canonicalInjectedByClient || csrHydrationGap.jsonLdInjectedByClient)) {
    pushIssue({
      severity: "P1",
      category: "metadata",
      rule: "SEO_CLIENT_INJECTED_METADATA",
      evidence: `Client JS injects SEO metadata after load (canonicalInjected=${csrHydrationGap.canonicalInjectedByClient}, jsonLdInjected=${csrHydrationGap.jsonLdInjectedByClient}).`,
      proposedChange: "Emit canonical link and JSON-LD in the server-rendered initial HTML response.",
      acceptance: "Both raw HTML and rendered DOM contain identical canonical and JSON-LD tags.",
      rollback: "Revert server metadata template changes.",
      fixGuidance: "Move head/JSON-LD rendering out of useEffect / client-only hooks."
    });
  }

  // Title & meta description
  const titleLen = renderedDoc.title?.length ?? 0;
  if (!renderedDoc.title?.trim()) {
    pushIssue({
      severity: "P1",
      category: "metadata",
      rule: "SEO_RUNTIME_MISSING_TITLE",
      evidence: "Rendered document has an empty or missing <title>.",
      proposedChange: "Provide a unique, descriptive <title> aligned with the page topic.",
      acceptance: "Rendered page contains a non-empty <title> (roughly 25-60 chars).",
      rollback: "Revert title metadata change.",
      fixGuidance: "Check framework metadata exports and root layout title template."
    });
  } else if (titleLen > 70 || titleLen < 10) {
    pushIssue({
      severity: "P2",
      category: "metadata",
      rule: "SEO_RUNTIME_TITLE_LENGTH",
      evidence: `Rendered <title> length is ${titleLen} chars ("${renderedDoc.title.slice(0, 80)}").`,
      proposedChange: "Refine <title> to ~25-30 CJK characters or ~50-60 Latin characters.",
      acceptance: "Title concisely communicates page intent without truncation.",
      rollback: "Revert title wording.",
      fixGuidance: "Front-load primary topic and avoid repetitive brand suffixes."
    });
  }

  if (!renderedDoc.metaDescription?.trim()) {
    pushIssue({
      severity: "P2",
      category: "metadata",
      rule: "SEO_RUNTIME_MISSING_DESCRIPTION",
      evidence: "Rendered document has no <meta name=\"description\">.",
      proposedChange: "Add a unique meta description summarizing the page value (~70-155 chars).",
      acceptance: "Rendered <head> includes a unique meta description.",
      rollback: "Revert description metadata.",
      fixGuidance: "Write distinct descriptions per route rather than duplicating one sitewide description."
    });
  }

  // Canonical checks
  let canonicalMatch: boolean | null = null;
  if (renderedDoc.canonicals.length === 0) {
    pushIssue({
      severity: "P1",
      category: "indexability",
      rule: "SEO_RUNTIME_MISSING_CANONICAL",
      evidence: "Rendered <head> contains no <link rel=\"canonical\">.",
      proposedChange: "Add an absolute self-referencing <link rel=\"canonical\"> using the production origin.",
      acceptance: "Rendered page declares exactly one valid absolute canonical URL.",
      rollback: "Revert canonical declaration.",
      fixGuidance: "Ensure canonical points to the preferred protocol, host, and trailing-slash form."
    });
  } else {
    if (renderedDoc.canonicals.length > 1) {
      pushIssue({
        severity: "P1",
        category: "indexability",
        rule: "SEO_RUNTIME_MULTIPLE_CANONICALS",
        evidence: `Rendered <head> declares ${renderedDoc.canonicals.length} canonical links: ${renderedDoc.canonicals.join(", ")}`,
        proposedChange: "Deduplicate head management so exactly one canonical tag renders per page.",
        acceptance: "Exactly one <link rel='canonical'> exists in rendered DOM.",
        rollback: "Revert head component changes.",
        fixGuidance: "Check for duplicate layout + page canonical declarations."
      });
    }
    const primaryCanonical = renderedDoc.canonicals[0]!;
    try {
      const canonicalUrl = new URL(primaryCanonical);
      const hostCheck = isNonProductionHost(canonicalUrl.hostname);
      if (hostCheck.isNonProduction) {
        pushIssue({
          severity: "P0",
          category: "indexability",
          rule: "SEO_RUNTIME_NON_PROD_CANONICAL",
          evidence: `Canonical URL points to a ${hostCheck.reason}: ${primaryCanonical}`,
          proposedChange: "Set canonical URL origin to the verified production domain.",
          acceptance: "Canonical URL uses the HTTPS production domain.",
          rollback: "Revert canonical base origin configuration.",
          fixGuidance: "Never derive canonical from localhost or preview deployment hosts."
        });
      }
      if (expectedProdOrigin) {
        const expectedHost = new URL(expectedProdOrigin).origin;
        if (canonicalUrl.origin !== expectedHost) {
          canonicalMatch = false;
          pushIssue({
            severity: "P1",
            category: "indexability",
            rule: "SEO_RUNTIME_CANONICAL_ORIGIN_MISMATCH",
            evidence: `Canonical origin ${canonicalUrl.origin} does not match configured primaryDomain ${expectedHost}.`,
            proposedChange: `Align canonical origin with ${expectedHost}.`,
            acceptance: `Canonical origin equals ${expectedHost}.`,
            rollback: "Revert canonical origin change.",
            fixGuidance: "Confirm site.json primaryDomain matches the canonical production origin."
          });
        } else {
          canonicalMatch = true;
        }
      } else if (observation.finalUrl) {
        const finalParsed = new URL(observation.finalUrl);
        canonicalMatch = canonicalUrl.pathname.replace(/\/$/, "") === finalParsed.pathname.replace(/\/$/, "");
      }
    } catch {
      canonicalMatch = false;
      pushIssue({
        severity: "P1",
        category: "indexability",
        rule: "SEO_RUNTIME_RELATIVE_OR_INVALID_CANONICAL",
        evidence: `Canonical href is not a valid absolute URL: ${primaryCanonical}`,
        proposedChange: "Emit an absolute https:// canonical URL.",
        acceptance: "Canonical parses as a valid absolute HTTPS URL.",
        rollback: "Revert canonical helper.",
        fixGuidance: "Absolute canonical URLs prevent protocol/host ambiguity."
      });
    }
  }

  // Headings
  if (renderedDoc.headings.h1.length === 0) {
    pushIssue({
      severity: "P1",
      category: "metadata",
      rule: "SEO_RUNTIME_MISSING_H1",
      evidence: "Rendered page has no <h1> heading.",
      proposedChange: "Add a single visible <h1> reflecting the page's core topic.",
      acceptance: "Rendered DOM has exactly one non-empty <h1>.",
      rollback: "Revert heading markup.",
      fixGuidance: "Do not hide H1 visually or replace it with styled <div> text."
    });
  } else if (renderedDoc.headings.h1.length > 1) {
    pushIssue({
      severity: "P1",
      category: "metadata",
      rule: "SEO_RUNTIME_MULTIPLE_H1",
      evidence: `Rendered page has ${renderedDoc.headings.h1.length} <h1> elements: ${renderedDoc.headings.h1.slice(0, 4).join(" | ")}`,
      proposedChange: "Keep one primary <h1> and use <h2>/<h3> for sub-sections.",
      acceptance: "Rendered DOM has a single <h1>.",
      rollback: "Revert heading changes.",
      fixGuidance: "Preserve semantic heading hierarchy."
    });
  }

  // JSON-LD
  for (const block of renderedDoc.jsonLdBlocks) {
    if (!block.valid) {
      pushIssue({
        severity: "P2",
        category: "structured_data",
        rule: "SEO_RUNTIME_INVALID_JSON_LD",
        evidence: `Rendered JSON-LD block #${block.index} failed JSON.parse: ${block.error ?? "syntax error"}`,
        proposedChange: "Fix JSON-LD serialization so it produces valid JSON.",
        acceptance: "All application/ld+json script tags parse cleanly.",
        rollback: "Revert JSON-LD script block.",
        fixGuidance: "Validate JSON-LD output in unit tests and Rich Results testing."
      });
    }
  }
  if (renderedDoc.jsonLdBlocks.length === 0) {
    pushIssue({
      severity: "P2",
      category: "structured_data",
      rule: "SEO_RUNTIME_MISSING_JSON_LD",
      evidence: "No application/ld+json structured data found in rendered DOM.",
      proposedChange: "Add server-rendered JSON-LD appropriate to the page type (Article, BreadcrumbList, WebSite, Organization).",
      acceptance: "Rendered DOM contains valid JSON-LD consistent with visible content.",
      rollback: "Remove added JSON-LD block.",
      fixGuidance: "Match JSON-LD properties strictly to visible page text."
    });
  }

  // Images missing alt
  const missingAltCount = renderedDoc.images.filter((img) => !img.hasAlt).length;
  if (missingAltCount > 0) {
    pushIssue({
      severity: "P2",
      category: "metadata",
      rule: "SEO_RUNTIME_IMAGES_MISSING_ALT",
      evidence: `${missingAltCount} of ${renderedDoc.images.length} rendered <img> elements lack non-empty alt attributes.`,
      proposedChange: "Add descriptive alt text to content images.",
      acceptance: "All content images render with descriptive alt attributes.",
      rollback: "Revert image markup.",
      fixGuidance: "Use empty alt=\"\" only for purely decorative images."
    });
  }

  // Broken/empty links
  const brokenLinkCandidates = renderedDoc.links.filter((link) => link.isEmpty).map((l) => l.href || "(empty)");
  if (brokenLinkCandidates.length > 0) {
    pushIssue({
      severity: "P2",
      category: "links",
      rule: "SEO_RUNTIME_NON_CRAWLABLE_LINKS",
      evidence: `${brokenLinkCandidates.length} anchor element(s) use empty, '#', or 'javascript:' href values.`,
      proposedChange: "Use real crawlable <a href=\"/path\"> links for navigation and <button> for JS-only actions.",
      acceptance: "Internal navigation uses real href URLs.",
      rollback: "Revert navigation component changes.",
      fixGuidance: "Search crawlers rely on <a href> links to discover pages."
    });
  }

  const severityRank: Record<AuditSeverity, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
  issues.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);
  const counts: Record<AuditSeverity, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const issue of issues) counts[issue.severity] += 1;
  const score = Math.max(0, 100 - counts.P0 * 25 - counts.P1 * 10 - counts.P2 * 4 - counts.P3 * 1);

  const auditId = createShortId("runtime");
  const summary: AuditSummary = {
    schemaVersion: SCHEMA_VERSION,
    auditId,
    kind: "runtime",
    createdAt: nowIso(),
    score,
    counts,
    ...(observation.url ? { url: observation.url } : {}),
    ...(observation.finalUrl ? { finalUrl: observation.finalUrl } : {}),
    issues,
    notes: observation.missingEvidence
  };

  const fullReport = {
    ...summary,
    observationSource: observation.source,
    ...(observation.httpStatus !== undefined ? { httpStatus: observation.httpStatus } : {}),
    ...(observation.xRobotsTag ? { xRobotsTag: observation.xRobotsTag } : {}),
    ...(observation.contentType ? { contentType: observation.contentType } : {}),
    ...(observation.cacheControl ? { cacheControl: observation.cacheControl } : {}),
    redirectChain: observation.redirectChain,
    meta: {
      lang: renderedDoc.lang ?? null,
      title: renderedDoc.title ?? null,
      metaDescription: renderedDoc.metaDescription ?? null,
      metaRobots: renderedDoc.metaRobots,
      canonicals: renderedDoc.canonicals,
      canonicalMatch,
      openGraph: renderedDoc.openGraph,
      hreflangs: renderedDoc.hreflangs
    },
    headings: {
      h1: renderedDoc.headings.h1,
      h2Count: renderedDoc.headings.h2.length,
      h3Count: renderedDoc.headings.h3.length
    },
    jsonLdResults: renderedDoc.jsonLdBlocks.map((b) => ({
      index: b.index,
      valid: b.valid,
      types: b.types,
      ...(b.error ? { error: b.error } : {})
    })),
    wordCount: renderedDoc.wordCount,
    imageStats: { total: renderedDoc.images.length, missingAlt: missingAltCount },
    linkStats: {
      total: renderedDoc.links.length,
      internal: renderedDoc.links.filter((l) => l.isInternal).length,
      nonCrawlable: brokenLinkCandidates.length,
      crawlTrapCandidates: renderedDoc.links.filter((l) => l.hasCrawlTrapParams).length
    },
    ...(csrHydrationGap ? { csrHydrationGap } : {}),
    ...(observation.screenshotArtifact ? { screenshotArtifact: observation.screenshotArtifact } : {})
  };

  let summaryPath: string | undefined;
  let reportPath: string | undefined;
  if (input.saveReport !== false) {
    summaryPath = seoPath(seoDir, "audits", auditId, "runtime-summary.json");
    reportPath = seoPath(seoDir, "audits", auditId, "runtime-report.md");
    await writeJsonGuarded(context, summaryPath, fullReport);
    await writeTextGuarded(context, reportPath, formatRuntimeReportMarkdown(fullReport));
  }

  const artifactRef = await createRetainedJsonArtifact(
    context,
    fullReport,
    `Runtime SEO audit ${auditId}: score ${score}/100 (P0:${counts.P0} P1:${counts.P1})`
  );

  const presentation = buildRuntimeAuditPresentation({
    summary,
    observationSource: observation.source,
    ...(observation.httpStatus !== undefined ? { httpStatus: observation.httpStatus } : {}),
    wordCount: renderedDoc.wordCount,
    h1Count: renderedDoc.headings.h1.length,
    jsonLdResults: fullReport.jsonLdResults,
    ...(csrHydrationGap ? { csrHydrationGap } : {}),
    ...(reportPath ? { reportPath } : {})
  });

  return okResult(
    {
      ...fullReport,
      ...(summaryPath ? { summaryPath } : {}),
      ...(reportPath ? { reportPath } : {}),
      ...(artifactRef ? { artifactRef } : {})
    } as unknown as JsonObject,
    `Runtime SEO audit completed via ${observation.source} (score ${score}/100, P0:${counts.P0}, P1:${counts.P1}${csrHydrationGap ? `, csrOnly=${csrHydrationGap.csrOnlyDetected}` : ""}).`,
    {
      ...(artifactRef ? { artifacts: [artifactRef] } : {}),
      ...(presentation ? { presentation } : {})
    }
  );
}

function buildSuppliedObservation(input: AuditRuntimeInput, renderedHtml: string): BrowserObservation {
  const headers = normalizeHeaderMap(input.observedHeaders ?? {});
  const missingEvidence: string[] = [];
  if (input.observedHttpStatus === undefined) {
    missingEvidence.push("HTTP status was not supplied with offline renderedHtml; inspect live response headers separately.");
  }
  return {
    source: "supplied_html",
    ...(input.url ? { url: input.url, finalUrl: input.url } : {}),
    renderedHtml,
    ...(input.observedHttpStatus !== undefined ? { httpStatus: input.observedHttpStatus } : {}),
    redirectChain: [],
    ...(headers["x-robots-tag"] ? { xRobotsTag: headers["x-robots-tag"] } : {}),
    ...(headers["content-type"] ? { contentType: headers["content-type"] } : {}),
    ...(headers["cache-control"] ? { cacheControl: headers["cache-control"] } : {}),
    missingEvidence
  };
}

async function observeViaHostBrowser(input: AuditRuntimeInput, context: PluginToolContext): Promise<BrowserObservation> {
  if (input.useBrowser === false) {
    throw new SeoToolError(
      "SEO_RUNTIME_INPUT_REQUIRED",
      "Provide renderedHtml/renderedHtmlFile or allow useBrowser=true to inspect a live page via the CoTree browser.",
      { output: { execution: "not_started", executionSettled: true } }
    );
  }

  const missingEvidence: string[] = [];
  let tabId = input.tabId;
  let observedUrl = input.url;
  let finalUrl = input.url;
  let snapshotText: string | undefined;
  let snapshotTitle: string | undefined;

  // 1. Discover active tab or navigate if URL supplied
  try {
    const tabsRes = await context.browser.listTabs({});
    const tabs = extractTabsList(tabsRes);
    if (!tabId && input.url) {
      const matched = tabs.find((t) => t.url === input.url);
      if (matched?.tabId) tabId = matched.tabId;
    }
    if (!tabId && tabs[0]?.tabId) {
      tabId = tabs[0].tabId;
      if (!observedUrl && tabs[0].url) {
        observedUrl = tabs[0].url;
        finalUrl = tabs[0].url;
      }
    }
  } catch (error) {
    missingEvidence.push(`browser.listTabs unavailable (${extractErrorCode(error)}): ${extractErrorMessage(error)}`);
  }

  // Navigate or take snapshot
  try {
    const snapPayload: JsonObject = {
      ...(tabId ? { tabId } : {}),
      ...(input.url ? { url: input.url } : {})
    };
    const snap = await context.browser.snapshot(snapPayload);
    if (isRecord(snap)) {
      if (typeof snap.url === "string" && snap.url) finalUrl = snap.url;
      if (typeof snap.title === "string") snapshotTitle = snap.title;
      if (typeof snap.text === "string") snapshotText = snap.text;
      if (typeof snap.tabId === "string" && !tabId) tabId = snap.tabId;
    }
  } catch (error) {
    const code = extractErrorCode(error);
    if (code === "TOOL_APPROVAL_REJECTED" || code === "TOOL_APPROVAL_PENDING" || code === "PLUGIN_CAPABILITY_PERMISSION_DENIED") {
      throw error;
    }
    missingEvidence.push(`browser.snapshot failed (${code}): ${extractErrorMessage(error)}`);
  }

  // 2. Read full rendered HTML via DevTools dom.html (permission: dom = inspect, no approval prompt)
  let renderedHtml: string | undefined;
  try {
    const htmlResult = await context.browser.devtools({
      operation: "dom.html",
      cssSelector: "html",
      ...(tabId ? { tabId } : {})
    });
    renderedHtml = extractHtmlFromDevtools(htmlResult);
  } catch (error) {
    missingEvidence.push(`browser.devtools(dom.html) unavailable (${extractErrorCode(error)}): ${extractErrorMessage(error)}`);
  }

  // 3. Read HTTP status, redirects, and X-Robots-Tag via DevTools network.list + network.request
  let httpStatus: number | undefined = input.observedHttpStatus;
  let xRobotsTag: string | undefined;
  let contentType: string | undefined;
  let cacheControl: string | undefined;
  const redirectChain: Array<{ url: string; status: number }> = [];

  try {
    const netList = await context.browser.devtools({
      operation: "network.list",
      view: "summary",
      limit: 50,
      ...(tabId ? { tabId } : {})
    });
    const requests = extractNetworkRecords(netList);
    const targetUrl = finalUrl ?? observedUrl;
    const docReqs = requests.filter(
      (req) =>
        req.resourceType?.toLowerCase() === "document" ||
        (targetUrl && req.url && normalizeForCompare(req.url) === normalizeForCompare(targetUrl))
    );
    for (const req of docReqs) {
      if (req.status && req.status >= 300 && req.status < 400 && req.url) {
        redirectChain.push({ url: req.url, status: req.status });
      }
    }
    const finalDoc = docReqs[docReqs.length - 1] ?? requests[0];
    if (finalDoc?.status !== undefined) httpStatus = finalDoc.status;
    if (finalDoc?.requestId) {
      const detail = await context.browser.devtools({
        operation: "network.request",
        requestId: finalDoc.requestId,
        view: "full",
        ...(tabId ? { tabId } : {})
      });
      const headers = extractResponseHeadersFromDevtools(detail);
      if (headers["x-robots-tag"]) xRobotsTag = headers["x-robots-tag"];
      if (headers["content-type"]) contentType = headers["content-type"];
      if (headers["cache-control"]) cacheControl = headers["cache-control"];
    } else {
      missingEvidence.push("No document network request captured in browser devtools buffer; reload the page to inspect HTTP headers.");
    }
  } catch (error) {
    missingEvidence.push(`browser.devtools(network.list) unavailable (${extractErrorCode(error)}): ${extractErrorMessage(error)}`);
  }

  let screenshotArtifact: JsonObject | undefined;
  if (input.captureScreenshot) {
    try {
      const shot = await context.browser.screenshot({ ...(tabId ? { tabId } : {}) });
      if (isRecord(shot) && Array.isArray(shot.artifacts) && isRecord(shot.artifacts[0])) {
        screenshotArtifact = shot.artifacts[0] as JsonObject;
      }
    } catch (error) {
      missingEvidence.push(`browser.screenshot skipped (${extractErrorCode(error)}): ${extractErrorMessage(error)}`);
    }
  }

  if (!renderedHtml && !snapshotText) {
    throw new SeoToolError(
      "SEO_RUNTIME_OBSERVATION_UNAVAILABLE",
      "Could not observe rendered DOM or snapshot from the CoTree browser. Open the target page in the built-in browser or supply renderedHtml / renderedHtmlFile.",
      {
        recoverable: true,
        remedy: "Start the local dev server and open the page in CoTree browser, or pass renderedHtml/rawHtmlFile.",
        output: { execution: "not_started", executionSettled: true, missingEvidence }
      }
    );
  }

  return {
    source: renderedHtml ? "browser_devtools" : "browser_snapshot",
    ...(observedUrl ? { url: observedUrl } : {}),
    ...(finalUrl ? { finalUrl } : {}),
    ...(tabId ? { tabId } : {}),
    ...(renderedHtml ? { renderedHtml } : {}),
    ...(snapshotText ? { snapshotText } : {}),
    ...(snapshotTitle ? { snapshotTitle } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    redirectChain,
    ...(xRobotsTag ? { xRobotsTag } : {}),
    ...(contentType ? { contentType } : {}),
    ...(cacheControl ? { cacheControl } : {}),
    ...(screenshotArtifact ? { screenshotArtifact } : {}),
    missingEvidence
  };
}

function extractTabsList(value: unknown): Array<{ tabId?: string; url?: string }> {
  if (!isRecord(value)) return [];
  const list = Array.isArray(value.tabs) ? value.tabs : Array.isArray(value.items) ? value.items : [];
  return list
    .filter(isRecord)
    .map((tab) => ({
      ...(typeof tab.tabId === "string" ? { tabId: tab.tabId } : typeof tab.id === "string" ? { tabId: tab.id } : {}),
      ...(typeof tab.url === "string" ? { url: tab.url } : {})
    }));
}

function extractHtmlFromDevtools(value: unknown): string | undefined {
  if (typeof value === "string" && value.includes("<")) return value;
  if (!isRecord(value)) return undefined;
  for (const key of ["html", "outerHTML", "outerHtml", "content", "result"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.includes("<")) return candidate;
    if (isRecord(candidate)) {
      const nested = extractHtmlFromDevtools(candidate);
      if (nested) return nested;
    }
  }
  if (Array.isArray(value.nodes) && isRecord(value.nodes[0])) {
    return extractHtmlFromDevtools(value.nodes[0]);
  }
  return undefined;
}

function extractNetworkRecords(value: unknown): Array<{ requestId?: string; url?: string; status?: number; resourceType?: string }> {
  if (!isRecord(value)) return [];
  const list = Array.isArray(value.requests)
    ? value.requests
    : Array.isArray(value.entries)
      ? value.entries
      : Array.isArray(value.items)
        ? value.items
        : [];
  return list.filter(isRecord).map((item) => ({
    ...(typeof item.requestId === "string" ? { requestId: item.requestId } : typeof item.id === "string" ? { requestId: item.id } : {}),
    ...(typeof item.url === "string" ? { url: item.url } : {}),
    ...(typeof item.status === "number" ? { status: item.status } : typeof item.httpStatus === "number" ? { status: item.httpStatus } : {}),
    ...(typeof item.resourceType === "string" ? { resourceType: item.resourceType } : {})
  }));
}

function extractResponseHeadersFromDevtools(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const candidates = [value.responseHeaders, isRecord(value.response) ? value.response.headers : undefined, value.headers];
  for (const candidate of candidates) {
    if (isRecord(candidate)) {
      const map: Record<string, string> = {};
      for (const [k, v] of Object.entries(candidate)) {
        if (typeof v === "string") map[k.toLowerCase()] = v;
      }
      if (Object.keys(map).length > 0) return map;
    }
  }
  return {};
}

function normalizeHeaderMap(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

function normalizeForCompare(url: string): string {
  return url.replace(/#.*$/, "").replace(/\/$/, "");
}

function formatRuntimeReportMarkdown(report: Record<string, unknown>): string {
  const counts = report.counts as Record<AuditSeverity, number>;
  const issues = report.issues as AuditFinding[];
  const lines = [
    `# Runtime SEO Audit Report (${String(report.auditId)})`,
    "",
    `- **URL**: ${String(report.finalUrl ?? report.url ?? "not_observed")}`,
    `- **Observation Source**: ${String(report.observationSource)}`,
    `- **HTTP Status**: ${report.httpStatus !== undefined ? String(report.httpStatus) : "not_observed"}`,
    `- **Score**: ${String(report.score)} / 100 (P0:${counts.P0}, P1:${counts.P1}, P2:${counts.P2}, P3:${counts.P3})`,
    ""
  ];
  if (isRecord(report.csrHydrationGap)) {
    const gap = report.csrHydrationGap;
    lines.push(
      "## Raw HTML vs Rendered DOM (CSR Hydration Gap)",
      "",
      `- **CSR-Only Detected**: ${String(gap.csrOnlyDetected)}`,
      `- **Words**: raw=${String(gap.rawWordCount)} vs rendered=${String(gap.renderedWordCount)} (ratio=${String(gap.rawToRenderedWordRatio)})`,
      `- **Diagnosis**: ${String(gap.diagnosis)}`,
      ""
    );
  }
  for (const issue of issues) {
    lines.push(
      `## [${issue.severity}] ${issue.rule} (${issue.id})`,
      "",
      `- **Evidence**: ${issue.evidence}`,
      `- **Proposed Change**: ${issue.proposedChange}`,
      `- **Acceptance**: ${issue.acceptance}`,
      ""
    );
  }
  return `${lines.join("\n")}\n`;
}
