import type { PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import type { JsonObject } from "./types.js";
import { buildSubmitIndexingPresentation } from "./presentation.js";
import {
  SCHEMA_VERSION,
  SeoToolError,
  assertSafeId,
  buildExecutionUncertainty,
  createShortId,
  extractErrorCode,
  extractErrorMessage,
  isNonProductionHost,
  isRecord,
  nowIso,
  okResult,
  parseRetryAfterHeader
} from "./shared.js";
import {
  appendIndexingReceipt,
  indexingLedgerPath,
  loadArticleMeta,
  loadSiteProfile,
  rebuildCalendarIndex,
  resolveEffectiveSettings,
  saveArticleMeta,
  seoPath,
  writeTextGuarded
} from "./storage.js";
import type { ArticleMeta, IndexingReceipt, SeoDirectoryName, SiteProfile } from "./types.js";

export type SubmitIndexingInput = {
  channel: "indexnow" | "gsc_sitemap" | "gsc_inspect" | "google_indexing" | "baidu_handoff" | "baidu_record_receipt";
  urls?: string[];
  articleId?: string;
  releaseId?: string;
  siteUrl?: string;
  sitemapUrl?: string;
  indexNowHost?: string;
  indexNowKey?: string;
  indexNowKeyLocation?: string;
  verifyKeyFile?: boolean;
  requireVerifiedRelease?: boolean;
  schemaType?: string;
  forceNonEligibleGoogleIndexing?: boolean;
  dryRun?: boolean;
  baiduResponse?: {
    remain?: number;
    success?: number;
    not_same_site?: string[];
    not_valid?: string[];
  };
};

const ELIGIBLE_GOOGLE_INDEXING_SCHEMAS = new Set(["jobposting", "broadcastevent"]);

export async function runSubmitIndexing(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as SubmitIndexingInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);
  const siteId = siteProfile?.siteId ?? settings.siteId ?? "default-site";

  let articleMeta: ArticleMeta | undefined;
  if (input.articleId) {
    const safeId = assertSafeId(input.articleId, "articleId");
    articleMeta = await loadArticleMeta(context, seoDir, safeId);
    if (!articleMeta) {
      throw new SeoToolError("SEO_ARTICLE_NOT_FOUND", `Article '${safeId}' not found.`, {
        output: { execution: "not_started", executionSettled: true }
      });
    }
    if (
      input.requireVerifiedRelease !== false &&
      articleMeta.status !== "published" &&
      articleMeta.status !== "indexing_submitted"
    ) {
      throw new SeoToolError(
        "SEO_RELEASE_NOT_VERIFIED",
        `Refused to submit indexing for article '${safeId}' in status '${articleMeta.status}'. Verify live release via PluginCoTreeSeoVerifyRelease first.`,
        {
          recoverable: true,
          remedy: "Run PluginCoTreeSeoVerifyRelease to confirm live HTML, canonical, and sitemap before submitting to indexing channels.",
          output: { execution: "not_started", executionSettled: true, articleId: safeId, status: articleMeta.status }
        }
      );
    }
  }

  const urls = resolveUrls(input, articleMeta);
  const dryRun = input.dryRun ?? settings.dryRunDefault;

  switch (input.channel) {
    case "indexnow":
      return handleIndexNow(input, urls, articleMeta, siteId, siteProfile, seoDir, dryRun, context);
    case "gsc_sitemap":
      return handleGscSitemap(input, siteId, siteProfile, seoDir, dryRun, context);
    case "gsc_inspect":
      return handleGscInspect(input, urls, siteId, siteProfile, seoDir, dryRun, context);
    case "google_indexing":
      return handleGoogleIndexing(input, urls, articleMeta, siteId, seoDir, dryRun, context);
    case "baidu_handoff":
      return handleBaiduHandoff(input, urls, articleMeta, siteId, siteProfile, seoDir, context);
    case "baidu_record_receipt":
      return handleBaiduRecordReceipt(input, urls, articleMeta, siteId, seoDir, context);
    default:
      throw new SeoToolError("SEO_INVALID_CHANNEL", `Unsupported indexing channel: ${String(input.channel)}`, {
        output: { execution: "not_started", executionSettled: true }
      });
  }
}

