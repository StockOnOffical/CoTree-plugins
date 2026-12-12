import type { PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import type { JsonObject } from "./types.js";
import { analyzeHtmlDocument, countContentWords } from "./html.js";
import { buildApproveArticlePresentation, buildArticleManagePresentation } from "./presentation.js";
import {
  SCHEMA_VERSION,
  SeoToolError,
  assertSafeId,
  assertSafeSlug,
  buildExecutionUncertainty,
  createShortId,
  dayKey,
  extractErrorCode,
  extractErrorMessage,
  isNonProductionHost,
  isRecord,
  normalizeLineEndings,
  nowIso,
  okResult,
  parseFrontmatterDocument,
  scanForSecrets,
  serializeFrontmatterDocument,
  sha256Prefixed
} from "./shared.js";
import {
  articleDraftPath,
  articleMetaPath,
  articleQualityPath,
  listArticleMetas,
  loadArticleMeta,
  loadSiteProfile,
  readPublishReceipts,
  readTextIfExists,
  rebuildCalendarIndex,
  resolveEffectiveSettings,
  saveArticleMeta,
  writeJsonGuarded,
  writeTextGuarded
} from "./storage.js";
import type {
  ArticleMeta,
  GuardrailReport,
  GuardrailViolation,
  ReviewApprovalRecord,
  SeoDirectoryName,
  SeoSettings,
  SiteProfile
} from "./types.js";

export type ArticleManageInput = {
  action: "create" | "update" | "lint" | "submit_review" | "request_changes" | "get" | "list" | "archive";
  articleId?: string;
  slug?: string;
  title?: string;
  description?: string;
  canonicalUrl?: string;
  locale?: string;
  targetKeyword?: string;
  secondaryKeywords?: string[];
  schemaType?: string;
  author?: string;
  sources?: string[];
  frontmatter?: JsonObject;
  markdown?: string;
  reviewComment?: string;
  statusFilter?: string;
  redirectTo?: string;
  gone410?: boolean;
};

export type ApproveArticleInput = {
  articleId: string;
  expectedContentHash: string;
  mode?: "local_approval" | "github_pr";
  reviewerNote?: string;
  approvalWindowHours?: number;
  repo?: string;
  prNumber?: number;
  expectedBaseBranch?: string;
  minApprovals?: number;
  allowedPathPrefixes?: string[];
};

export async function runArticleManage(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as ArticleManageInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);
  const siteId = siteProfile?.siteId ?? settings.siteId ?? "default-site";

  switch (input.action) {
    case "list":
      return handleListArticles(input, context, seoDir);
    case "get":
      return handleGetArticle(input, context, seoDir);
    case "create":
      return handleCreateArticle(input, context, seoDir, siteId, siteProfile, settings);
    case "update":
      return handleUpdateArticle(input, context, seoDir, siteId, siteProfile);
    case "lint":
      return handleLintArticle(input, context, seoDir, siteProfile, settings);
    case "submit_review":
      return handleSubmitReview(input, context, seoDir, siteId, siteProfile, settings);
    case "request_changes":
      return handleRequestChanges(input, context, seoDir, siteId);
    case "archive":
      return handleArchiveArticle(input, context, seoDir, siteId);
    default:
      throw new SeoToolError("SEO_INVALID_ACTION", `Unsupported article_manage action: ${String(input.action)}`, {
        output: { execution: "not_started", executionSettled: true }
      });
  }
}

