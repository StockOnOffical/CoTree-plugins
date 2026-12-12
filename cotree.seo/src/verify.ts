import type { PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import type { JsonObject } from "./types.js";
import { analyzeHtmlDocument, parseSitemapXml } from "./html.js";
import { buildVerifyReleasePresentation } from "./presentation.js";
import {
  SCHEMA_VERSION,
  SeoToolError,
  assertSafeId,
  assertSafeRelativePath,
  createShortId,
  extractErrorCode,
  extractErrorMessage,
  isRecord,
  nowIso,
  okResult
} from "./shared.js";
import {
  appendPublishReceipt,
  listArticleMetas,
  loadArticleMeta,
  loadSiteProfile,
  publishLedgerPath,
  readPublishReceipts,
  readTextIfExists,
  rebuildCalendarIndex,
  resolveEffectiveSettings,
  saveArticleMeta
} from "./storage.js";
import type {
  ArticleMeta,
  PublishAdapterKind,
  ReleaseCheckItem,
  ReleaseVerificationEvidence,
  SeoDirectoryName,
  SiteProfile
} from "./types.js";

export type VerifyReleaseInput = {
  articleId?: string;
  releaseId?: string;
  publicUrl?: string;
  sitemapUrl?: string;
  expectedMarker?: string;
  observedHtml?: string;
  observedHtmlFile?: string;
  observedHttpStatus?: number;
  observedHeaders?: Record<string, string>;
  observedSitemapXml?: string;
  observedSitemapFile?: string;
  observedDeploymentId?: string;
  useBrowser?: boolean;
  useWebFetch?: boolean;
  checkGithubDeployment?: boolean;
  requireSitemap?: boolean;
};

export async function runVerifyRelease(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as VerifyReleaseInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);

  const meta = await resolveTargetArticle(input, context, seoDir);
  const releaseId = input.releaseId ?? meta.publish.releaseId;
  if (!releaseId) {
    throw new SeoToolError(
      "SEO_RELEASE_NOT_FOUND",
      `Article '${meta.articleId}' has no recorded releaseId. Execute publish_execute before verify_release.`,
      { output: { execution: "not_started", executionSettled: true, articleId: meta.articleId } }
    );
  }

  const receipts = await readPublishReceipts(context, seoDir);
  const releaseReceipts = receipts.filter((r) => r.releaseId === releaseId);
  const latestReleaseReceipt = releaseReceipts[releaseReceipts.length - 1];
  const publicUrl = input.publicUrl ?? meta.publish.publishedUrl ?? meta.canonicalUrl;
  const sitemapUrl = input.sitemapUrl ?? siteProfile?.indexing.sitemapUrl ?? deriveDefaultSitemapUrl(publicUrl);
  const checkedAt = nowIso();
  const checks: ReleaseCheckItem[] = [];

  // 1. Merge / Commit evidence
  const commitOrMergeRef =
    meta.publish.mergeSha ??
    meta.publish.commitSha ??
    meta.publish.externalId ??
    latestReleaseReceipt?.mergeSha ??
    latestReleaseReceipt?.commitSha ??
    latestReleaseReceipt?.externalId;

  if (commitOrMergeRef) {
    checks.push({
      name: "merge_or_commit",
      required: true,
      status: "passed",
      observedAt: checkedAt,
      evidence: `Recorded release reference: ${commitOrMergeRef}`
    });
  } else if (
    input.checkGithubDeployment &&
    meta.reviewApproval?.mode === "github_pr" &&
    meta.reviewApproval.repo &&
    meta.reviewApproval.prNumber
  ) {
    const ghMerge = await probeGithubPrMerge(meta.reviewApproval.repo, meta.reviewApproval.prNumber, context);
    checks.push({
      name: "merge_or_commit",
      required: true,
      status: ghMerge.merged ? "passed" : "failed",
      observedAt: checkedAt,
      evidence: ghMerge.evidence,
      ...(!ghMerge.merged ? { nextAction: "Confirm PR merge completed before verifying live release." } : {})
    });
  } else {
    checks.push({
      name: "merge_or_commit",
      required: true,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: "No mergeSha, commitSha, or externalId recorded for this release yet.",
      nextAction: "Record handoff commit/external ID via publish_execute(action='record_handoff_receipt') or complete PR merge."
    });
  }

  // 2. Deployment evidence (optional unless explicitly requested)
  const deploymentRequired = Boolean(input.checkGithubDeployment);
  if (input.observedDeploymentId ?? meta.publish.deploymentId) {
    const depId = input.observedDeploymentId ?? meta.publish.deploymentId!;
    checks.push({
      name: "deployment",
      required: deploymentRequired,
      status: "passed",
      observedAt: checkedAt,
      evidence: `Observed deploymentId=${depId}.`
    });
  } else if (
    input.checkGithubDeployment &&
    meta.reviewApproval?.repo &&
    (meta.publish.mergeSha ?? meta.publish.commitSha)
  ) {
    const sha = (meta.publish.mergeSha ?? meta.publish.commitSha)!;
    const ghStatus = await probeGithubCommitStatus(meta.reviewApproval.repo, sha, context);
    checks.push({
      name: "deployment",
      required: true,
      status: ghStatus.passed ? "passed" : ghStatus.pending ? "stale_cache" : "failed",
      observedAt: checkedAt,
      evidence: ghStatus.evidence,
      ...(!ghStatus.passed ? { nextAction: "Wait for CI/deployment status to succeed, then re-run verify_release with the same releaseId." } : {})
    });
  } else {
    checks.push({
      name: "deployment",
      required: false,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: "Deployment ID was not separately observed; relying on live public HTML and sitemap checks."
    });
  }

  // 3. Public HTML + canonical + no-noindex evidence
  const pageObs = await observePublicPage(input, publicUrl, context);
  const expectedMarker = (input.expectedMarker ?? meta.title).trim();

  if (!pageObs.html && !pageObs.textExcerpt) {
    checks.push({
      name: "public_page",
      required: true,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: pageObs.evidence,
      nextAction: `Observe ${publicUrl} via browser or pass observedHtml / observedHtmlFile, then re-run verify_release.`
    });
    checks.push({
      name: "canonical",
      required: true,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: "Canonical could not be checked because raw/rendered HTML was not observed.",
      nextAction: "Inspect page HTML via browser devtools or curl snapshot."
    });
    checks.push({
      name: "robots_indexable",
      required: true,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: "Robots directives could not be checked because HTML/headers were not observed.",
      nextAction: "Inspect page HTML and HTTP headers."
    });
  } else if (pageObs.httpStatus !== undefined && pageObs.httpStatus !== 200) {
    checks.push({
      name: "public_page",
      required: true,
      status: pageObs.httpStatus === 404 ? "stale_cache" : "failed",
      observedAt: checkedAt,
      evidence: `Observed HTTP ${pageObs.httpStatus} at ${publicUrl} (${pageObs.source}).`,
      nextAction:
        pageObs.httpStatus === 404
          ? "Deployment or CDN propagation may still be in progress; retry verify_release after deployment completes."
          : "Investigate server error on target public URL."
    });
    checks.push({
      name: "canonical",
      required: true,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: `Skipped canonical validation because HTTP status was ${pageObs.httpStatus}.`
    });
    checks.push({
      name: "robots_indexable",
      required: true,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: `Skipped robots validation because HTTP status was ${pageObs.httpStatus}.`
    });
  } else if (pageObs.html) {
    const doc = analyzeHtmlDocument(pageObs.html, publicUrl);
    const markerFound =
      doc.visibleText.toLowerCase().includes(expectedMarker.toLowerCase()) ||
      (doc.title ?? "").toLowerCase().includes(expectedMarker.toLowerCase()) ||
      doc.headings.h1.some((h) => h.toLowerCase().includes(expectedMarker.toLowerCase()));

    checks.push({
      name: "public_page",
      required: true,
      status: markerFound ? "passed" : "stale_cache",
      observedAt: checkedAt,
      evidence: markerFound
        ? `Public HTML (${pageObs.source}) contains expected marker/title "${expectedMarker.slice(0, 80)}" (${doc.wordCount} words).`
        : `Public HTML (${pageObs.source}) does not contain expected marker "${expectedMarker.slice(0, 80)}" yet (title="${doc.title ?? ""}").`,
      ...(!markerFound
        ? { nextAction: "CDN/edge cache or CI build may still serve an older version. Keep published_pending_verify and re-run verify_release later." }
        : {})
    });

    const normalizedExpectedCanonical = normalizeUrlForCompare(meta.canonicalUrl);
    const matchingCanonical = doc.canonicals.some((c) => normalizeUrlForCompare(c) === normalizedExpectedCanonical);
    checks.push({
      name: "canonical",
      required: true,
      status: matchingCanonical ? "passed" : doc.canonicals.length === 0 ? "failed" : "stale_cache",
      observedAt: checkedAt,
      evidence: matchingCanonical
        ? `Rendered <link rel="canonical"> matches ${meta.canonicalUrl}.`
        : `Expected canonical ${meta.canonicalUrl}, observed: ${doc.canonicals.join(", ") || "(none)"}.`,
      ...(!matchingCanonical ? { nextAction: "Verify page canonical template outputs the exact production canonicalUrl." } : {})
    });

    const xRobots = pageObs.headers["x-robots-tag"] ?? "";
    const hasNoindex =
      /\bnoindex\b/i.test(xRobots) || doc.metaRobots.some((m) => /\bnoindex\b/i.test(m));
    checks.push({
      name: "robots_indexable",
      required: true,
      status: hasNoindex ? "failed" : "passed",
      observedAt: checkedAt,
      evidence: hasNoindex
        ? `Page is blocked from indexing (X-Robots-Tag="${xRobots}", metaRobots=${doc.metaRobots.join("; ")}).`
        : "No noindex directive detected in observed HTML or response headers.",
      ...(hasNoindex ? { nextAction: "Remove accidental noindex directive before submitting for indexing." } : {})
    });
  } else {
    // WebFetch cleaned text fallback — truthfully cannot verify <link rel="canonical">!
    const textFound = (pageObs.textExcerpt ?? "").toLowerCase().includes(expectedMarker.toLowerCase());
    checks.push({
      name: "public_page",
      required: true,
      status: textFound ? "passed" : "stale_cache",
      observedAt: checkedAt,
      evidence: textFound
        ? `WebFetch text excerpt contains expected marker "${expectedMarker.slice(0, 80)}".`
        : `WebFetch text excerpt did not contain "${expectedMarker.slice(0, 80)}".`,
      ...(!textFound ? { nextAction: "Wait for deployment/cache refresh and re-run verify_release." } : {})
    });
    checks.push({
      name: "canonical",
      required: true,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: "WebFetch strips HTML <head> tags and cannot verify <link rel=\"canonical\">.",
      nextAction: "Inspect rendered HTML via browser (useBrowser=true) or pass observedHtml / observedHtmlFile."
    });
    checks.push({
      name: "robots_indexable",
      required: true,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: "WebFetch strips <meta name='robots'> tags; HTML inspection is required.",
      nextAction: "Inspect rendered HTML via browser or curl snapshot."
    });
  }

  // 4. Sitemap presence check
  const requireSitemap = input.requireSitemap !== false;
  const sitemapObs = await observeSitemap(input, sitemapUrl, context);
  if (!sitemapObs.xml) {
    checks.push({
      name: "sitemap",
      required: requireSitemap,
      status: "not_observed",
      observedAt: checkedAt,
      evidence: sitemapObs.evidence,
      nextAction: sitemapUrl
        ? `Provide observedSitemapXml / observedSitemapFile or allow WebFetch for ${sitemapUrl}.`
        : "Configure indexing.sitemapUrl in site.json and pass sitemapUrl."
    });
  } else {
    const parsedSitemap = parseSitemapXml(sitemapObs.xml);
    const targetNorm = normalizeUrlForCompare(meta.canonicalUrl);
    if (parsedSitemap.kind === "urlset") {
      const found = parsedSitemap.urls.some((entry) => normalizeUrlForCompare(entry.loc) === targetNorm);
      checks.push({
        name: "sitemap",
        required: requireSitemap,
        status: found ? "passed" : "stale_cache",
        observedAt: checkedAt,
        evidence: found
          ? `Canonical URL ${meta.canonicalUrl} is present in sitemap (${parsedSitemap.urls.length} URLs checked).`
          : `Canonical URL ${meta.canonicalUrl} was NOT found in sitemap (${parsedSitemap.urls.length} URLs checked).`,
        ...(!found
          ? { nextAction: "Rebuild/refresh sitemap.xml or wait for CDN cache expiry, then re-run verify_release." }
          : {})
      });
    } else if (parsedSitemap.kind === "sitemapindex") {
      checks.push({
        name: "sitemap",
        required: requireSitemap,
        status: "not_observed",
        observedAt: checkedAt,
        evidence: `Observed sitemapindex referencing ${parsedSitemap.childSitemaps.length} child sitemap(s): ${parsedSitemap.childSitemaps.slice(0, 5).join(", ")}.`,
        nextAction: "Pass the specific child sitemap URL (e.g. sitemap-blog.xml) to verify_release."
      });
    } else {
      checks.push({
        name: "sitemap",
        required: requireSitemap,
        status: "failed",
        observedAt: checkedAt,
        evidence: `Sitemap XML is invalid: ${parsedSitemap.error ?? "parse failure"}.`,
        nextAction: "Fix sitemap XML generation and redeploy."
      });
    }
  }

  const unsatisfiedChecks = checks
    .filter((item) => item.required && item.status !== "passed")
    .map((item) => `${item.name}:${item.status}`);
  const allRequiredPassed = unsatisfiedChecks.length === 0;

  const verification: ReleaseVerificationEvidence = {
    releaseId,
    articleId: meta.articleId,
    checkedAt,
    allRequiredPassed,
    checks,
    unsatisfiedChecks
  };

  const adapterKind: PublishAdapterKind =
    siteProfile?.publishAdapters.find((a) => a.id === meta.publish.adapterId)?.kind ??
    latestReleaseReceipt?.adapterKind ??
    "git_static";

  if (allRequiredPassed) {
    const receiptId = createShortId("ver");
    await appendPublishReceipt(context, seoDir, {
      schemaVersion: SCHEMA_VERSION,
      receiptId,
      releaseId,
      idempotencyKey: meta.publish.idempotencyKey ?? latestReleaseReceipt?.idempotencyKey ?? releaseId,
      siteId: meta.siteId,
      articleId: meta.articleId,
      publishEpoch: meta.publish.publishEpoch,
      adapterId: meta.publish.adapterId ?? latestReleaseReceipt?.adapterId ?? "default-git-static",
      adapterKind,
      approvedContentHash: meta.reviewApproval?.approvedContentHash ?? meta.contentHash,
      status: "published",
      recordedAt: checkedAt,
      executionSettled: true,
      publishedUrl: publicUrl,
      ...(meta.publish.mergeSha ? { mergeSha: meta.publish.mergeSha } : {}),
      ...(meta.publish.commitSha ? { commitSha: meta.publish.commitSha } : {}),
      ...(input.observedDeploymentId ? { deploymentId: input.observedDeploymentId } : {}),
      verification
    });

    meta.status = meta.status === "indexing_submitted" ? "indexing_submitted" : "published";
    meta.publish.verifiedAt = checkedAt;
    meta.publish.publishedUrl = publicUrl;
    if (input.observedDeploymentId) meta.publish.deploymentId = input.observedDeploymentId;
    meta.updatedAt = checkedAt;
    await saveArticleMeta(context, seoDir, meta);
    await rebuildCalendarIndex(context, seoDir, meta.siteId);
  }

  const resultStatus = allRequiredPassed ? meta.status : "published_pending_verify";
  const presentation = buildVerifyReleasePresentation({
    articleId: meta.articleId,
    releaseId,
    publicUrl,
    ...(sitemapUrl ? { sitemapUrl } : {}),
    status: resultStatus,
    verification,
    ledgerPath: publishLedgerPath(seoDir)
  });

  return okResult(
    {
      articleId: meta.articleId,
      releaseId,
      publicUrl,
      sitemapUrl: sitemapUrl ?? null,
      verified: allRequiredPassed,
      status: resultStatus,
      verification,
      nextAction: allRequiredPassed
        ? "Release verified across merge/commit, public HTML, canonical, robots, and sitemap. You may now call PluginCoTreeSeoSubmitIndexing (e.g. IndexNow)."
        : `Release remains published_pending_verify (${unsatisfiedChecks.join(", ")}). Resolve or wait for cache refresh and re-run verify_release with releaseId="${releaseId}".`
    } as unknown as JsonObject,
    allRequiredPassed
      ? `Verified release ${releaseId} for ${meta.articleId}; status transitioned to ${meta.status}.`
      : `Release ${releaseId} remains published_pending_verify (${unsatisfiedChecks.join(", ")}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function resolveTargetArticle(
  input: VerifyReleaseInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<ArticleMeta> {
  if (input.articleId) {
    const safeId = assertSafeId(input.articleId, "articleId");
    const meta = await loadArticleMeta(context, seoDir, safeId);
    if (!meta) {
      throw new SeoToolError("SEO_ARTICLE_NOT_FOUND", `Article '${safeId}' not found.`, {
        output: { execution: "not_started", executionSettled: true }
      });
    }
    return meta;
  }
  if (input.releaseId) {
    const metas = await listArticleMetas(context, seoDir);
    const byMeta = metas.find((m) => m.publish.releaseId === input.releaseId);
    if (byMeta) return byMeta;
    const receipts = await readPublishReceipts(context, seoDir);
    const byReceipt = receipts.find((r) => r.releaseId === input.releaseId);
    if (byReceipt) {
      const meta = await loadArticleMeta(context, seoDir, byReceipt.articleId);
      if (meta) return meta;
    }
    throw new SeoToolError("SEO_RELEASE_NOT_FOUND", `No article found for releaseId '${input.releaseId}'.`, {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  throw new SeoToolError("SEO_INVALID_INPUT", "verify_release requires articleId or releaseId.", {
    output: { execution: "not_started", executionSettled: true }
  });
}

async function observePublicPage(
  input: VerifyReleaseInput,
  publicUrl: string,
  context: PluginToolContext
): Promise<{
  source: string;
  html?: string;
  textExcerpt?: string;
  httpStatus?: number;
  headers: Record<string, string>;
  evidence: string;
}> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.observedHeaders ?? {})) {
    headers[k.toLowerCase()] = v;
  }

  if (input.observedHtml !== undefined) {
    return {
      source: "supplied_html",
      html: input.observedHtml,
      ...(input.observedHttpStatus !== undefined ? { httpStatus: input.observedHttpStatus } : {}),
      headers,
      evidence: "Analyzed supplied observedHtml."
    };
  }
  if (input.observedHtmlFile) {
    const safePath = assertSafeRelativePath(input.observedHtmlFile, "observedHtmlFile");
    const html = await readTextIfExists(context, safePath, 1048576);
    if (html === undefined) {
      return { source: "file_missing", headers, evidence: `observedHtmlFile not found: ${safePath}` };
    }
    return {
      source: `file:${safePath}`,
      html,
      ...(input.observedHttpStatus !== undefined ? { httpStatus: input.observedHttpStatus } : {}),
      headers,
      evidence: `Loaded HTML from ${safePath}.`
    };
  }
  if (input.useBrowser) {
    try {
      await context.browser.snapshot({ url: publicUrl });
      const dom = await context.browser.devtools({ operation: "dom.html", cssSelector: "html" });
      const html = extractStringField(dom, ["html", "outerHTML", "outerHtml", "content"]);
      if (html) {
        return {
          source: "browser_devtools",
          html,
          ...(input.observedHttpStatus !== undefined ? { httpStatus: input.observedHttpStatus } : {}),
          headers,
          evidence: `Observed rendered DOM via host browser for ${publicUrl}.`
        };
      }
    } catch (error) {
      return {
        source: "browser_unavailable",
        headers,
        evidence: `Host browser observation failed (${extractErrorCode(error)}): ${extractErrorMessage(error)}`
      };
    }
  }
  if (input.useWebFetch !== false) {
    try {
      const wf = await context.tools.call("WebFetch", { url: publicUrl });
      if (isRecord(wf)) {
        const status = typeof wf.status === "number" ? wf.status : undefined;
        const text = typeof wf.text === "string" ? wf.text : "";
        return {
          source: "webfetch_cleaned_text",
          textExcerpt: text,
          ...(status !== undefined ? { httpStatus: status } : {}),
          headers,
          evidence: `WebFetch retrieved ${publicUrl} (HTTP ${status ?? "not_observed"}).`
        };
      }
    } catch (error) {
      return {
        source: "webfetch_unavailable",
        headers,
        evidence: `WebFetch failed (${extractErrorCode(error)}): ${extractErrorMessage(error)}`
      };
    }
  }
  return {
    source: "not_observed",
    headers,
    evidence: "No HTML observation source succeeded or was provided."
  };
}

async function observeSitemap(
  input: VerifyReleaseInput,
  sitemapUrl: string | undefined,
  context: PluginToolContext
): Promise<{ xml?: string; evidence: string }> {
  if (input.observedSitemapXml !== undefined) {
    return { xml: input.observedSitemapXml, evidence: "Analyzed supplied observedSitemapXml." };
  }
  if (input.observedSitemapFile) {
    const safePath = assertSafeRelativePath(input.observedSitemapFile, "observedSitemapFile");
    const xml = await readTextIfExists(context, safePath, 1048576);
    if (xml !== undefined) return { xml, evidence: `Loaded sitemap XML from ${safePath}.` };
    return { evidence: `observedSitemapFile not found: ${safePath}` };
  }
  if (sitemapUrl && input.useWebFetch !== false) {
    try {
      const wf = await context.tools.call("WebFetch", { url: sitemapUrl });
      if (isRecord(wf) && typeof wf.text === "string" && wf.text.trim()) {
        return { xml: wf.text, evidence: `Fetched sitemap XML via WebFetch from ${sitemapUrl}.` };
      }
    } catch (error) {
      return { evidence: `WebFetch for sitemap ${sitemapUrl} failed (${extractErrorCode(error)}): ${extractErrorMessage(error)}` };
    }
  }
  return { evidence: "Sitemap XML was neither supplied nor fetched." };
}

async function probeGithubPrMerge(
  repo: string,
  prNumber: number,
  context: PluginToolContext
): Promise<{ merged: boolean; evidence: string }> {
  try {
    const res = await context.credentials.fetch({
      url: `https://api.github.com/repos/${repo}/pulls/${prNumber}`,
      method: "GET",
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      secret: "SEO_GITHUB_TOKEN",
      authorization: { kind: "bearer" },
      timeoutMs: 15000
    });
    if (res.status < 200 || res.status >= 300) {
      return { merged: false, evidence: `GitHub PR probe returned HTTP ${res.status}.` };
    }
    const pr = JSON.parse(res.body) as Record<string, unknown>;
    return {
      merged: pr.merged === true,
      evidence: `GitHub PR #${prNumber} merged=${String(pr.merged === true)}, merge_commit_sha=${String(pr.merge_commit_sha ?? "none")}.`
    };
  } catch (error) {
    return { merged: false, evidence: `GitHub PR probe failed (${extractErrorCode(error)}): ${extractErrorMessage(error)}` };
  }
}