async function handleIndexNow(
  input: SubmitIndexingInput,
  urls: string[],
  articleMeta: ArticleMeta | undefined,
  siteId: string,
  siteProfile: SiteProfile | undefined,
  seoDir: SeoDirectoryName,
  dryRun: boolean,
  context: PluginToolContext
): Promise<PluginToolResult> {
  if (urls.length === 0) {
    throw new SeoToolError("SEO_INVALID_INPUT", "indexnow requires at least one verified URL (urls[] or verified articleId).", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const parsedUrls = validatePublicUrls(urls);
  const host = input.indexNowHost ?? siteProfile?.indexing.indexNow?.host ?? parsedUrls[0]!.hostname;
  for (const u of parsedUrls) {
    if (u.hostname.toLowerCase() !== host.toLowerCase()) {
      throw new SeoToolError(
        "SEO_INDEXNOW_HOST_MISMATCH",
        `All IndexNow URLs must belong to host '${host}'; found '${u.hostname}' in ${u.toString()}.`,
        { output: { execution: "not_started", executionSettled: true } }
      );
    }
  }

  const key = input.indexNowKey ?? siteProfile?.indexing.indexNow?.key;
  if (!key || !/^[A-Za-z0-9-]{8,128}$/.test(key)) {
    throw new SeoToolError(
      "SEO_INDEXNOW_KEY_REQUIRED",
      "IndexNow requires a valid key (8-128 alphanumeric/hyphen chars) in input.indexNowKey or site.json indexing.indexNow.key, matching the public /<key>.txt verification file on your site.",
      { output: { execution: "not_started", executionSettled: true } }
    );
  }
  const keyLocation =
    input.indexNowKeyLocation ??
    siteProfile?.indexing.indexNow?.keyLocation ??
    `${parsedUrls[0]!.origin}/${key}.txt`;

  const warnings: string[] = [];
  if (input.verifyKeyFile) {
    try {
      const wf = await context.tools.call("WebFetch", { url: keyLocation });
      const text = isRecord(wf) && typeof wf.text === "string" ? wf.text.trim() : "";
      const status = isRecord(wf) && typeof wf.status === "number" ? wf.status : undefined;
      if (status !== 200 || !text.includes(key)) {
        throw new SeoToolError(
          "SEO_INDEXNOW_KEY_FILE_UNVERIFIED",
          `IndexNow key verification file at ${keyLocation} returned HTTP ${status ?? "not_observed"} or did not contain expected key.`,
          {
            recoverable: true,
            remedy: `Deploy ${keyLocation} containing the IndexNow key before submitting URLs.`,
            output: { execution: "not_started", executionSettled: true, keyLocation, httpStatus: status ?? null }
          }
        );
      }
    } catch (error) {
      if (error instanceof SeoToolError) throw error;
      warnings.push(`Could not pre-verify ${keyLocation} via WebFetch (${extractErrorCode(error)}).`);
    }
  }

  const payload = {
    host,
    key,
    keyLocation,
    urlList: parsedUrls.map((u) => u.toString())
  };

  if (dryRun) {
    const receipt = await recordIndexingReceipt(context, seoDir, {
      siteId,
      articleId: articleMeta?.articleId,
      releaseId: input.releaseId ?? articleMeta?.publish.releaseId,
      channel: "indexnow",
      urls: payload.urlList,
      status: "dry_run",
      evidence: `Dry-run validated IndexNow payload for host=${host} (${payload.urlList.length} URL(s)).`,
      warnings,
      nextAction: "Re-run with dryRun=false to dispatch POST https://api.indexnow.org/indexnow."
    });
    const presentation = buildSubmitIndexingPresentation({
      channel: "indexnow",
      status: "dry_run",
      urls: payload.urlList,
      receiptId: receipt.receiptId,
      warnings,
      nextAction: receipt.nextAction,
      ledgerPath: indexingLedgerPath(seoDir)
    });
    return okResult(
      {
        channel: "indexnow",
        status: "dry_run",
        submittedCount: payload.urlList.length,
        host,
        keyLocation,
        receiptId: receipt.receiptId,
        warnings,
        receiptProvesNotificationOnly: true
      } as unknown as JsonObject,
      `IndexNow dry-run validated ${payload.urlList.length} URL(s) for ${host}.`,
      { ...(presentation ? { presentation } : {}) }
    );
  }

  let res;
  try {
    res = await context.network.fetch({
      url: "https://api.indexnow.org/indexnow",
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      timeoutMs: 20000
    });
  } catch (error) {
    const code = extractErrorCode(error);
    const uncertainty = buildExecutionUncertainty(
      /timeout/i.test(code) ? "timeout" : "transport_interrupted",
      "execution",
      `IndexNow POST failed after dispatch (${code}): ${extractErrorMessage(error)}`,
      "Check connectivity to api.indexnow.org and re-submit only if needed (IndexNow is idempotent per URL).",
      code
    );
    const receipt = await recordIndexingReceipt(context, seoDir, {
      siteId,
      articleId: articleMeta?.articleId,
      releaseId: input.releaseId ?? articleMeta?.publish.releaseId,
      channel: "indexnow",
      urls: payload.urlList,
      status: "unconfirmed",
      evidence: uncertainty.evidence,
      warnings,
      nextAction: uncertainty.nextAction,
      uncertainty
    });
    throw new SeoToolError("SEO_INDEXNOW_UNCONFIRMED", uncertainty.evidence, {
      recoverable: true,
      remedy: uncertainty.nextAction,
      uncertainty,
      output: { receiptId: receipt.receiptId, status: "unconfirmed" }
    });
  }

  const retryAfterSec = res.status === 429 ? parseRetryAfterHeader(res.headers) : undefined;
  const status: IndexingReceipt["status"] =
    res.status === 200
      ? "accepted"
      : res.status === 202
        ? "accepted_pending_verification"
        : res.status === 429
          ? "rate_limited"
          : res.status >= 500
            ? "unconfirmed"
            : "rejected";

  const nextAction =
    status === "accepted"
      ? "IndexNow accepted URLs (HTTP 200). Notification does not guarantee crawling, indexing, or ranking."
      : status === "accepted_pending_verification"
        ? `IndexNow received URLs (HTTP 202, key verification pending). Confirm ${keyLocation} is publicly reachable.`
        : status === "rate_limited"
          ? `IndexNow rate limited (HTTP 429). Wait ${retryAfterSec ?? 60}s before retrying.`
          : `IndexNow returned HTTP ${res.status}; inspect keyLocation and URL list before retrying.`;

  const receipt = await recordIndexingReceipt(context, seoDir, {
    siteId,
    articleId: articleMeta?.articleId,
    releaseId: input.releaseId ?? articleMeta?.publish.releaseId,
    channel: "indexnow",
    urls: payload.urlList,
    status,
    httpStatus: res.status,
    ...(retryAfterSec ? { retryAfterSec } : {}),
    evidence: `POST https://api.indexnow.org/indexnow -> HTTP ${res.status} (${payload.urlList.length} URL(s)).`,
    warnings,
    nextAction
  });

  if (articleMeta && (status === "accepted" || status === "accepted_pending_verification")) {
    await markArticleIndexingSubmitted(context, seoDir, articleMeta);
  }

  if (status === "rejected" || status === "rate_limited" || status === "unconfirmed") {
    throw new SeoToolError(
      status === "rate_limited" ? "SEO_INDEXNOW_RATE_LIMITED" : "SEO_INDEXNOW_REJECTED",
      nextAction,
      {
        recoverable: status !== "rejected",
        remedy: nextAction,
        output: {
          channel: "indexnow",
          status,
          httpStatus: res.status,
          ...(retryAfterSec ? { retryAfterSec } : {}),
          receiptId: receipt.receiptId,
          bodyPreview: res.body.slice(0, 400)
        }
      }
    );
  }

  const presentation = buildSubmitIndexingPresentation({
    channel: "indexnow",
    status,
    urls: payload.urlList,
    httpStatus: res.status,
    receiptId: receipt.receiptId,
    warnings,
    nextAction,
    ledgerPath: indexingLedgerPath(seoDir)
  });

  return okResult(
    {
      channel: "indexnow",
      status,
      httpStatus: res.status,
      submittedCount: payload.urlList.length,
      receiptId: receipt.receiptId,
      warnings,
      nextAction,
      receiptProvesNotificationOnly: true
    } as unknown as JsonObject,
    `Submitted ${payload.urlList.length} URL(s) to IndexNow (HTTP ${res.status}, ${status}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleGscSitemap(
  input: SubmitIndexingInput,
  siteId: string,
  siteProfile: SiteProfile | undefined,
  seoDir: SeoDirectoryName,
  dryRun: boolean,
  context: PluginToolContext
): Promise<PluginToolResult> {
  const siteProperty = input.siteUrl ?? siteProfile?.indexing.googleSearchConsole?.property ?? siteProfile?.primaryDomain;
  const sitemapUrl = input.sitemapUrl ?? siteProfile?.indexing.sitemapUrl;
  if (!siteProperty || !sitemapUrl) {
    throw new SeoToolError(
      "SEO_GSC_CONFIG_REQUIRED",
      "gsc_sitemap requires siteUrl (verified GSC property, e.g. sc-domain:example.com or https://example.com/) and sitemapUrl.",
      { output: { execution: "not_started", executionSettled: true } }
    );
  }
  const endpoint = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteProperty)}/sitemaps/${encodeURIComponent(sitemapUrl)}`;
  if (dryRun) {
    const receipt = await recordIndexingReceipt(context, seoDir, {
      siteId,
      channel: "gsc_sitemap",
      urls: [sitemapUrl],
      status: "dry_run",
      evidence: `Dry-run validated GSC sitemap PUT for property=${siteProperty}, sitemap=${sitemapUrl}.`,
      warnings: ["Google deprecated legacy /ping?sitemap in 2023-06; GSC Sitemaps API is the supported endpoint."],
      nextAction: "Re-run with dryRun=false when SEO_GSC_OAUTH is active."
    });
    const presentation = buildSubmitIndexingPresentation({
      channel: "gsc_sitemap",
      status: "dry_run",
      urls: [sitemapUrl],
      receiptId: receipt.receiptId,
      warnings: receipt.warnings,
      nextAction: receipt.nextAction,
      ledgerPath: indexingLedgerPath(seoDir)
    });
    return okResult(
      { channel: "gsc_sitemap", status: "dry_run", endpoint, receiptId: receipt.receiptId, receiptProvesNotificationOnly: true } as unknown as JsonObject,
      `GSC sitemap dry-run validated for ${sitemapUrl}.`,
      { ...(presentation ? { presentation } : {}) }
    );
  }

  const res = await gscFetch(endpoint, "PUT", undefined, context);
  const status: IndexingReceipt["status"] = res.status >= 200 && res.status < 300 ? "accepted" : res.status === 429 ? "rate_limited" : "rejected";
  const receipt = await recordIndexingReceipt(context, seoDir, {
    siteId,
    channel: "gsc_sitemap",
    urls: [sitemapUrl],
    status,
    httpStatus: res.status,
    evidence: `PUT GSC sitemap API -> HTTP ${res.status}.`,
    warnings: [],
    nextAction:
      status === "accepted"
        ? "Sitemap submitted to Google Search Console. Submission confirms receipt only, not indexing."
        : res.status === 401
          ? "SEO_GSC_OAUTH access token expired (~1h lifetime). Refresh the OAuth token in CredentialVault or use a dedicated GSC MCP server."
          : `GSC API returned HTTP ${res.status}.`
  });
  if (status !== "accepted") {
    throw new SeoToolError(res.status === 401 ? "SEO_GSC_TOKEN_EXPIRED" : "SEO_GSC_API_ERROR", receipt.nextAction, {
      recoverable: true,
      output: { httpStatus: res.status, receiptId: receipt.receiptId, bodyPreview: res.body.slice(0, 400) }
    });
  }
  const presentation = buildSubmitIndexingPresentation({
    channel: "gsc_sitemap",
    status,
    urls: [sitemapUrl],
    httpStatus: res.status,
    receiptId: receipt.receiptId,
    nextAction: receipt.nextAction,
    ledgerPath: indexingLedgerPath(seoDir)
  });
  return okResult(
    { channel: "gsc_sitemap", status, httpStatus: res.status, receiptId: receipt.receiptId, receiptProvesNotificationOnly: true } as unknown as JsonObject,
    `Submitted sitemap ${sitemapUrl} to Google Search Console (HTTP ${res.status}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleGscInspect(
  input: SubmitIndexingInput,
  urls: string[],
  siteId: string,
  siteProfile: SiteProfile | undefined,
  seoDir: SeoDirectoryName,
  dryRun: boolean,
  context: PluginToolContext
): Promise<PluginToolResult> {
  const siteProperty = input.siteUrl ?? siteProfile?.indexing.googleSearchConsole?.property ?? siteProfile?.primaryDomain;
  const inspectionUrl = urls[0];
  if (!siteProperty || !inspectionUrl) {
    throw new SeoToolError("SEO_GSC_CONFIG_REQUIRED", "gsc_inspect requires siteUrl (GSC property) and one URL.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  if (dryRun) {
    const presentation = buildSubmitIndexingPresentation({
      channel: "gsc_inspect",
      status: "dry_run",
      urls: [inspectionUrl],
      ledgerPath: indexingLedgerPath(seoDir)
    });
    return okResult(
      { channel: "gsc_inspect", status: "dry_run", siteProperty, inspectionUrl } as unknown as JsonObject,
      `Dry-run validated GSC URL Inspection for ${inspectionUrl}.`,
      { ...(presentation ? { presentation } : {}) }
    );
  }
  const res = await gscFetch(
    "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect",
    "POST",
    JSON.stringify({ inspectionUrl, siteUrl: siteProperty }),
    context
  );
  if (res.status < 200 || res.status >= 300) {
    throw new SeoToolError(
      res.status === 401 ? "SEO_GSC_TOKEN_EXPIRED" : "SEO_GSC_API_ERROR",
      res.status === 401
        ? "SEO_GSC_OAUTH access token expired (~1h lifetime). Refresh token or use a GSC MCP server."
        : `GSC URL Inspection returned HTTP ${res.status}.`,
      { recoverable: true, output: { httpStatus: res.status, bodyPreview: res.body.slice(0, 400) } }
    );
  }
  const parsed = JSON.parse(res.body) as JsonObject;
  const receipt = await recordIndexingReceipt(context, seoDir, {
    siteId,
    channel: "gsc_inspect",
    urls: [inspectionUrl],
    status: "accepted",
    httpStatus: res.status,
    evidence: `GSC URL Inspection completed for ${inspectionUrl} (HTTP ${res.status}).`,
    warnings: [],
    nextAction: "Inspect indexStatusResult.verdict and coverageState; observation date reflects Google's recorded state."
  });
  const presentation = buildSubmitIndexingPresentation({
    channel: "gsc_inspect",
    status: "accepted",
    urls: [inspectionUrl],
    httpStatus: res.status,
    receiptId: receipt.receiptId,
    nextAction: receipt.nextAction,
    ledgerPath: indexingLedgerPath(seoDir)
  });
  return okResult(
    { channel: "gsc_inspect", httpStatus: res.status, receiptId: receipt.receiptId, inspectionResult: parsed } as unknown as JsonObject,
    `Completed GSC URL Inspection for ${inspectionUrl}.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleGoogleIndexing(
  input: SubmitIndexingInput,
  urls: string[],
  articleMeta: ArticleMeta | undefined,
  siteId: string,
  seoDir: SeoDirectoryName,
  dryRun: boolean,
  context: PluginToolContext
): Promise<PluginToolResult> {
  const schemaType = (input.schemaType ?? articleMeta?.schemaType ?? "Article").trim();
  const eligible = ELIGIBLE_GOOGLE_INDEXING_SCHEMAS.has(schemaType.toLowerCase());
  const warnings: string[] = [];

  if (!eligible && input.forceNonEligibleGoogleIndexing !== true) {
    throw new SeoToolError(
      "SEO_GOOGLE_INDEXING_INELIGIBLE",
      `Google Indexing API officially supports ONLY JobPosting or BroadcastEvent pages (current schemaType="${schemaType}"). Use Sitemap + GSC Sitemaps API (gsc_sitemap) for normal articles/docs.`,
      {
        recoverable: true,
        remedy:
          "Use channel='gsc_sitemap' or channel='indexnow' for regular articles. Only pass forceNonEligibleGoogleIndexing=true if you explicitly acknowledge policy and quota risk.",
        output: { execution: "not_started", executionSettled: true, schemaType, eligibleTypes: ["JobPosting", "BroadcastEvent"] }
      }
    );
  }
  if (!eligible) {
    warnings.push(
      `Policy override enabled: schemaType="${schemaType}" is outside Google's official Indexing API eligibility (JobPosting/BroadcastEvent).`
    );
  }
  if (urls.length === 0) {
    throw new SeoToolError("SEO_INVALID_INPUT", "google_indexing requires at least one URL.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const targetUrl = validatePublicUrls(urls)[0]!.toString();
  if (dryRun) {
    const presentation = buildSubmitIndexingPresentation({
      channel: "google_indexing",
      status: "dry_run",
      urls: [targetUrl],
      warnings,
      ledgerPath: indexingLedgerPath(seoDir)
    });
    return okResult(
      { channel: "google_indexing", status: "dry_run", url: targetUrl, schemaType, warnings, receiptProvesNotificationOnly: true } as unknown as JsonObject,
      `Google Indexing API dry-run validated for ${targetUrl}.`,
      { ...(presentation ? { presentation } : {}) }
    );
  }

  const res = await gscFetch(
    "https://indexing.googleapis.com/v3/urlNotifications:publish",
    "POST",
    JSON.stringify({ url: targetUrl, type: "URL_UPDATED" }),
    context
  );
  const status: IndexingReceipt["status"] = res.status >= 200 && res.status < 300 ? "accepted" : res.status === 429 ? "rate_limited" : "rejected";
  const receipt = await recordIndexingReceipt(context, seoDir, {
    siteId,
    articleId: articleMeta?.articleId,
    releaseId: input.releaseId ?? articleMeta?.publish.releaseId,
    channel: "google_indexing",
    urls: [targetUrl],
    status,
    httpStatus: res.status,
    evidence: `Google Indexing API publish -> HTTP ${res.status}.`,
    warnings,
    nextAction:
      status === "accepted"
        ? "Notification received by Google Indexing API (proves notification only, not indexing)."
        : `Google Indexing API returned HTTP ${res.status}.`
  });
  if (articleMeta && status === "accepted") {
    await markArticleIndexingSubmitted(context, seoDir, articleMeta);
  }
  if (status !== "accepted") {
    throw new SeoToolError("SEO_GOOGLE_INDEXING_ERROR", receipt.nextAction, {
      recoverable: status === "rate_limited",
      output: { httpStatus: res.status, receiptId: receipt.receiptId, bodyPreview: res.body.slice(0, 400) }
    });
  }
  const presentation = buildSubmitIndexingPresentation({
    channel: "google_indexing",
    status,
    urls: [targetUrl],
    httpStatus: res.status,
    receiptId: receipt.receiptId,
    warnings,
    nextAction: receipt.nextAction,
    ledgerPath: indexingLedgerPath(seoDir)
  });
  return okResult(
    { channel: "google_indexing", status, httpStatus: res.status, receiptId: receipt.receiptId, warnings, receiptProvesNotificationOnly: true } as unknown as JsonObject,
    `Submitted ${targetUrl} to Google Indexing API (HTTP ${res.status}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleBaiduHandoff(
  input: SubmitIndexingInput,
  urls: string[],
  articleMeta: ArticleMeta | undefined,
  siteId: string,
  siteProfile: SiteProfile | undefined,
  seoDir: SeoDirectoryName,
  context: PluginToolContext
): Promise<PluginToolResult> {
  if (urls.length === 0) {
    throw new SeoToolError("SEO_INVALID_INPUT", "baidu_handoff requires at least one verified URL.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const validated = validatePublicUrls(urls);
  const siteOrigin = input.siteUrl ?? siteProfile?.primaryDomain ?? validated[0]!.origin;
  const tokenEnvVar = siteProfile?.indexing.baiduPush?.tokenEnvVar ?? "SEO_BAIDU_TOKEN";
  const batchId = createShortId("baidu");
  const urlsFilePath = seoPath(seoDir, "publish-queue", batchId, "baidu-urls.txt");
  await writeTextGuarded(context, urlsFilePath, `${validated.map((u) => u.toString()).join("\n")}\n`);

  const powershellSnippet = `curl.exe -sS -H "Content-Type:text/plain" --data-binary "@${urlsFilePath}" "https://data.zz.baidu.com/urls?site=${siteOrigin}&token=$env:${tokenEnvVar}"`;
  const bashSnippet = `curl -sS -H 'Content-Type:text/plain' --data-binary '@${urlsFilePath}' "https://data.zz.baidu.com/urls?site=${siteOrigin}&token=\${${tokenEnvVar}}"`;

  const receipt = await recordIndexingReceipt(context, seoDir, {
    siteId,
    articleId: articleMeta?.articleId,
    releaseId: input.releaseId ?? articleMeta?.publish.releaseId,
    channel: "baidu_handoff",
    urls: validated.map((u) => u.toString()),
    status: "handoff_ready",
    evidence: `Prepared Baidu push URL batch (${validated.length} URL(s)) at ${urlsFilePath}. Token stays in host env ${tokenEnvVar} (not passed through credentials.fetch because Baidu expects token in query string).`,
    warnings: [
      "Verify your site's current Baidu Search Resource Platform eligibility, HTTPS support, and daily quota before executing."
    ],
    nextAction:
      "Execute the command in Plane C (host shell with env secret, without printing the tokenized URL) or submit manually in Baidu Ziyuan platform, then record the response via submit_indexing(channel='baidu_record_receipt')."
  });

  const presentation = buildSubmitIndexingPresentation({
    channel: "baidu_handoff",
    status: "handoff_ready",
    urls: validated.map((u) => u.toString()),
    receiptId: receipt.receiptId,
    warnings: receipt.warnings,
    nextAction: receipt.nextAction,
    ledgerPath: indexingLedgerPath(seoDir),
    urlsFilePath
  });

  return okResult(
    {
      channel: "baidu_handoff",
      status: "handoff_ready",
      receiptId: receipt.receiptId,
      urlsFilePath,
      urlCount: validated.length,
      tokenEnvVar,
      commands: { powershell: powershellSnippet, bash: bashSnippet },
      securityNote: "Do not echo the expanded query URL containing the token into stdout, logs, or workspace files.",
      nextAction: receipt.nextAction
    } as unknown as JsonObject,
    `Prepared Plane C Baidu push handoff (${validated.length} URL(s)) at ${urlsFilePath}.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleBaiduRecordReceipt(
  input: SubmitIndexingInput,
  urls: string[],
  articleMeta: ArticleMeta | undefined,
  siteId: string,
  seoDir: SeoDirectoryName,
  context: PluginToolContext
): Promise<PluginToolResult> {
  if (!input.baiduResponse) {
    throw new SeoToolError("SEO_INVALID_INPUT", "baidu_record_receipt requires baiduResponse ({ remain, success, not_same_site, not_valid }).", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const resp = input.baiduResponse;
  const accepted = (resp.success ?? 0) > 0;
  const receipt = await recordIndexingReceipt(context, seoDir, {
    siteId,
    articleId: articleMeta?.articleId,
    releaseId: input.releaseId ?? articleMeta?.publish.releaseId,
    channel: "baidu_recorded",
    urls,
    status: accepted ? "accepted" : "rejected",
    evidence: `Recorded Baidu push response: success=${resp.success ?? 0}, remain=${resp.remain ?? "not_observed"}, not_same_site=${resp.not_same_site?.length ?? 0}, not_valid=${resp.not_valid?.length ?? 0}.`,
    warnings: [],
    nextAction: "Baidu submission receipt confirms notification only, not indexing or ranking."
  });
  if (articleMeta && accepted) {
    await markArticleIndexingSubmitted(context, seoDir, articleMeta);
  }
  const presentation = buildSubmitIndexingPresentation({
    channel: "baidu_recorded",
    status: receipt.status,
    urls,
    receiptId: receipt.receiptId,
    nextAction: receipt.nextAction,
    ledgerPath: indexingLedgerPath(seoDir)
  });
  return okResult(
    {
      channel: "baidu_recorded",
      status: receipt.status,
      receiptId: receipt.receiptId,
      quotaRemainingHint: resp.remain ?? null,
      receiptProvesNotificationOnly: true
    } as unknown as JsonObject,
    `Recorded Baidu indexing receipt ${receipt.receiptId} (success=${resp.success ?? 0}, remain=${resp.remain ?? "n/a"}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function gscFetch(
  url: string,
  method: "GET" | "POST" | "PUT",
  body: string | undefined,
  context: PluginToolContext
) {
  try {
    return await context.credentials.fetch({
      url,
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      ...(body ? { body } : {}),
      secret: "SEO_GSC_OAUTH",
      authorization: { kind: "bearer" },
      timeoutMs: 25000
    });
  } catch (error) {
    const code = extractErrorCode(error);
    throw new SeoToolError(
      code === "PLUGIN_CREDENTIAL_NOT_FOUND" ? "PLUGIN_CREDENTIAL_NOT_FOUND" : "SEO_GSC_REQUEST_FAILED",
      `GSC/Google API request failed (${code}): ${extractErrorMessage(error)}`,
      {
        recoverable: true,
        remedy: "Configure SEO_GSC_OAUTH in CoTree CredentialVault (note: Google OAuth access tokens expire after ~1 hour).",
        output: { execution: "not_started", executionSettled: true, sourceErrorCode: code }
      }
    );
  }
}

async function recordIndexingReceipt(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  fields: Omit<IndexingReceipt, "schemaVersion" | "receiptId" | "recordedAt">
): Promise<IndexingReceipt> {
  const receipt: IndexingReceipt = {
    schemaVersion: SCHEMA_VERSION,
    receiptId: createShortId("idx"),
    recordedAt: nowIso(),
    ...fields
  };
  await appendIndexingReceipt(context, seoDir, receipt);
  return receipt;
}

async function markArticleIndexingSubmitted(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  meta: ArticleMeta
): Promise<void> {
  meta.status = "indexing_submitted";
  meta.publish.indexingSubmittedAt = nowIso();
  meta.updatedAt = nowIso();
  await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, meta.siteId);
}

function resolveUrls(input: SubmitIndexingInput, articleMeta: ArticleMeta | undefined): string[] {
  if (input.urls && input.urls.length > 0) return input.urls;
  if (articleMeta?.publish.publishedUrl) return [articleMeta.publish.publishedUrl];
  if (articleMeta?.canonicalUrl) return [articleMeta.canonicalUrl];
  return [];
}

function validatePublicUrls(urls: string[]): URL[] {
  const parsed: URL[] = [];
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new SeoToolError("SEO_INVALID_URL", `Invalid URL for indexing submission: ${raw}`, {
        output: { execution: "not_started", executionSettled: true }
      });
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new SeoToolError("SEO_INVALID_URL", `Indexing URL must use http:// or https://: ${raw}`, {
        output: { execution: "not_started", executionSettled: true }
      });
    }
    const hostCheck = isNonProductionHost(url.hostname);
    if (hostCheck.isNonProduction) {
      throw new SeoToolError(
        "SEO_NON_PROD_INDEXING_BLOCKED",
        `Refused to submit non-production URL (${hostCheck.reason}) to search engine indexing: ${raw}`,
        { output: { execution: "not_started", executionSettled: true, url: raw } }
      );
    }
    parsed.push(url);
  }
  return parsed;
}