async function handleListArticles(
  input: ArticleManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<PluginToolResult> {
  const metas = await listArticleMetas(context, seoDir);
  const filtered = input.statusFilter ? metas.filter((m) => m.status === input.statusFilter) : metas;
  const rows = filtered.map((m) => ({
    articleId: m.articleId,
    slug: m.slug,
    title: m.title,
    targetKeyword: m.targetKeyword,
    canonicalUrl: m.canonicalUrl,
    status: m.status,
    contentHash: m.contentHash,
    approvedContentHash: m.reviewApproval?.approvedContentHash ?? null,
    publishAt: m.schedule?.publishAt ?? null,
    publishEpoch: m.publish.publishEpoch,
    updatedAt: m.updatedAt
  }));
  const presentation = buildArticleManagePresentation({
    action: "list",
    articles: rows,
    ...(input.statusFilter ? { statusFilter: input.statusFilter } : {})
  });
  return okResult(
    {
      total: filtered.length,
      articles: rows
    } as unknown as JsonObject,
    `Listed ${filtered.length} SEO article(s).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleGetArticle(
  input: ArticleManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  const meta = await requireArticleMeta(context, seoDir, articleId);
  const draftPath = articleDraftPath(seoDir, articleId);
  const draftText = await readTextIfExists(context, draftPath);
  const liveContentHash = draftText !== undefined ? sha256Prefixed(draftText) : null;
  const hashDriftedFromMeta = liveContentHash !== null && liveContentHash !== meta.contentHash;
  const hashDriftedFromApproval =
    Boolean(meta.reviewApproval?.approvedContentHash) &&
    liveContentHash !== null &&
    liveContentHash !== meta.reviewApproval?.approvedContentHash;

  const presentation = buildArticleManagePresentation({
    action: "get",
    meta,
    contentHash: liveContentHash ?? meta.contentHash,
    draftPath,
    hashDriftedFromApproval
  });

  return okResult(
    {
      articleId,
      metaPath: articleMetaPath(seoDir, articleId),
      draftPath,
      meta,
      liveContentHash,
      hashDriftedFromMeta,
      hashDriftedFromApproval,
      ...(draftText !== undefined ? { draft: draftText } : {})
    } as unknown as JsonObject,
    `Loaded article ${articleId} (status=${meta.status}, hashDriftedFromApproval=${hashDriftedFromApproval}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleCreateArticle(
  input: ArticleManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string,
  siteProfile: SiteProfile | undefined,
  settings: SeoSettings
): Promise<PluginToolResult> {
  if (!input.slug || !input.title || !input.targetKeyword) {
    throw new SeoToolError("SEO_INVALID_INPUT", "create requires slug, title, and targetKeyword.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const slug = assertSafeSlug(input.slug);
  const dateStamp = dayKey().replace(/-/g, "");
  const articleId = assertSafeId(input.articleId ?? `${dateStamp}-${slug}`.slice(0, 96), "articleId");
  const existing = await loadArticleMeta(context, seoDir, articleId);
  if (existing) {
    throw new SeoToolError("SEO_ARTICLE_EXISTS", `Article ${articleId} already exists. Use action='update' instead.`, {
      output: { execution: "not_started", executionSettled: true, articleId }
    });
  }

  const primaryDomain = siteProfile?.primaryDomain ?? settings.primaryDomain;
  const canonicalUrl = input.canonicalUrl ?? (primaryDomain ? `${primaryDomain.replace(/\/$/, "")}/blog/${slug}` : "");
  if (!canonicalUrl) {
    throw new SeoToolError(
      "SEO_CANONICAL_REQUIRED",
      "Provide canonicalUrl or configure primaryDomain in site.json before creating an article.",
      { output: { execution: "not_started", executionSettled: true } }
    );
  }

  const locale = input.locale ?? siteProfile?.defaultLocale ?? settings.defaultLocale;
  const description = input.description ?? "";
  const secondaryKeywords = input.secondaryKeywords ?? [];
  const sources = input.sources ?? [];
  const frontmatter: JsonObject = {
    ...(input.frontmatter ?? {}),
    title: input.title,
    description,
    slug,
    canonical: canonicalUrl,
    locale,
    targetKeyword: input.targetKeyword,
    secondaryKeywords,
    ...(input.schemaType ? { schemaType: input.schemaType } : { schemaType: "Article" }),
    ...(input.author ? { author: input.author } : {}),
    sources
  };

  const hasBody = typeof input.markdown === "string" && input.markdown.trim().length > 0;
  const body = hasBody
    ? input.markdown!
    : `# ${input.title}\n\n<!-- Write original, evidence-backed content targeting "${input.targetKeyword}". Include >= 2 internal links and factual sources. -->\n\n## Overview\n\n## Key Steps\n\n## References\n`;

  const draftContent = serializeFrontmatterDocument(frontmatter, body);
  const draftPath = articleDraftPath(seoDir, articleId);
  await writeTextGuarded(context, draftPath, draftContent);

  const now = nowIso();
  const contentHash = sha256Prefixed(draftContent);
  const meta: ArticleMeta = {
    schemaVersion: SCHEMA_VERSION,
    articleId,
    siteId,
    slug,
    title: input.title,
    description,
    canonicalUrl,
    locale,
    targetKeyword: input.targetKeyword,
    secondaryKeywords,
    schemaType: input.schemaType ?? "Article",
    ...(input.author ? { author: input.author } : {}),
    sources,
    status: hasBody ? "drafting" : "briefed",
    contentHash,
    createdAt: now,
    updatedAt: now,
    reviewApproval: null,
    schedule: null,
    publish: {
      publishEpoch: 1,
      uncertainty: null
    }
  };

  const metaPath = await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, siteId);

  const presentation = buildArticleManagePresentation({
    action: "create",
    meta,
    contentHash,
    draftPath
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      contentHash,
      metaPath,
      draftPath,
      canonicalUrl,
      nextAction: "Edit draft.md as needed, run article_manage(action='lint'), then article_manage(action='submit_review')."
    } as unknown as JsonObject,
    `Created SEO article ${articleId} (${meta.status}) at ${draftPath}.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleUpdateArticle(
  input: ArticleManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string,
  _siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  const meta = await requireArticleMeta(context, seoDir, articleId);
  const draftPath = articleDraftPath(seoDir, articleId);
  const currentDraft = (await readTextIfExists(context, draftPath)) ?? "";
  const parsed = parseFrontmatterDocument(currentDraft);

  const updatedTitle = input.title ?? meta.title;
  const updatedDescription = input.description ?? meta.description;
  const updatedSlug = input.slug ? assertSafeSlug(input.slug) : meta.slug;
  const updatedCanonical = input.canonicalUrl ?? meta.canonicalUrl;
  const updatedLocale = input.locale ?? meta.locale;
  const updatedKeyword = input.targetKeyword ?? meta.targetKeyword;
  const updatedSecondary = input.secondaryKeywords ?? meta.secondaryKeywords;
  const updatedSources = input.sources ?? meta.sources;
  const updatedAuthor = input.author ?? meta.author;
  const updatedSchemaType = input.schemaType ?? meta.schemaType;

  const mergedFrontmatter: JsonObject = {
    ...parsed.frontmatter,
    ...(input.frontmatter ?? {}),
    title: updatedTitle,
    description: updatedDescription,
    slug: updatedSlug,
    canonical: updatedCanonical,
    locale: updatedLocale,
    targetKeyword: updatedKeyword,
    secondaryKeywords: updatedSecondary,
    ...(updatedSchemaType ? { schemaType: updatedSchemaType } : {}),
    ...(updatedAuthor ? { author: updatedAuthor } : {}),
    sources: updatedSources
  };
  const nextBody = input.markdown !== undefined ? input.markdown : parsed.body;
  const nextDraft = serializeFrontmatterDocument(mergedFrontmatter, nextBody);
  await writeTextGuarded(context, draftPath, nextDraft);

  const nextHash = sha256Prefixed(nextDraft);
  const contentChanged = nextHash !== meta.contentHash;
  let approvalInvalidated = false;
  let nextStatus = meta.status;
  let publishEpoch = meta.publish.publishEpoch;

  if (contentChanged) {
    if (meta.status === "published" || meta.status === "indexing_submitted" || meta.status === "needs_refresh") {
      publishEpoch += 1;
      nextStatus = "drafting";
      meta.reviewApproval = null;
      meta.schedule = null;
    } else if (meta.status === "approved" || meta.status === "scheduled" || meta.status === "pending_review") {
      approvalInvalidated = meta.status === "approved" || meta.status === "scheduled";
      nextStatus = "drafting";
      meta.reviewApproval = null;
      meta.schedule = null;
    } else if (meta.status === "briefed" || meta.status === "changes_requested" || meta.status === "lint_failed") {
      nextStatus = "drafting";
    }
  }

  meta.title = updatedTitle;
  meta.description = updatedDescription;
  meta.slug = updatedSlug;
  meta.canonicalUrl = updatedCanonical;
  meta.locale = updatedLocale;
  meta.targetKeyword = updatedKeyword;
  meta.secondaryKeywords = updatedSecondary;
  meta.sources = updatedSources;
  if (updatedAuthor) meta.author = updatedAuthor;
  if (updatedSchemaType) meta.schemaType = updatedSchemaType;
  meta.contentHash = nextHash;
  meta.status = nextStatus;
  meta.publish.publishEpoch = publishEpoch;
  meta.updatedAt = nowIso();

  const metaPath = await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, siteId);

  const presentation = buildArticleManagePresentation({
    action: "update",
    meta,
    contentHash: nextHash,
    draftPath,
    approvalInvalidated
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      contentHash: nextHash,
      contentChanged,
      approvalInvalidated,
      publishEpoch,
      metaPath,
      draftPath
    } as unknown as JsonObject,
    `Updated article ${articleId} (status=${meta.status}${approvalInvalidated ? ", previous approval invalidated due to content edit" : ""}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleLintArticle(
  input: ArticleManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined,
  settings: SeoSettings
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  const meta = await requireArticleMeta(context, seoDir, articleId);
  const report = await evaluateArticleGuardrails(context, seoDir, meta, siteProfile, settings);

  meta.contentHash = report.checkedContentHash;
  meta.guardrails = {
    passed: report.passed,
    checkedContentHash: report.checkedContentHash,
    checkedAt: report.checkedAt,
    blockerCount: report.blockerCount,
    warningCount: report.warningCount
  };
  meta.updatedAt = nowIso();
  const qualityPath = articleQualityPath(seoDir, articleId);
  await writeJsonGuarded(context, qualityPath, report);
  await saveArticleMeta(context, seoDir, meta);

  const presentation = buildArticleManagePresentation({
    action: "lint",
    meta,
    contentHash: report.checkedContentHash,
    draftPath: articleDraftPath(seoDir, articleId),
    qualityReportPath: qualityPath,
    guardrails: report
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      contentHash: report.checkedContentHash,
      guardrails: report,
      qualityReportPath: qualityPath
    } as unknown as JsonObject,
    `Guardrail lint for ${articleId}: passed=${report.passed} (blockers=${report.blockerCount}, warnings=${report.warningCount}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleSubmitReview(
  input: ArticleManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string,
  siteProfile: SiteProfile | undefined,
  settings: SeoSettings
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  const meta = await requireArticleMeta(context, seoDir, articleId);
  const report = await evaluateArticleGuardrails(context, seoDir, meta, siteProfile, settings);

  const qualityPath = articleQualityPath(seoDir, articleId);
  await writeJsonGuarded(context, qualityPath, report);

  meta.contentHash = report.checkedContentHash;
  meta.guardrails = {
    passed: report.passed,
    checkedContentHash: report.checkedContentHash,
    checkedAt: report.checkedAt,
    blockerCount: report.blockerCount,
    warningCount: report.warningCount
  };
  meta.updatedAt = nowIso();

  if (!report.passed) {
    meta.status = "lint_failed";
    await saveArticleMeta(context, seoDir, meta);
    await rebuildCalendarIndex(context, seoDir, siteId);
    throw new SeoToolError(
      "SEO_GUARDRAILS_FAILED",
      `Cannot submit ${articleId} for review: ${report.blockerCount} guardrail blocker(s) found (${report.blockers.map((b) => b.code).join(", ")}).`,
      {
        recoverable: true,
        remedy: "Resolve all blocker violations in draft.md and re-run submit_review.",
        output: {
          execution: "not_started",
          executionSettled: true,
          articleId,
          status: "lint_failed",
          guardrails: report,
          qualityReportPath: qualityPath
        } as unknown as JsonObject
      }
    );
  }

  meta.status = "pending_review";
  meta.reviewApproval = null;
  const metaPath = await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, siteId);

  const draftPath = articleDraftPath(seoDir, articleId);
  const presentation = buildArticleManagePresentation({
    action: "submit_review",
    meta,
    contentHash: meta.contentHash,
    draftPath,
    qualityReportPath: qualityPath,
    guardrails: report
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      contentHash: meta.contentHash,
      guardrails: report,
      metaPath,
      draftPath,
      qualityReportPath: qualityPath,
      nextAction:
        "Article contentHash is frozen in pending_review. Ask a human reviewer to inspect draft.md and then confirm via PluginCoTreeSeoApproveArticle (or GitHub PR review)."
    } as unknown as JsonObject,
    `Article ${articleId} passed guardrails and entered pending_review (contentHash=${meta.contentHash}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleRequestChanges(
  input: ArticleManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  const meta = await requireArticleMeta(context, seoDir, articleId);
  meta.status = "changes_requested";
  meta.reviewApproval = null;
  meta.schedule = null;
  if (input.reviewComment) meta.reviewComment = input.reviewComment;
  meta.updatedAt = nowIso();
  const metaPath = await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, siteId);

  const presentation = buildArticleManagePresentation({
    action: "request_changes",
    meta,
    contentHash: meta.contentHash,
    draftPath: articleDraftPath(seoDir, articleId)
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      reviewComment: meta.reviewComment ?? null,
      metaPath
    } as unknown as JsonObject,
    `Article ${articleId} moved to changes_requested.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleArchiveArticle(
  input: ArticleManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  const meta = await requireArticleMeta(context, seoDir, articleId);
  const wasLive =
    meta.status === "published" ||
    meta.status === "indexing_submitted" ||
    meta.status === "needs_refresh" ||
    Boolean(meta.publish.publishedUrl);

  if (wasLive && !input.redirectTo && !input.gone410) {
    throw new SeoToolError(
      "SEO_ARCHIVE_REDIRECT_REQUIRED",
      `Archiving previously published article ${articleId} requires either redirectTo (301 target URL) or gone410=true to prevent silent de-indexing / broken backlinks.`,
      {
        recoverable: true,
        remedy: "Specify redirectTo for a 301 redirect target or set gone410=true for intentional permanent removal.",
        output: { execution: "not_started", executionSettled: true, articleId, canonicalUrl: meta.canonicalUrl }
      }
    );
  }

  meta.status = "archived";
  if (input.redirectTo) meta.archiveRedirectTo = input.redirectTo;
  if (input.gone410) meta.archiveGone410 = true;
  meta.updatedAt = nowIso();
  const metaPath = await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, siteId);

  const presentation = buildArticleManagePresentation({
    action: "archive",
    meta,
    contentHash: meta.contentHash,
    draftPath: articleDraftPath(seoDir, articleId)
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      redirectTo: meta.archiveRedirectTo ?? null,
      gone410: Boolean(meta.archiveGone410),
      metaPath
    } as unknown as JsonObject,
    `Archived article ${articleId}.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

export async function runApproveArticle(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as ApproveArticleInput;
  const articleId = requireArticleId(input.articleId);
  if (typeof input.expectedContentHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(input.expectedContentHash)) {
    throw new SeoToolError("SEO_INVALID_INPUT", "approve_article requires expectedContentHash in 'sha256:<64-hex>' format.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }

  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);
  const meta = await requireArticleMeta(context, seoDir, articleId);

  if (meta.status !== "pending_review") {
    throw new SeoToolError(
      "SEO_INVALID_STATE_TRANSITION",
      `Article ${articleId} is in status '${meta.status}', expected 'pending_review' before approval.`,
      {
        recoverable: true,
        remedy: "Run article_manage(action='submit_review') to pass guardrails and enter pending_review first.",
        output: { execution: "not_started", executionSettled: true, articleId, currentStatus: meta.status }
      }
    );
  }

  const draftPath = articleDraftPath(seoDir, articleId);
  const draftContent = await readTextIfExists(context, draftPath);
  if (draftContent === undefined) {
    throw new SeoToolError("SEO_DRAFT_NOT_FOUND", `Missing draft file at ${draftPath}.`, {
      output: { execution: "not_started", executionSettled: true, articleId }
    });
  }

  const actualHash = sha256Prefixed(draftContent);
  if (actualHash !== input.expectedContentHash || actualHash !== meta.contentHash) {
    throw new SeoToolError(
      "SEO_CONTENT_HASH_DRIFT",
      `Draft content hash mismatch for ${articleId}: expected ${input.expectedContentHash}, stored ${meta.contentHash}, actual on disk ${actualHash}.`,
      {
        recoverable: true,
        remedy: "Re-run article_manage(action='submit_review') on the updated draft before approving.",
        output: {
          execution: "not_started",
          executionSettled: true,
          articleId,
          expectedContentHash: input.expectedContentHash,
          storedContentHash: meta.contentHash,
          actualContentHash: actualHash
        }
      }
    );
  }

  if (!meta.guardrails?.passed || meta.guardrails.checkedContentHash !== actualHash) {
    throw new SeoToolError(
      "SEO_GUARDRAILS_STALE_OR_FAILED",
      `Guardrail verification is missing or stale for contentHash ${actualHash}.`,
      {
        recoverable: true,
        remedy: "Run article_manage(action='submit_review') to verify guardrails against the exact draft bytes.",
        output: { execution: "not_started", executionSettled: true, articleId }
      }
    );
  }

  const windowHours =
    input.approvalWindowHours ?? siteProfile?.guardrails.approvalWindowHours ?? settings.approvalWindowHours;
  const approvedAt = nowIso();
  const approvalExpiresAt = new Date(Date.now() + windowHours * 3600 * 1000).toISOString();
  const mode = input.mode ?? (input.prNumber !== undefined ? "github_pr" : "local_approval");

  let approvalRecord: ReviewApprovalRecord;
  if (mode === "github_pr") {
    approvalRecord = await verifyGithubPrApproval(input, siteProfile, context, actualHash, approvedAt, approvalExpiresAt);
  } else {
    approvalRecord = {
      mode: "local_approval",
      approvedContentHash: actualHash,
      approvedAt,
      approvalExpiresAt,
      approvalReceiptId: createShortId("appr"),
      ...(input.reviewerNote ? { reviewerNote: input.reviewerNote } : {})
    };
  }

  meta.status = "approved";
  meta.reviewApproval = approvalRecord;
  meta.updatedAt = approvedAt;
  const metaPath = await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, meta.siteId);

  const presentation = buildApproveArticlePresentation({
    articleId,
    title: meta.title,
    mode: approvalRecord.mode,
    approvedContentHash: approvalRecord.approvedContentHash,
    approvedAt: approvalRecord.approvedAt,
    approvalExpiresAt: approvalRecord.approvalExpiresAt,
    approvalReceiptId: approvalRecord.approvalReceiptId,
    draftPath,
    ...(approvalRecord.headSha ? { headSha: approvalRecord.headSha } : {}),
    ...(approvalRecord.reviewers ? { reviewers: approvalRecord.reviewers } : {})
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      mode: approvalRecord.mode,
      approvedContentHash: approvalRecord.approvedContentHash,
      approvedAt: approvalRecord.approvedAt,
      approvalExpiresAt: approvalRecord.approvalExpiresAt,
      approvalReceiptId: approvalRecord.approvalReceiptId,
      ...(approvalRecord.headSha ? { headSha: approvalRecord.headSha } : {}),
      ...(approvalRecord.reviewers ? { reviewers: approvalRecord.reviewers } : {}),
      metaPath,
      nextAction: "Article is approved. Schedule with PluginCoTreeSeoSchedulePublish or publish with PluginCoTreeSeoPublishExecute."
    } as unknown as JsonObject,
    `Approved article ${articleId} (${approvalRecord.mode}, hash=${approvalRecord.approvedContentHash}, expires=${approvalRecord.approvalExpiresAt}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function verifyGithubPrApproval(
  input: ApproveArticleInput,
  siteProfile: SiteProfile | undefined,
  context: PluginToolContext,
  approvedContentHash: string,
  approvedAt: string,
  approvalExpiresAt: string
): Promise<ReviewApprovalRecord> {
  const ghAdapter = siteProfile?.publishAdapters.find((a) => a.kind === "github_pr");
  const repo = input.repo ?? ghAdapter?.repo;
  const prNumber = input.prNumber;
  if (!repo || !prNumber) {
    throw new SeoToolError(
      "SEO_GITHUB_PR_CONFIG_MISSING",
      "github_pr approval mode requires repo ('owner/name') and prNumber.",
      { output: { execution: "not_started", executionSettled: true } }
    );
  }

  const baseHeaders = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "cotree-seo-plugin/0.1.0"
  };

  const ghGet = async (endpointPath: string): Promise<unknown> => {
    const url = `https://api.github.com/repos/${repo}${endpointPath}`;
    let res;
    try {
      res = await context.credentials.fetch({
        url,
        method: "GET",
        headers: baseHeaders,
        secret: "SEO_GITHUB_TOKEN",
        authorization: { kind: "bearer" },
        timeoutMs: 20000
      });
    } catch (error) {
      const code = extractErrorCode(error);
      throw new SeoToolError(
        code === "PLUGIN_CREDENTIAL_NOT_FOUND" ? "PLUGIN_CREDENTIAL_NOT_FOUND" : "SEO_GITHUB_API_FAILED",
        `GitHub API request failed (${code}): ${extractErrorMessage(error)}`,
        {
          recoverable: true,
          uncertainty: buildExecutionUncertainty(
            /timeout/i.test(code) ? "timeout" : "transport_interrupted",
            "observation",
            `GitHub PR review verification request to ${endpointPath} failed (${code}).`,
            "Verify SEO_GITHUB_TOKEN in CoTree CredentialVault and network connectivity to api.github.com.",
            code
          )
        }
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new SeoToolError(
        "SEO_GITHUB_API_HTTP_ERROR",
        `GitHub API ${endpointPath} returned HTTP ${res.status}.`,
        {
          recoverable: res.status >= 500 || res.status === 429,
          output: { httpStatus: res.status, endpoint: endpointPath, executionSettled: true }
        }
      );
    }
    return JSON.parse(res.body) as unknown;
  };

  const [prRaw, filesRaw, reviewsRaw] = await Promise.all([
    ghGet(`/pulls/${prNumber}`),
    ghGet(`/pulls/${prNumber}/files?per_page=100`),
    ghGet(`/pulls/${prNumber}/reviews?per_page=100`)
  ]);

  if (!isRecord(prRaw) || !Array.isArray(filesRaw) || !Array.isArray(reviewsRaw)) {
    throw new SeoToolError("SEO_GITHUB_API_INVALID", "Unexpected GitHub PR API response structure.", {
      output: { executionSettled: true }
    });
  }

  const prState = typeof prRaw.state === "string" ? prRaw.state : "unconfirmed";
  const isDraft = prRaw.draft === true;
  const headObj = isRecord(prRaw.head) ? prRaw.head : {};
  const baseObj = isRecord(prRaw.base) ? prRaw.base : {};
  const authorObj = isRecord(prRaw.user) ? prRaw.user : {};
  const headSha = typeof headObj.sha === "string" ? headObj.sha : "";
  const baseBranch = typeof baseObj.ref === "string" ? baseObj.ref : "";
  const prAuthor = typeof authorObj.login === "string" ? authorObj.login.toLowerCase() : "";

  const blockingReasons: string[] = [];
  if (prState !== "open") blockingReasons.push(`PR #${prNumber} is not open (state=${prState}).`);
  if (isDraft) blockingReasons.push(`PR #${prNumber} is still a draft.`);
  if (!headSha) blockingReasons.push(`PR #${prNumber} is missing head.sha.`);

  const expectedBase = input.expectedBaseBranch ?? ghAdapter?.baseBranch;
  if (expectedBase && baseBranch !== expectedBase) {
    blockingReasons.push(`PR base branch '${baseBranch}' does not match expected '${expectedBase}'.`);
  }

  // Inspect changed files: reject unauthorized paths, deletions, renames, or CI/script changes
  const allowedPrefixes = input.allowedPathPrefixes ?? ghAdapter?.allowedPathPrefixes ?? ["content/", "docs/", "public/", ".seo/", "seo/"];
  const changedFiles: string[] = [];
  for (const item of filesRaw) {
    if (!isRecord(item) || typeof item.filename !== "string") continue;
    const filename = item.filename;
    const fileStatus = typeof item.status === "string" ? item.status : "unconfirmed";
    changedFiles.push(filename);
    if (fileStatus !== "added" && fileStatus !== "modified") {
      blockingReasons.push(`PR file '${filename}' has disallowed status '${fileStatus}' (only added/modified content files allowed).`);
    }
    if (filename.startsWith(".github/") || /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|next\.config\.|nuxt\.config\.)/.test(filename)) {
      blockingReasons.push(`PR modifies restricted infrastructure/config file: ${filename}`);
    } else if (allowedPrefixes.length > 0 && !allowedPrefixes.some((prefix) => filename.startsWith(prefix))) {
      blockingReasons.push(`PR file '${filename}' is outside allowedPathPrefixes (${allowedPrefixes.join(", ")}).`);
    }
  }
  if (changedFiles.length === 0) {
    blockingReasons.push(`PR #${prNumber} has no changed files.`);
  }

  // Determine latest effective review per reviewer (excluding PR author & bot accounts)
  const latestByReviewer = new Map<string, { id: number; state: string; commitId: string }>();
  for (const review of reviewsRaw) {
    if (!isRecord(review)) continue;
    const state = typeof review.state === "string" ? review.state.toUpperCase() : "";
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state)) continue;
    const user = isRecord(review.user) ? review.user : {};
    const login = typeof user.login === "string" ? user.login.toLowerCase() : "";
    if (!login || login === prAuthor || login.endsWith("[bot]") || user.type === "Bot") continue;
    const id = typeof review.id === "number" ? review.id : 0;
    const commitId = typeof review.commit_id === "string" ? review.commit_id : "";
    latestByReviewer.set(login, { id, state, commitId });
  }

  const validApprovers: string[] = [];
  const reviewIds: number[] = [];
  for (const [login, review] of latestByReviewer.entries()) {
    if (review.state === "CHANGES_REQUESTED") {
      blockingReasons.push(`Reviewer '${login}' has an active CHANGES_REQUESTED review (#${review.id}).`);
    } else if (review.state === "APPROVED") {
      if (review.commitId !== headSha) {
        blockingReasons.push(`Approval from '${login}' (#${review.id}) is stale (commit ${review.commitId} !== current head ${headSha}).`);
      } else {
        validApprovers.push(login);
        reviewIds.push(review.id);
      }
    }
  }

  const minApprovals = input.minApprovals ?? ghAdapter?.minApprovals ?? 1;
  if (validApprovers.length < minApprovals) {
    blockingReasons.push(`Found ${validApprovers.length} valid human approval(s) on current head ${headSha}; requires at least ${minApprovals}.`);
  }

  if (blockingReasons.length > 0) {
    throw new SeoToolError(
      "SEO_PR_REVIEW_BLOCKED",
      `GitHub PR #${prNumber} in ${repo} did not satisfy review gates: ${blockingReasons.join(" ")}`,
      {
        recoverable: true,
        remedy: "Obtain fresh human reviewer approval on the latest PR head SHA and ensure only authorized content files are changed.",
        output: {
          execution: "not_started",
          executionSettled: true,
          repo,
          prNumber,
          prState,
          headSha,
          baseBranch,
          changedFiles,
          validApprovers,
          blockingReasons
        } as unknown as JsonObject
      }
    );
  }

  return {
    mode: "github_pr",
    approvedContentHash,
    approvedAt,
    approvalExpiresAt,
    approvalReceiptId: createShortId("prappr"),
    ...(input.reviewerNote ? { reviewerNote: input.reviewerNote } : {}),
    repo,
    prNumber,
    headSha,
    baseBranch,
    reviewIds,
    reviewers: validApprovers,
    changedFiles
  };
}

export async function evaluateArticleGuardrails(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  meta: ArticleMeta,
  siteProfile: SiteProfile | undefined,
  settings: SeoSettings
): Promise<GuardrailReport> {
  const draftPath = articleDraftPath(seoDir, meta.articleId);
  const rawDraft = await readTextIfExists(context, draftPath);
  if (rawDraft === undefined) {
    throw new SeoToolError("SEO_DRAFT_NOT_FOUND", `Draft file not found at ${draftPath}.`, {
      output: { execution: "not_started", executionSettled: true, articleId: meta.articleId }
    });
  }

  const normalizedDraft = normalizeLineEndings(rawDraft);
  const checkedContentHash = sha256Prefixed(normalizedDraft);
  const { frontmatter, body } = parseFrontmatterDocument(normalizedDraft);

  const blockers: GuardrailViolation[] = [];
  const warnings: GuardrailViolation[] = [];

  // 1. Secret scan (Blocker)
  const secretHits = scanForSecrets(normalizedDraft);
  if (secretHits.length > 0) {
    blockers.push({
      code: "SEO_GUARDRAIL_SECRET_DETECTED",
      severity: "blocker",
      category: "security",
      message: `Detected sensitive credential pattern(s): ${secretHits.map((s) => `${s.ruleId}@L${s.line}`).join(", ")}.`,
      remediation: "Remove all API keys, bearer tokens, or private keys from the article."
    });
  }

  // 2. Title & description
  const title = typeof frontmatter.title === "string" ? frontmatter.title.trim() : meta.title.trim();
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : meta.description.trim();
  if (!title) {
    blockers.push({
      code: "SEO_GUARDRAIL_TITLE_MISSING",
      severity: "blocker",
      category: "metadata",
      message: "Article title is empty.",
      remediation: "Set a concise, intent-matched title in frontmatter."
    });
  } else if (title.length < 10 || title.length > 70) {
    warnings.push({
      code: "SEO_GUARDRAIL_TITLE_LENGTH",
      severity: "warning",
      category: "metadata",
      message: `Title length is ${title.length} chars (recommended 10-70 chars).`,
      remediation: "Tighten title to ~25-30 CJK chars or ~50-60 Latin chars."
    });
  }
  if (!description || description.length < 50 || description.length > 165) {
    warnings.push({
      code: "SEO_GUARDRAIL_DESCRIPTION_LENGTH",
      severity: "warning",
      category: "metadata",
      message: `Meta description length is ${description.length} chars (recommended 50-165 chars).`,
      remediation: "Write a clear summary description between 50 and 165 characters."
    });
  }

  // 3. Canonical URL check (Blocker for localhost/preview/invalid)
  const canonicalUrl = typeof frontmatter.canonical === "string" ? frontmatter.canonical.trim() : meta.canonicalUrl;
  try {
    const parsedCanonical = new URL(canonicalUrl);
    if (parsedCanonical.protocol !== "https:" && parsedCanonical.protocol !== "http:") {
      throw new Error("Non-HTTP protocol");
    }
    const hostCheck = isNonProductionHost(parsedCanonical.hostname);
    if (hostCheck.isNonProduction) {
      blockers.push({
        code: "SEO_GUARDRAIL_NON_PROD_CANONICAL",
        severity: "blocker",
        category: "indexability",
        message: `Canonical URL points to a ${hostCheck.reason}: ${canonicalUrl}`,
        remediation: "Set canonical URL to the verified production domain."
      });
    }
  } catch {
    blockers.push({
      code: "SEO_GUARDRAIL_NON_PROD_CANONICAL",
      severity: "blocker",
      category: "indexability",
      message: `Canonical URL is missing or invalid: ${canonicalUrl || "(empty)"}`,
      remediation: "Provide a valid absolute HTTPS canonical URL."
    });
  }

  // 4. Headings (single H1)
  const bodyWithoutCode = stripMarkdownCodeBlocks(body);
  const mdH1s = [...bodyWithoutCode.matchAll(/^#\s+(.+)$/gm)].map((m) => m[1]!.trim());
  const htmlH1s = [...bodyWithoutCode.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => m[1]!.trim());
  const h1Count = mdH1s.length + htmlH1s.length;
  if (h1Count !== 1) {
    blockers.push({
      code: "SEO_GUARDRAIL_H1_COUNT",
      severity: "blocker",
      category: "structure",
      message: `Expected exactly 1 H1 heading, found ${h1Count}.`,
      remediation: "Keep a single top-level '# Title' H1 heading and use '##' / '###' for subheadings."
    });
  }

  // 5. Executable MDX / unsafe script / javascript: links (Blocker)
  const nonLdScript = /<script\b(?![^>]*type\s*=\s*["']application\/ld\+json["'])[^>]*>/i.exec(bodyWithoutCode);
  const mdxExec = /^\s*(?:import\s+.+\s+from\s+["']|export\s+(?:default|const|function)\s+)/m.exec(bodyWithoutCode);
  const jsLink = /\]\(\s*javascript:/i.exec(bodyWithoutCode);
  if (nonLdScript || mdxExec || jsLink) {
    blockers.push({
      code: "SEO_GUARDRAIL_UNSAFE_HTML_OR_MDX",
      severity: "blocker",
      category: "security",
      message: "Draft contains executable <script>, MDX import/export code, or javascript: link.",
      evidence: (nonLdScript ?? mdxExec ?? jsLink)?.[0]?.slice(0, 120),
      remediation: "Restrict article content to safe Markdown/HTML without executable scripts or MDX imports."
    });
  }

  // 6. Hidden text / black-hat styling (Blocker)
  const hiddenStyle = /(?:display\s*:\s*none|font-size\s*:\s*0(?:px|em|rem)?\b|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\s*;|\s*["']))/i.exec(
    bodyWithoutCode
  );
  if (hiddenStyle) {
    blockers.push({
      code: "SEO_GUARDRAIL_HIDDEN_TEXT",
      severity: "blocker",
      category: "compliance",
      message: `Detected hidden-text CSS pattern (${hiddenStyle[0]}), violating search spam policies.`,
      remediation: "Remove hidden text or invisible keyword blocks from the article."
    });
  }

  // 7. Images & alt text (Blocker)
  const mdImages = [...bodyWithoutCode.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)];
  const htmlImgs = analyzeHtmlDocument(bodyWithoutCode).images;
  let imagesMissingAlt = 0;
  for (const img of mdImages) {
    if ((img[1] ?? "").trim().length === 0) imagesMissingAlt += 1;
  }
  for (const img of htmlImgs) {
    if (!img.hasAlt) imagesMissingAlt += 1;
  }
  const imageCount = mdImages.length + htmlImgs.length;
  if (imagesMissingAlt > 0) {
    blockers.push({
      code: "SEO_GUARDRAIL_IMAGE_MISSING_ALT",
      severity: "blocker",
      category: "accessibility",
      message: `${imagesMissingAlt} of ${imageCount} image(s) lack alt text.`,
      remediation: "Provide meaningful descriptive alt text for every image in Markdown ![alt](url)."
    });
  }

  // 8. Visible text word count & keyword density
  const plainBody = stripMarkdownToPlainText(body);
  const wordCount = countContentWords(plainBody);
  if (wordCount < 300) {
    warnings.push({
      code: "SEO_GUARDRAIL_THIN_CONTENT",
      severity: "warning",
      category: "quality",
      message: `Article body has ${wordCount} words/characters (recommended >= 300 for substantive topic coverage).`,
      remediation: "Expand with original insights, examples, data, or technical steps."
    });
  }

  const maxDensity = siteProfile?.guardrails.maxKeywordDensityPct ?? settings.maxKeywordDensityPct;
  const blockerDensity = siteProfile?.guardrails.blockerKeywordDensityPct ?? settings.blockerKeywordDensityPct;
  const { densityPct: keywordDensityPct, matches: keywordMatches } = computeKeywordDensity(plainBody, meta.targetKeyword);
  if (keywordMatches >= 3 && keywordDensityPct > blockerDensity) {
    blockers.push({
      code: "SEO_GUARDRAIL_KEYWORD_STUFFING",
      severity: "blocker",
      category: "compliance",
      message: `Target keyword "${meta.targetKeyword}" appears ${keywordMatches} times (density ${keywordDensityPct}%, exceeds blocker threshold ${blockerDensity}%).`,
      remediation: "Reduce unnatural keyword repetition and use natural phrasing and related terms."
    });
  } else if (keywordMatches >= 3 && keywordDensityPct > maxDensity) {
    warnings.push({
      code: "SEO_GUARDRAIL_KEYWORD_DENSITY_HIGH",
      severity: "warning",
      category: "compliance",
      message: `Target keyword "${meta.targetKeyword}" appears ${keywordMatches} times (density ${keywordDensityPct}%, exceeds advisory threshold ${maxDensity}%).`,
      remediation: "Review phrasing to ensure natural readability."
    });
  }

  // 9. Internal links count
  const primaryOrigin = safeOrigin(canonicalUrl) ?? siteProfile?.primaryDomain;
  const mdLinks = [...bodyWithoutCode.matchAll(/(?<!!)\[([^\]]+)\]\(([^)]+)\)/g)];
  let internalLinkCount = 0;
  for (const match of mdLinks) {
    const href = (match[2] ?? "").trim();
    if (href.startsWith("/") && !href.startsWith("//")) {
      internalLinkCount += 1;
    } else if (primaryOrigin && href.startsWith(primaryOrigin)) {
      internalLinkCount += 1;
    }
  }
  if (internalLinkCount < 2) {
    warnings.push({
      code: "SEO_GUARDRAIL_INTERNAL_LINKS_LOW",
      severity: "warning",
      category: "links",
      message: `Found ${internalLinkCount} internal link(s) (recommended >= 2 contextual internal links).`,
      remediation: "Link naturally to relevant pillar/category or related articles on your site."
    });
  }

  // 10. Source provenance warning
  const sources = Array.isArray(frontmatter.sources)
    ? frontmatter.sources.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : meta.sources;
  if (sources.length === 0) {
    warnings.push({
      code: "SEO_GUARDRAIL_NO_SOURCES",
      severity: "warning",
      category: "quality",
      message: "Article declares no factual sources/references in frontmatter.sources.",
      remediation: "Add primary documentation, benchmark data, or first-hand source citations to support E-E-A-T."
    });
  }

  // 11. Schema vs visible body consistency (Blocker)
  checkSchemaConsistency(frontmatter, body, title, plainBody, blockers);

  // 12. Cannibalization & shingle similarity against existing articles (Blocker)
  const existingMetas = await listArticleMetas(context, seoDir);
  const currentShingles = buildShingles(plainBody);
  const simThreshold = siteProfile?.guardrails.similarityBlockerThreshold ?? settings.similarityBlockerThreshold;
  let maxSimilarityScore = 0;
  let mostSimilarArticleId: string | undefined;

  for (const other of existingMetas) {
    if (other.articleId === meta.articleId || other.status === "archived") continue;
    if (other.targetKeyword.trim().toLowerCase() === meta.targetKeyword.trim().toLowerCase()) {
      blockers.push({
        code: "SEO_GUARDRAIL_CANNIBALIZATION",
        severity: "blocker",
        category: "cannibalization",
        message: `Target keyword "${meta.targetKeyword}" is already owned by active article '${other.articleId}' (${other.canonicalUrl}).`,
        remediation: "Choose a distinct primary search intent/keyword, or refresh/merge into the existing article."
      });
    }
    if (other.slug === meta.slug || other.canonicalUrl === canonicalUrl) {
      blockers.push({
        code: "SEO_GUARDRAIL_DUPLICATE_URL",
        severity: "blocker",
        category: "cannibalization",
        message: `Slug/canonical URL collides with active article '${other.articleId}' (${other.canonicalUrl}).`,
        remediation: "Assign a unique slug and canonical URL."
      });
    }
    const otherDraft = await readTextIfExists(context, articleDraftPath(seoDir, other.articleId));
    if (otherDraft) {
      const otherPlain = stripMarkdownToPlainText(parseFrontmatterDocument(otherDraft).body);
      const sim = jaccardSimilarity(currentShingles, buildShingles(otherPlain));
      if (sim > maxSimilarityScore) {
        maxSimilarityScore = Number(sim.toFixed(3));
        mostSimilarArticleId = other.articleId;
      }
    }
  }

  if (maxSimilarityScore >= simThreshold) {
    blockers.push({
      code: "SEO_GUARDRAIL_NEAR_DUPLICATE",
      severity: "blocker",
      category: "compliance",
      message: `Draft n-gram similarity with '${mostSimilarArticleId}' is ${(maxSimilarityScore * 100).toFixed(1)}% (exceeds blocker threshold ${(simThreshold * 100).toFixed(0)}%).`,
      remediation: "Rewrite with original structure and unique information gain to avoid scaled content abuse."
    });
  }

  // 13. Daily publish quota advisory
  const receipts = await readPublishReceipts(context, seoDir);
  const today = dayKey();
  const publishedTodayKeys = new Set(
    receipts
      .filter(
        (r) =>
          (r.status === "published" || r.status === "published_pending_verify") &&
          r.recordedAt.startsWith(today)
      )
      .map((r) => r.idempotencyKey)
  );
  const maxPostsPerDay = siteProfile?.guardrails.maxPostsPerDay ?? settings.maxPostsPerDay;
  if (publishedTodayKeys.size >= maxPostsPerDay) {
    warnings.push({
      code: "SEO_GUARDRAIL_DAILY_QUOTA_REACHED",
      severity: "warning",
      category: "compliance",
      message: `Daily publish quota reached (${publishedTodayKeys.size}/${maxPostsPerDay} published today).`,
      remediation: "Schedule this article for a future date rather than publishing immediately."
    });
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    articleId: meta.articleId,
    checkedAt: nowIso(),
    checkedContentHash,
    passed: blockers.length === 0,
    blockerCount: blockers.length,
    warningCount: warnings.length,
    metrics: {
      wordCount,
      titleLength: title.length,
      descriptionLength: description.length,
      h1Count,
      internalLinkCount,
      imageCount,
      imagesMissingAlt,
      keywordDensityPct,
      maxSimilarityScore,
      ...(mostSimilarArticleId ? { mostSimilarArticleId } : {}),
      dailyPublishedToday: publishedTodayKeys.size
    },
    blockers,
    warnings
  };
}

function checkSchemaConsistency(
  frontmatter: JsonObject,
  body: string,
  title: string,
  plainBody: string,
  blockers: GuardrailViolation[]
): void {
  const schemas: Record<string, unknown>[] = [];
  if (frontmatter.jsonLd !== undefined) {
    if (isRecord(frontmatter.jsonLd)) {
      schemas.push(frontmatter.jsonLd);
    } else if (typeof frontmatter.jsonLd === "string") {
      try {
        const parsed = JSON.parse(frontmatter.jsonLd) as unknown;
        if (isRecord(parsed)) schemas.push(parsed);
      } catch (error) {
        blockers.push({
          code: "SEO_GUARDRAIL_SCHEMA_INVALID",
          severity: "blocker",
          category: "structured_data",
          message: `frontmatter.jsonLd is invalid JSON: ${extractErrorMessage(error)}`,
          remediation: "Fix frontmatter.jsonLd JSON syntax."
        });
      }
    }
  }
  for (const block of analyzeHtmlDocument(body).jsonLdBlocks) {
    if (!block.valid) {
      blockers.push({
        code: "SEO_GUARDRAIL_SCHEMA_INVALID",
        severity: "blocker",
        category: "structured_data",
        message: `Embedded JSON-LD block #${block.index} failed JSON.parse: ${block.error ?? "syntax error"}`,
        remediation: "Fix JSON syntax inside <script type='application/ld+json'>."
      });
    } else if (isRecord(block.parsed)) {
      schemas.push(block.parsed);
    }
  }

  const normalizedVisible = `${title}\n${plainBody}`.toLowerCase();
  for (const schema of schemas) {
    if (typeof schema.headline === "string" && schema.headline.trim()) {
      const headline = schema.headline.trim().toLowerCase();
      if (!normalizedVisible.includes(headline) && title.toLowerCase() !== headline) {
        blockers.push({
          code: "SEO_GUARDRAIL_SCHEMA_MISMATCH",
          severity: "blocker",
          category: "structured_data",
          message: `JSON-LD headline "${schema.headline}" does not match visible title/body.`,
          remediation: "Ensure JSON-LD headline matches the visible article title/H1."
        });
      }
    }
    if (schema["@type"] === "FAQPage" && Array.isArray(schema.mainEntity)) {
      for (const qa of schema.mainEntity) {
        if (!isRecord(qa) || typeof qa.name !== "string") continue;
        if (!normalizedVisible.includes(qa.name.trim().toLowerCase())) {
          blockers.push({
            code: "SEO_GUARDRAIL_SCHEMA_MISMATCH",
            severity: "blocker",
            category: "structured_data",
            message: `FAQPage JSON-LD question "${qa.name}" is not present in visible article text.`,
            remediation: "Only declare FAQ structured data for questions visibly answered on the page."
          });
        }
      }
    }
    if (schema.aggregateRating !== undefined || schema["@type"] === "AggregateRating") {
      const hasVisibleRating = /\b\d(?:\.\d)?\s*\/\s*5\b|\b\d(?:\.\d)?\s*stars?\b|评分/i.test(plainBody);
      if (!hasVisibleRating) {
        blockers.push({
          code: "SEO_GUARDRAIL_SCHEMA_MISMATCH",
          severity: "blocker",
          category: "structured_data",
          message: "JSON-LD declares AggregateRating without verifiable visible rating content in the article.",
          remediation: "Remove fabricated AggregateRating structured data."
        });
      }
    }
  }
}

function stripMarkdownCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]+`/g, " ");
}

function stripMarkdownToPlainText(markdown: string): string {
  return stripMarkdownCodeBlocks(markdown)
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, " $1 ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, " $1 ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[#>*_~|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function computeKeywordDensity(plainText: string, keyword: string): { densityPct: number; matches: number } {
  const target = keyword.trim().toLowerCase();
  if (!target) return { densityPct: 0, matches: 0 };
  const totalUnits = countContentWords(plainText);
  if (totalUnits === 0) return { densityPct: 0, matches: 0 };
  const kwUnits = Math.max(1, countContentWords(target));
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const isLatinOnly = /^[a-z0-9\s._-]+$/i.test(target);
  const regex = isLatinOnly ? new RegExp(`\\b${escaped}\\b`, "gi") : new RegExp(escaped, "gi");
  const matches = plainText.match(regex)?.length ?? 0;
  return {
    densityPct: Number((((matches * kwUnits) / totalUnits) * 100).toFixed(2)),
    matches
  };
}

function buildShingles(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();
  const shingles = new Set<string>();
  if (!normalized) return shingles;
  const hasCjk = /[\u3400-\u9FFF]/.test(normalized);
  if (hasCjk) {
    const compact = normalized.replace(/\s+/g, "");
    for (let i = 0; i <= compact.length - 4; i += 1) {
      shingles.add(compact.slice(i, i + 4));
    }
  } else {
    const words = normalized.split(" ").filter(Boolean);
    if (words.length < 4) {
      shingles.add(words.join(" "));
      return shingles;
    }
    for (let i = 0; i <= words.length - 4; i += 1) {
      shingles.add(words.slice(i, i + 4).join(" "));
    }
  }
  return shingles;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function safeOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function requireArticleId(value: string | undefined): string {
  if (!value || !value.trim()) {
    throw new SeoToolError("SEO_INVALID_INPUT", "articleId is required.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  return assertSafeId(value, "articleId");
}

async function requireArticleMeta(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  articleId: string
): Promise<ArticleMeta> {
  const meta = await loadArticleMeta(context, seoDir, articleId);
  if (!meta) {
    throw new SeoToolError("SEO_ARTICLE_NOT_FOUND", `Article '${articleId}' not found under ${seoDir}/articles/.`, {
      output: { execution: "not_started", executionSettled: true, articleId }
    });
  }
  return meta;
}