async function probeGithubCommitStatus(
  repo: string,
  sha: string,
  context: PluginToolContext
): Promise<{ passed: boolean; pending: boolean; evidence: string }> {
  try {
    const res = await context.credentials.fetch({
      url: `https://api.github.com/repos/${repo}/commits/${sha}/status`,
      method: "GET",
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      secret: "SEO_GITHUB_TOKEN",
      authorization: { kind: "bearer" },
      timeoutMs: 15000
    });
    if (res.status < 200 || res.status >= 300) {
      return { passed: false, pending: false, evidence: `GitHub commit status returned HTTP ${res.status}.` };
    }
    const status = JSON.parse(res.body) as Record<string, unknown>;
    const state = typeof status.state === "string" ? status.state : "not_observed";
    return {
      passed: state === "success",
      pending: state === "pending",
      evidence: `GitHub combined commit status for ${sha} is '${state}'.`
    };
  } catch (error) {
    return {
      passed: false,
      pending: false,
      evidence: `GitHub commit status probe failed (${extractErrorCode(error)}): ${extractErrorMessage(error)}`
    };
  }
}

function extractStringField(value: unknown, keys: string[]): string | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  for (const key of keys) {
    if (typeof value[key] === "string") return value[key] as string;
  }
  return undefined;
}

function deriveDefaultSitemapUrl(publicUrl: string): string | undefined {
  try {
    return `${new URL(publicUrl).origin}/sitemap.xml`;
  } catch {
    return undefined;
  }
}

function normalizeUrlForCompare(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const pathname = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : parsed.pathname;
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return url.trim().replace(/\/+$/, "");
  }
}
