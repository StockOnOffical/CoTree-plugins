import type { PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import type { ExecutionUncertainty, JsonObject } from "./types.js";
import { buildPublishExecutePresentation } from "./presentation.js";
import {
  SCHEMA_VERSION,
  SeoToolError,
  assertSafeId,
  assertSafeRelativePath,
  buildExecutionUncertainty,
  canonicalHash,
  createShortId,
  dayKey,
  extractErrorCode,
  extractErrorMessage,
  isRecord,
  nowIso,
  okResult,
  parseFrontmatterDocument,
  parseRetryAfterHeader,
  serializeFrontmatterDocument,
  sha256Prefixed
} from "./shared.js";
import {
  appendPublishReceipt,
  articleDraftPath,
  listArticleMetas,
  loadArticleMeta,
  loadSiteProfile,
  publishLedgerPath,
  readPublishReceipts,
  readTextIfExists,
  rebuildCalendarIndex,
  resolveEffectiveSettings,
  saveArticleMeta,
  seoPath,
  writeJsonGuarded,
  writeTextGuarded
} from "./storage.js";
import type {
  ArticleMeta,
  ArticlePublishUncertainty,
  PublishAdapterConfig,
  PublishPayload,
  PublishReceipt,
  SeoDirectoryName,
  SeoSettings,
  SiteProfile
} from "./types.js";

export type PublishExecuteInput = {
  action: "execute" | "prepare_handoff" | "record_handoff_receipt" | "reconcile_unconfirmed" | "batch_due";
  articleId?: string;
  expectedContentHash?: string;
  adapterId?: string;
  dryRun?: boolean;
  nowIso?: string;
  handoffOutcome?: {
    status: "published_pending_verify" | "publish_failed" | "publish_unconfirmed";
    publishedUrl?: string;
    commitSha?: string;
    mergeSha?: string;
    externalId?: string;
    deploymentId?: string;
    errorCode?: string;
    errorMessage?: string;
    uncertaintyReason?: "timeout" | "transport_interrupted" | "cancellation_unconfirmed" | "handler_failed" | "effect_unverified" | "receipt_missing";
    remoteProbeHint?: string;
  };
  remoteProbeResult?: {
    outcome: "confirmed_published" | "confirmed_not_published";
    evidence: string;
    publishedUrl?: string;
    mergeSha?: string;
    commitSha?: string;
    externalId?: string;
  };
  liveGithubProbe?: boolean;
};

export async function runPublishExecute(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as PublishExecuteInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);

  switch (input.action) {
    case "execute":
    case "prepare_handoff":
      return handleSinglePublish(input, context, seoDir, siteProfile, settings);
    case "record_handoff_receipt":
      return handleRecordHandoffReceipt(input, context, seoDir, siteProfile);
    case "reconcile_unconfirmed":
      return handleReconcileUnconfirmed(input, context, seoDir, siteProfile);
    case "batch_due":
      return handleBatchDue(input, context, seoDir, siteProfile, settings);
    default:
      throw new SeoToolError("SEO_INVALID_ACTION", `Unsupported publish_execute action: ${String(input.action)}`, {
        output: { execution: "not_started", executionSettled: true }
      });
  }
}

async function handleSinglePublish(
  input: PublishExecuteInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined,
  settings: SeoSettings
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  const meta = await requireMeta(context, seoDir, articleId);
  const adapter = resolveAdapter(siteProfile, input.adapterId ?? meta.schedule?.adapterId ?? meta.publish.adapterId);
  const dryRun = input.dryRun ?? settings.dryRunDefault;

  // 1. Pre-dispatch state check (refuse unconfirmed blind retry first!)
  if (meta.status === "publish_unconfirmed") {
    throw new SeoToolError(
      "SEO_PUBLISH_RECONCILE_REQUIRED",
      `Article ${articleId} has an unresolved publish_unconfirmed attempt (releaseId=${meta.publish.releaseId ?? "none"}). Blind retry is prohibited.`,
      {
        recoverable: true,
        remedy:
          "Inspect the remote target with read-only tools (PR/commit/CMS lookup), then call publish_execute(action='reconcile_unconfirmed').",
        uncertainty: meta.publish.uncertainty ?? undefined,
        output: {
          execution: "dispatched",
          executionSettled: false,
          articleId,
          status: "publish_unconfirmed",
          releaseId: meta.publish.releaseId ?? null,
          idempotencyKey: meta.publish.idempotencyKey ?? null,
          receiptId: meta.publish.receiptId ?? null,
          uncertainty: meta.publish.uncertainty ?? null
        } as unknown as JsonObject
      }
    );
  }

  // 2. Check existing approved hash / idempotency ledger
  if (
    meta.status !== "approved" &&
    meta.status !== "scheduled" &&
    meta.status !== "published_pending_verify" &&
    meta.status !== "published" &&
    meta.status !== "indexing_submitted"
  ) {
    throw new SeoToolError(
      "SEO_NOT_APPROVED",
      `Article ${articleId} is in status '${meta.status}' and has not been approved for publishing.`,
      {
        recoverable: true,
        remedy: "Pass guardrails via submit_review and obtain human approval via approve_article first.",
        output: { execution: "not_started", executionSettled: true, articleId, status: meta.status }
      }
    );
  }

  if (!meta.reviewApproval) {
    throw new SeoToolError("SEO_NOT_APPROVED", `Article ${articleId} has no recorded reviewApproval.`, {
      recoverable: true,
      remedy: "Approve the article with PluginCoTreeSeoApproveArticle before publishing.",
      output: { execution: "not_started", executionSettled: true, articleId, status: meta.status }
    });
  }

  const draftText = await readTextIfExists(context, articleDraftPath(seoDir, articleId));
  if (draftText === undefined) {
    throw new SeoToolError("SEO_DRAFT_NOT_FOUND", `Draft file missing for ${articleId}.`, {
      output: { execution: "not_started", executionSettled: true, articleId }
    });
  }

  const actualHash = sha256Prefixed(draftText);
  const approvedHash = meta.reviewApproval.approvedContentHash;
  if (
    actualHash !== approvedHash ||
    (input.expectedContentHash && input.expectedContentHash !== approvedHash)
  ) {
    if (actualHash !== approvedHash) {
      meta.status = "pending_review";
      meta.reviewApproval = null;
      meta.schedule = null;
      meta.contentHash = actualHash;
      meta.updatedAt = nowIso();
      await saveArticleMeta(context, seoDir, meta);
      await rebuildCalendarIndex(context, seoDir, meta.siteId);
    }
    throw new SeoToolError(
      "SEO_CONTENT_HASH_DRIFT",
      `Draft content hash drift detected for ${articleId} (approved=${approvedHash}, expected=${input.expectedContentHash ?? approvedHash}, actual=${actualHash}). Publish refused.`,
      {
        recoverable: true,
        remedy: "Re-run article_manage(action='submit_review') and obtain fresh human approval.",
        output: {
          execution: "not_started",
          executionSettled: true,
          articleId,
          approvedContentHash: approvedHash,
          actualContentHash: actualHash,
          revertedToPendingReview: actualHash !== approvedHash
        }
      }
    );
  }

  const idempotencyKey = computePublishIdempotencyKey({
    siteId: meta.siteId,
    articleId: meta.articleId,
    publishEpoch: meta.publish.publishEpoch,
    approvedContentHash: approvedHash,
    adapterId: adapter.id
  });
  const releaseId = computeReleaseId({
    siteId: meta.siteId,
    articleId: meta.articleId,
    publishEpoch: meta.publish.publishEpoch,
    approvedContentHash: approvedHash,
    adapterId: adapter.id,
    headSha: meta.reviewApproval.headSha
  });

  // 3. Check immutable publish ledger BEFORE any dispatch or quota check!
  const receipts = await readPublishReceipts(context, seoDir);
  const matchingReceipts = receipts.filter((r) => r.idempotencyKey === idempotencyKey);
  const latestForKey = matchingReceipts[matchingReceipts.length - 1];
  if (latestForKey) {
    if (latestForKey.status === "published" || latestForKey.status === "published_pending_verify") {
      const nextAction =
        latestForKey.status === "published_pending_verify"
          ? "Run PluginCoTreeSeoVerifyRelease to confirm live HTML, canonical, and sitemap."
          : "Release is already verified as published; no duplicate write performed.";
      const presentation = buildPublishExecutePresentation({
        mode: "single",
        articleId,
        status: latestForKey.status,
        releaseId: latestForKey.releaseId,
        adapterId: latestForKey.adapterId,
        adapterKind: latestForKey.adapterKind,
        idempotencyKey,
        publishedUrl: latestForKey.publishedUrl ?? meta.canonicalUrl,
        receiptId: latestForKey.receiptId,
        executionSettled: true,
        idempotentReplay: true,
        ...(latestForKey.mergeSha ? { mergeSha: latestForKey.mergeSha } : {}),
        ledgerPath: publishLedgerPath(seoDir),
        nextAction
      });
      return okResult(
        {
          articleId,
          idempotencyKey,
          releaseId: latestForKey.releaseId,
          receiptId: latestForKey.receiptId,
          status: latestForKey.status,
          idempotentReplay: true,
          publishedUrl: latestForKey.publishedUrl ?? meta.canonicalUrl,
          ...(latestForKey.mergeSha ? { mergeSha: latestForKey.mergeSha } : {}),
          ...(latestForKey.commitSha ? { commitSha: latestForKey.commitSha } : {}),
          nextAction
        } as unknown as JsonObject,
        `Idempotent replay: ${articleId} already has receipt ${latestForKey.receiptId} (${latestForKey.status}).`,
        { ...(presentation ? { presentation } : {}) }
      );
    }
    if (latestForKey.status === "publish_unconfirmed") {
      throw new SeoToolError(
        "SEO_PUBLISH_RECONCILE_REQUIRED",
        `Publish ledger records unresolved publish_unconfirmed receipt ${latestForKey.receiptId} for idempotencyKey ${idempotencyKey}. Blind retry is prohibited.`,
        {
          recoverable: true,
          remedy: "Probe remote state read-only and call publish_execute(action='reconcile_unconfirmed').",
          uncertainty: latestForKey.uncertainty,
          output: {
            execution: "dispatched",
            executionSettled: false,
            articleId,
            idempotencyKey,
            releaseId: latestForKey.releaseId,
            receiptId: latestForKey.receiptId,
            uncertainty: latestForKey.uncertainty ?? null
          } as unknown as JsonObject
        }
      );
    }
  }

  // 4. Approval window check
  const nowMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
  const approvalExpiresAt = meta.reviewApproval.approvalExpiresAt;
  const expiresMs = Date.parse(approvalExpiresAt);
  if (!Number.isNaN(expiresMs) && nowMs > expiresMs) {
    meta.status = "pending_review";
    meta.reviewApproval = null;
    meta.schedule = null;
    meta.updatedAt = nowIso();
    await saveArticleMeta(context, seoDir, meta);
    await rebuildCalendarIndex(context, seoDir, meta.siteId);
    throw new SeoToolError(
      "SEO_APPROVAL_WINDOW_EXCEEDED",
      `Approval window for ${articleId} expired at ${approvalExpiresAt}. Reverted to pending_review.`,
      {
        recoverable: true,
        remedy: "Obtain fresh human approval before publishing.",
        output: {
          execution: "not_started",
          executionSettled: true,
          articleId,
          approvalExpiresAt,
          revertedStatus: "pending_review"
        }
      }
    );
  }

  // 5. Daily publish quota check
  const maxPostsPerDay = siteProfile?.guardrails.maxPostsPerDay ?? settings.maxPostsPerDay;
  const today = dayKey(input.nowIso ?? nowIso());
  const publishedToday = new Set(
    receipts
      .filter(
        (r) =>
          (r.status === "published" || r.status === "published_pending_verify") &&
          r.recordedAt.startsWith(today)
      )
      .map((r) => r.idempotencyKey)
  );
  if (!dryRun && publishedToday.size >= maxPostsPerDay) {
    throw new SeoToolError(
      "SEO_DAILY_QUOTA_EXCEEDED",
      `Daily publish quota reached (${publishedToday.size}/${maxPostsPerDay} articles published on ${today}).`,
      {
        recoverable: true,
        remedy: "Schedule this article for the next day via schedule_publish or adjust site.json guardrails.maxPostsPerDay.",
        output: {
          execution: "not_started",
          executionSettled: true,
          publishedToday: publishedToday.size,
          maxPostsPerDay
        }
      }
    );
  }

  // 6. Render unified PublishPayload
  const payload = buildPublishPayload(meta, draftText, adapter, idempotencyKey, releaseId, approvedHash);

  if (dryRun) {
    const presentation = buildPublishExecutePresentation({
      mode: "single",
      articleId,
      status: "dry_run_ok",
      releaseId,
      adapterId: adapter.id,
      adapterKind: adapter.kind,
      idempotencyKey,
      publishedUrl: meta.canonicalUrl,
      executionSettled: true,
      ledgerPath: publishLedgerPath(seoDir)
    });
    return okResult(
      {
        articleId,
        idempotencyKey,
        releaseId,
        status: "dry_run_ok",
        adapterId: adapter.id,
        adapterKind: adapter.kind,
        targetPath: payload.targetPath ?? null,
        canonicalUrl: meta.canonicalUrl,
        expectedContentHash: approvedHash,
        payloadPreview: {
          mappedFrontmatter: payload.mappedFrontmatter,
          jsonLd: payload.jsonLd,
          renderedBytes: Buffer.byteLength(payload.renderedDocument, "utf8")
        },
        executionSettled: true
      } as unknown as JsonObject,
      `Dry-run passed for ${articleId} via ${adapter.id} (${adapter.kind}).`,
      { ...(presentation ? { presentation } : {}) }
    );
  }

  // 7. Dispatch based on adapter kind
  if (input.action === "execute" && adapter.kind === "github_pr") {
    return executeGithubPrMerge(meta, adapter, payload, context, seoDir);
  }

  // Plane C handoff (git_static / mcp_bridge / workspace_cli_adapter / prepare_handoff)
  return stagePlaneCHandoff(meta, adapter, payload, context, seoDir);
}

async function executeGithubPrMerge(
  meta: ArticleMeta,
  adapter: PublishAdapterConfig,
  payload: PublishPayload,
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<PluginToolResult> {
  const approval = meta.reviewApproval;
  if (!approval || approval.mode !== "github_pr" || !approval.repo || !approval.prNumber || !approval.headSha) {
    throw new SeoToolError(
      "SEO_GITHUB_PR_APPROVAL_REQUIRED",
      `Adapter '${adapter.id}' (github_pr) requires a verified github_pr approval with repo, prNumber, and headSha.`,
      {
        recoverable: true,
        remedy: "Run PluginCoTreeSeoApproveArticle with mode='github_pr', repo, and prNumber before merging.",
        output: { execution: "not_started", executionSettled: true, articleId: meta.articleId }
      }
    );
  }

  const { repo, prNumber, headSha } = approval;
  const intentReceiptId = createShortId("rcpt");
  const intentReceipt: PublishReceipt = {
    schemaVersion: SCHEMA_VERSION,
    receiptId: intentReceiptId,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    siteId: meta.siteId,
    articleId: meta.articleId,
    publishEpoch: meta.publish.publishEpoch,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    approvedContentHash: payload.expectedContentHash,
    status: "dispatch_intent",
    recordedAt: nowIso(),
    executionSettled: false
  };
  await appendPublishReceipt(context, seoDir, intentReceipt);

  meta.status = "publishing";
  meta.publish = {
    ...meta.publish,
    adapterId: adapter.id,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    receiptId: intentReceiptId,
    uncertainty: null
  };
  meta.updatedAt = nowIso();
  await saveArticleMeta(context, seoDir, meta);

  const mergeUrl = `https://api.github.com/repos/${repo}/pulls/${prNumber}/merge`;
  const remoteProbeHint = `GET https://api.github.com/repos/${repo}/pulls/${prNumber} (check merged === true and merge_commit_sha)`;

  let response;
  try {
    response = await context.credentials.fetch({
      url: mergeUrl,
      method: "PUT",
      headers: {
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cotree-seo-plugin/0.1.0"
      },
      body: JSON.stringify({
        sha: headSha,
        merge_method: adapter.mergeMethod ?? "squash",
        commit_title: `seo: publish ${meta.slug} (${payload.releaseId})`
      }),
      secret: "SEO_GITHUB_TOKEN",
      authorization: { kind: "bearer" },
      timeoutMs: 25000
    });
  } catch (error) {
    const code = extractErrorCode(error);
    const msg = extractErrorMessage(error);
    // Pre-dispatch credential missing is settled as not_started!
    if (code === "PLUGIN_CREDENTIAL_NOT_FOUND" || code === "PLUGIN_CREDENTIAL_UNAVAILABLE") {
      meta.status = "approved";
      meta.updatedAt = nowIso();
      await saveArticleMeta(context, seoDir, meta);
      throw new SeoToolError(code, `GitHub merge did not start: ${msg}`, {
        recoverable: true,
        remedy: "Configure SEO_GITHUB_TOKEN in CoTree CredentialVault, then retry publish_execute.",
        output: { execution: "not_started", executionSettled: true, articleId: meta.articleId }
      });
    }
    const reason: ExecutionUncertainty["reason"] = context.signal.aborted
      ? "cancellation_unconfirmed"
      : /timeout/i.test(code) || /timeout/i.test(msg)
        ? "timeout"
        : "transport_interrupted";
    return recordUnconfirmedPublish(meta, adapter, payload, context, seoDir, {
      reason,
      code,
      evidence: `GitHub PUT /pulls/${prNumber}/merge failed after dispatch (${code}): ${msg}`,
      remoteProbeHint
    });
  }

  // Class 3: 5xx server error after dispatch -> unconfirmed
  if (response.status >= 500) {
    return recordUnconfirmedPublish(meta, adapter, payload, context, seoDir, {
      reason: "transport_interrupted",
      code: `HTTP_${response.status}`,
      evidence: `GitHub merge endpoint returned HTTP ${response.status}; merge state on remote branch is unconfirmed.`,
      remoteProbeHint,
      httpStatus: response.status
    });
  }

  // Class 2: 4xx explicit business rejection
  if (response.status < 200 || response.status >= 300) {
    const retryAfterSec = response.status === 429 ? parseRetryAfterHeader(response.headers) : undefined;
    let ghMessage = response.body.slice(0, 400);
    try {
      const parsed = JSON.parse(response.body) as unknown;
      if (isRecord(parsed) && typeof parsed.message === "string") ghMessage = parsed.message;
    } catch {
      // keep preview
    }
    const failedReceiptId = createShortId("rcpt");
    await appendPublishReceipt(context, seoDir, {
      schemaVersion: SCHEMA_VERSION,
      receiptId: failedReceiptId,
      releaseId: payload.releaseId,
      idempotencyKey: payload.idempotencyKey,
      siteId: meta.siteId,
      articleId: meta.articleId,
      publishEpoch: meta.publish.publishEpoch,
      adapterId: adapter.id,
      adapterKind: adapter.kind,
      approvedContentHash: payload.expectedContentHash,
      status: "publish_failed",
      recordedAt: nowIso(),
      executionSettled: true,
      httpStatus: response.status,
      ...(retryAfterSec ? { retryAfterSec } : {}),
      sourceErrorCode: `HTTP_${response.status}`,
      errorMessage: ghMessage
    });

    // 409 on conditional SHA merge means PR head moved since approval -> revert to pending_review
    meta.status = response.status === 409 ? "pending_review" : "approved";
    if (response.status === 409) meta.reviewApproval = null;
    meta.updatedAt = nowIso();
    await saveArticleMeta(context, seoDir, meta);
    await rebuildCalendarIndex(context, seoDir, meta.siteId);

    throw new SeoToolError(
      response.status === 429 ? "SEO_GITHUB_RATE_LIMITED" : "SEO_GITHUB_MERGE_REJECTED",
      `GitHub rejected PR #${prNumber} merge with HTTP ${response.status}: ${ghMessage}`,
      {
        recoverable: response.status === 429,
        remedy:
          response.status === 409
            ? "PR head SHA changed after approval. Re-review the PR and call approve_article(mode='github_pr') again."
            : response.status === 429
              ? `Respect Retry-After (${retryAfterSec ?? 60}s) before retrying.`
              : "Check branch protection rules, required checks, and token permissions.",
        output: {
          executionSettled: true,
          articleId: meta.articleId,
          receiptId: failedReceiptId,
          httpStatus: response.status,
          ...(retryAfterSec ? { retryAfterSec } : {}),
          githubMessage: ghMessage
        }
      }
    );
  }

  // Success (HTTP 200) -> published_pending_verify (NEVER 'published' until verify_release confirms!)
  let mergeSha: string | undefined;
  try {
    const parsed = JSON.parse(response.body) as unknown;
    if (isRecord(parsed) && typeof parsed.sha === "string") mergeSha = parsed.sha;
  } catch {
    // handle below
  }

  const receiptId = createShortId("rcpt");
  const now = nowIso();
  await appendPublishReceipt(context, seoDir, {
    schemaVersion: SCHEMA_VERSION,
    receiptId,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    siteId: meta.siteId,
    articleId: meta.articleId,
    publishEpoch: meta.publish.publishEpoch,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    approvedContentHash: payload.expectedContentHash,
    status: "published_pending_verify",
    recordedAt: now,
    executionSettled: true,
    httpStatus: response.status,
    publishedUrl: meta.canonicalUrl,
    ...(mergeSha ? { mergeSha } : {})
  });

  meta.status = "published_pending_verify";
  meta.publish = {
    ...meta.publish,
    adapterId: adapter.id,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    receiptId,
    ...(mergeSha ? { mergeSha } : {}),
    publishedUrl: meta.canonicalUrl,
    publishedAt: now,
    uncertainty: null
  };
  meta.updatedAt = now;
  await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, meta.siteId);

  const nextAction =
    "PR merged successfully. This does NOT prove deployment or public visibility yet — run PluginCoTreeSeoVerifyRelease with releaseId to verify deployment, public HTML, canonical, and sitemap.";
  const presentation = buildPublishExecutePresentation({
    mode: "single",
    articleId: meta.articleId,
    status: "published_pending_verify",
    releaseId: payload.releaseId,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    idempotencyKey: payload.idempotencyKey,
    publishedUrl: meta.canonicalUrl,
    receiptId,
    executionSettled: true,
    ...(mergeSha ? { mergeSha } : {}),
    ledgerPath: publishLedgerPath(seoDir),
    nextAction
  });

  return okResult(
    {
      articleId: meta.articleId,
      releaseId: payload.releaseId,
      idempotencyKey: payload.idempotencyKey,
      receiptId,
      status: "published_pending_verify",
      mergeSha: mergeSha ?? null,
      publishedUrl: meta.canonicalUrl,
      executionSettled: true,
      nextAction
    } as unknown as JsonObject,
    `Merged PR #${prNumber} (${mergeSha ?? "sha_not_returned"}) for ${meta.articleId}; status is published_pending_verify.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function stagePlaneCHandoff(
  meta: ArticleMeta,
  adapter: PublishAdapterConfig,
  payload: PublishPayload,
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<PluginToolResult> {
  const queueDir = seoPath(seoDir, "publish-queue", meta.articleId);
  const contentFilePath = `${queueDir}/rendered-content.md`;
  const payloadFilePath = `${queueDir}/payload.json`;
  const handoffPlanPath = `${queueDir}/handoff-plan.json`;

  const steps: string[] = [];
  if (adapter.kind === "git_static") {
    steps.push(`Copy ${contentFilePath} to workspace target '${payload.targetPath ?? `content/blog/${meta.slug}.md`}' using host Write/Edit.`);
    if (adapter.buildVerifyCommand) {
      steps.push(`Run site build verification '${adapter.buildVerifyCommand}' via host shell/CodeVerify.`);
    }
    steps.push("Commit changes via git if authorized (do NOT auto-push unless the user explicitly asked to push).");
  } else if (adapter.kind === "mcp_bridge") {
    steps.push(
      `Call MCP server '${adapter.serverId ?? "configured-cms"}' tool '${adapter.createTool ?? "create_post"}' using ${payloadFilePath} (include idempotencyKey '${payload.idempotencyKey}' as external_id).`
    );
  } else {
    steps.push(
      `Execute user-reviewed adapter script '${adapter.scriptPath ?? ".seo/adapters/publish.mjs"}' with payload '${payloadFilePath}' (read auth from env '${adapter.tokenEnvVar ?? "CMS_PUBLISH_TOKEN"}'; never echo secrets).`
    );
  }
  steps.push(
    `Call PluginCoTreeSeoPublishExecute with action='record_handoff_receipt', articleId='${meta.articleId}', expectedContentHash='${payload.expectedContentHash}', and handoffOutcome.`
  );

  const handoffPlan: JsonObject = {
    schemaVersion: SCHEMA_VERSION,
    articleId: meta.articleId,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    expectedContentHash: payload.expectedContentHash,
    stagedContentPath: contentFilePath,
    stagedPayloadPath: payloadFilePath,
    ...(payload.targetPath ? { targetWorkspacePath: payload.targetPath } : {}),
    ...(adapter.buildVerifyCommand ? { buildVerifyCommand: adapter.buildVerifyCommand } : {}),
    ...(adapter.serverId ? { mcpServerId: adapter.serverId } : {}),
    ...(adapter.createTool ? { mcpCreateTool: adapter.createTool } : {}),
    ...(adapter.probeTool ? { mcpProbeTool: adapter.probeTool } : {}),
    ...(adapter.scriptPath ? { cliScriptPath: adapter.scriptPath } : {}),
    ...(adapter.tokenEnvVar ? { tokenEnvVar: adapter.tokenEnvVar } : {}),
    steps
  };

  await writeTextGuarded(context, contentFilePath, payload.renderedDocument);
  await writeJsonGuarded(context, payloadFilePath, payload);
  await writeJsonGuarded(context, handoffPlanPath, handoffPlan);

  const receiptId = createShortId("rcpt");
  await appendPublishReceipt(context, seoDir, {
    schemaVersion: SCHEMA_VERSION,
    receiptId,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    siteId: meta.siteId,
    articleId: meta.articleId,
    publishEpoch: meta.publish.publishEpoch,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    approvedContentHash: payload.expectedContentHash,
    status: "handoff_ready",
    recordedAt: nowIso(),
    executionSettled: true,
    publishedUrl: meta.canonicalUrl
  });

  meta.publish = {
    ...meta.publish,
    adapterId: adapter.id,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    receiptId,
    uncertainty: null
  };
  meta.updatedAt = nowIso();
  await saveArticleMeta(context, seoDir, meta);

  const presentation = buildPublishExecutePresentation({
    mode: "single",
    articleId: meta.articleId,
    status: "handoff_ready",
    releaseId: payload.releaseId,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    idempotencyKey: payload.idempotencyKey,
    publishedUrl: meta.canonicalUrl,
    receiptId,
    executionSettled: true,
    handoffPlanPath,
    handoffSteps: steps,
    ledgerPath: publishLedgerPath(seoDir)
  });

  return okResult(
    {
      articleId: meta.articleId,
      releaseId: payload.releaseId,
      idempotencyKey: payload.idempotencyKey,
      receiptId,
      status: "handoff_ready",
      handoffPlanPath,
      handoffPlan,
      executionSettled: true
    } as unknown as JsonObject,
    `Staged Plane C publish handoff for ${meta.articleId} (${adapter.kind}) at ${queueDir}.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleRecordHandoffReceipt(
  input: PublishExecuteInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  if (!input.handoffOutcome) {
    throw new SeoToolError("SEO_INVALID_INPUT", "record_handoff_receipt requires handoffOutcome.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const meta = await requireMeta(context, seoDir, articleId);
  const adapter = resolveAdapter(siteProfile, input.adapterId ?? meta.publish.adapterId);
  const approvedHash = meta.reviewApproval?.approvedContentHash ?? meta.contentHash;
  const idempotencyKey =
    meta.publish.idempotencyKey ??
    computePublishIdempotencyKey({
      siteId: meta.siteId,
      articleId: meta.articleId,
      publishEpoch: meta.publish.publishEpoch,
      approvedContentHash: approvedHash,
      adapterId: adapter.id
    });
  const releaseId =
    meta.publish.releaseId ??
    computeReleaseId({
      siteId: meta.siteId,
      articleId: meta.articleId,
      publishEpoch: meta.publish.publishEpoch,
      approvedContentHash: approvedHash,
      adapterId: adapter.id
    });

  const outcome = input.handoffOutcome;
  const now = nowIso();
  const receiptId = createShortId("rcpt");

  if (outcome.status === "publish_unconfirmed") {
    const uncertainty: ArticlePublishUncertainty = {
      ...buildExecutionUncertainty(
        outcome.uncertaintyReason ?? "effect_unverified",
        "execution",
        outcome.errorMessage ?? "Plane C handoff execution ended without positive settlement confirmation.",
        "Run read-only probe against target repository/CMS, then call publish_execute(action='reconcile_unconfirmed').",
        outcome.errorCode
      ),
      remoteProbeHint:
        outcome.remoteProbeHint ??
        "Check git log / target file / CMS lookup by slug or idempotencyKey with read-only tools.",
      recordedAt: now
    };
    await appendPublishReceipt(context, seoDir, {
      schemaVersion: SCHEMA_VERSION,
      receiptId,
      releaseId,
      idempotencyKey,
      siteId: meta.siteId,
      articleId: meta.articleId,
      publishEpoch: meta.publish.publishEpoch,
      adapterId: adapter.id,
      adapterKind: adapter.kind,
      approvedContentHash: approvedHash,
      status: "publish_unconfirmed",
      recordedAt: now,
      executionSettled: false,
      ...(outcome.errorCode ? { sourceErrorCode: outcome.errorCode } : {}),
      ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
      uncertainty
    });
    meta.status = "publish_unconfirmed";
    meta.publish = {
      ...meta.publish,
      adapterId: adapter.id,
      releaseId,
      idempotencyKey,
      receiptId,
      uncertainty
    };
    meta.updatedAt = now;
    await saveArticleMeta(context, seoDir, meta);
    await rebuildCalendarIndex(context, seoDir, meta.siteId);

    const presentation = buildPublishExecutePresentation({
      mode: "single",
      articleId,
      status: "publish_unconfirmed",
      releaseId,
      adapterId: adapter.id,
      adapterKind: adapter.kind,
      idempotencyKey,
      publishedUrl: meta.canonicalUrl,
      receiptId,
      executionSettled: false,
      ledgerPath: publishLedgerPath(seoDir),
      uncertainty
    });

    return okResult(
      {
        articleId,
        releaseId,
        idempotencyKey,
        receiptId,
        status: "publish_unconfirmed",
        executionSettled: false,
        uncertainty
      } as unknown as JsonObject,
      `Recorded publish_unconfirmed for ${articleId} (${uncertainty.reason}); reconciliation required before any retry.`,
      { uncertainty, ...(presentation ? { presentation } : {}) }
    );
  }

  if (outcome.status === "publish_failed") {
    await appendPublishReceipt(context, seoDir, {
      schemaVersion: SCHEMA_VERSION,
      receiptId,
      releaseId,
      idempotencyKey,
      siteId: meta.siteId,
      articleId: meta.articleId,
      publishEpoch: meta.publish.publishEpoch,
      adapterId: adapter.id,
      adapterKind: adapter.kind,
      approvedContentHash: approvedHash,
      status: "publish_failed",
      recordedAt: now,
      executionSettled: true,
      ...(outcome.errorCode ? { sourceErrorCode: outcome.errorCode } : {}),
      ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {})
    });
    meta.status = "approved";
    meta.updatedAt = now;
    await saveArticleMeta(context, seoDir, meta);
    await rebuildCalendarIndex(context, seoDir, meta.siteId);
    const presentation = buildPublishExecutePresentation({
      mode: "single",
      articleId,
      status: "publish_failed",
      releaseId,
      adapterId: adapter.id,
      adapterKind: adapter.kind,
      idempotencyKey,
      publishedUrl: meta.canonicalUrl,
      receiptId,
      executionSettled: true,
      ledgerPath: publishLedgerPath(seoDir)
    });
    return okResult(
      {
        articleId,
        releaseId,
        receiptId,
        status: "publish_failed",
        articleStatus: meta.status,
        executionSettled: true
      } as unknown as JsonObject,
      `Recorded publish_failed for ${articleId}; article remains approved for fix and retry.`,
      { ...(presentation ? { presentation } : {}) }
    );
  }

  // published_pending_verify
  const publishedUrl = outcome.publishedUrl ?? meta.canonicalUrl;
  await appendPublishReceipt(context, seoDir, {
    schemaVersion: SCHEMA_VERSION,
    receiptId,
    releaseId,
    idempotencyKey,
    siteId: meta.siteId,
    articleId: meta.articleId,
    publishEpoch: meta.publish.publishEpoch,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    approvedContentHash: approvedHash,
    status: "published_pending_verify",
    recordedAt: now,
    executionSettled: true,
    publishedUrl,
    ...(outcome.commitSha ? { commitSha: outcome.commitSha } : {}),
    ...(outcome.mergeSha ? { mergeSha: outcome.mergeSha } : {}),
    ...(outcome.externalId ? { externalId: outcome.externalId } : {}),
    ...(outcome.deploymentId ? { deploymentId: outcome.deploymentId } : {})
  });

  meta.status = "published_pending_verify";
  meta.publish = {
    ...meta.publish,
    adapterId: adapter.id,
    releaseId,
    idempotencyKey,
    receiptId,
    publishedUrl,
    publishedAt: now,
    ...(outcome.commitSha ? { commitSha: outcome.commitSha } : {}),
    ...(outcome.mergeSha ? { mergeSha: outcome.mergeSha } : {}),
    ...(outcome.externalId ? { externalId: outcome.externalId } : {}),
    ...(outcome.deploymentId ? { deploymentId: outcome.deploymentId } : {}),
    uncertainty: null
  };
  meta.updatedAt = now;
  await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, meta.siteId);

  const nextAction =
    "Run PluginCoTreeSeoVerifyRelease to confirm live HTML, canonical, and sitemap before marking published.";
  const presentation = buildPublishExecutePresentation({
    mode: "single",
    articleId,
    status: "published_pending_verify",
    releaseId,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    idempotencyKey,
    publishedUrl,
    receiptId,
    executionSettled: true,
    ...(outcome.mergeSha ? { mergeSha: outcome.mergeSha } : {}),
    ledgerPath: publishLedgerPath(seoDir),
    nextAction
  });

  return okResult(
    {
      articleId,
      releaseId,
      idempotencyKey,
      receiptId,
      status: "published_pending_verify",
      publishedUrl,
      executionSettled: true,
      nextAction
    } as unknown as JsonObject,
    `Recorded Plane C handoff receipt ${receiptId} for ${articleId}; status is published_pending_verify.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleReconcileUnconfirmed(
  input: PublishExecuteInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  const meta = await requireMeta(context, seoDir, articleId);
  if (meta.status !== "publish_unconfirmed") {
    throw new SeoToolError(
      "SEO_NOT_UNCONFIRMED",
      `Article ${articleId} is in status '${meta.status}', not 'publish_unconfirmed'.`,
      { output: { execution: "not_started", executionSettled: true, articleId, status: meta.status } }
    );
  }

  const adapter = resolveAdapter(siteProfile, input.adapterId ?? meta.publish.adapterId);
  let probe = input.remoteProbeResult;

  if (!probe && input.liveGithubProbe && adapter.kind === "github_pr" && meta.reviewApproval?.repo && meta.reviewApproval?.prNumber) {
    const url = `https://api.github.com/repos/${meta.reviewApproval.repo}/pulls/${meta.reviewApproval.prNumber}`;
    const res = await context.credentials.fetch({
      url,
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cotree-seo-plugin/0.1.0"
      },
      secret: "SEO_GITHUB_TOKEN",
      authorization: { kind: "bearer" },
      timeoutMs: 20000
    });
    if (res.status < 200 || res.status >= 300) {
      throw new SeoToolError(
        "SEO_RECONCILE_PROBE_FAILED",
        `Live GitHub read-only probe returned HTTP ${res.status}; keeping status publish_unconfirmed.`,
        { recoverable: true, output: { httpStatus: res.status, articleId } }
      );
    }
    const pr = JSON.parse(res.body) as Record<string, unknown>;
    const merged = pr.merged === true;
    const mergeSha = typeof pr.merge_commit_sha === "string" ? pr.merge_commit_sha : undefined;
    probe = merged
      ? {
          outcome: "confirmed_published",
          evidence: `Live GitHub GET /pulls/${meta.reviewApproval.prNumber} confirmed merged=true (merge_commit_sha=${mergeSha ?? "none"}).`,
          publishedUrl: meta.canonicalUrl,
          ...(mergeSha ? { mergeSha } : {})
        }
      : {
          outcome: "confirmed_not_published",
          evidence: `Live GitHub GET /pulls/${meta.reviewApproval.prNumber} confirmed merged=false (state=${String(pr.state ?? "not_observed")}).`
        };
  }

  if (!probe) {
    throw new SeoToolError(
      "SEO_RECONCILE_PROBE_REQUIRED",
      "reconcile_unconfirmed requires remoteProbeResult (or liveGithubProbe=true for github_pr).",
      { output: { execution: "not_started", executionSettled: true, articleId } }
    );
  }

  const now = nowIso();
  const receiptId = createShortId("rcpt");
  const releaseId = meta.publish.releaseId ?? createShortId("rel");
  const idempotencyKey =
    meta.publish.idempotencyKey ??
    computePublishIdempotencyKey({
      siteId: meta.siteId,
      articleId: meta.articleId,
      publishEpoch: meta.publish.publishEpoch,
      approvedContentHash: meta.reviewApproval?.approvedContentHash ?? meta.contentHash,
      adapterId: adapter.id
    });

  if (probe.outcome === "confirmed_published") {
    await appendPublishReceipt(context, seoDir, {
      schemaVersion: SCHEMA_VERSION,
      receiptId,
      releaseId,
      idempotencyKey,
      siteId: meta.siteId,
      articleId: meta.articleId,
      publishEpoch: meta.publish.publishEpoch,
      adapterId: adapter.id,
      adapterKind: adapter.kind,
      approvedContentHash: meta.reviewApproval?.approvedContentHash ?? meta.contentHash,
      status: "published_pending_verify",
      recordedAt: now,
      executionSettled: true,
      publishedUrl: probe.publishedUrl ?? meta.canonicalUrl,
      ...(probe.mergeSha ? { mergeSha: probe.mergeSha } : {}),
      ...(probe.commitSha ? { commitSha: probe.commitSha } : {}),
      ...(probe.externalId ? { externalId: probe.externalId } : {})
    });
    meta.status = "published_pending_verify";
    meta.publish = {
      ...meta.publish,
      receiptId,
      publishedUrl: probe.publishedUrl ?? meta.canonicalUrl,
      publishedAt: now,
      ...(probe.mergeSha ? { mergeSha: probe.mergeSha } : {}),
      ...(probe.commitSha ? { commitSha: probe.commitSha } : {}),
      ...(probe.externalId ? { externalId: probe.externalId } : {}),
      uncertainty: null
    };
  } else {
    await appendPublishReceipt(context, seoDir, {
      schemaVersion: SCHEMA_VERSION,
      receiptId,
      releaseId,
      idempotencyKey,
      siteId: meta.siteId,
      articleId: meta.articleId,
      publishEpoch: meta.publish.publishEpoch,
      adapterId: adapter.id,
      adapterKind: adapter.kind,
      approvedContentHash: meta.reviewApproval?.approvedContentHash ?? meta.contentHash,
      status: "reconciled_to_approved",
      recordedAt: now,
      executionSettled: true,
      errorMessage: probe.evidence
    });
    meta.status = "approved";
    meta.publish = {
      ...meta.publish,
      receiptId,
      uncertainty: null
    };
  }

  meta.updatedAt = now;
  await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, meta.siteId);

  const nextAction =
    meta.status === "published_pending_verify"
      ? "Run PluginCoTreeSeoVerifyRelease to confirm live page and sitemap."
      : "Article returned safely to approved state and may now be published.";
  const presentation = buildPublishExecutePresentation({
    mode: "single",
    articleId,
    status: meta.status === "published_pending_verify" ? "published_pending_verify" : "reconciled_to_approved",
    releaseId,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    idempotencyKey,
    publishedUrl: meta.publish.publishedUrl ?? meta.canonicalUrl,
    receiptId,
    executionSettled: true,
    ...(meta.publish.mergeSha ? { mergeSha: meta.publish.mergeSha } : {}),
    ledgerPath: publishLedgerPath(seoDir),
    nextAction
  });

  return okResult(
    {
      articleId,
      releaseId,
      receiptId,
      reconciledOutcome: probe.outcome,
      status: meta.status,
      evidence: probe.evidence,
      executionSettled: true,
      nextAction
    } as unknown as JsonObject,
    `Reconciled ${articleId} from publish_unconfirmed to ${meta.status}.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleBatchDue(
  input: PublishExecuteInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined,
  settings: SeoSettings
): Promise<PluginToolResult> {
  const cutoffMs = input.nowIso ? Date.parse(input.nowIso) : Date.now();
  const metas = await listArticleMetas(context, seoDir);
  const due = metas.filter(
    (m) => m.status === "scheduled" && m.schedule?.publishAt && Date.parse(m.schedule.publishAt) <= cutoffMs
  );

  const results: JsonObject[] = [];
  for (const item of due) {
    context.signal.throwIfAborted();
    try {
      const res = await handleSinglePublish(
        {
          action: "execute",
          articleId: item.articleId,
          expectedContentHash: item.reviewApproval?.approvedContentHash,
          adapterId: item.schedule?.adapterId ?? input.adapterId,
          dryRun: input.dryRun,
          nowIso: input.nowIso
        },
        context,
        seoDir,
        siteProfile,
        settings
      );
      results.push({
        articleId: item.articleId,
        ok: res.ok,
        output: res.output ?? null
      });
    } catch (error) {
      results.push({
        articleId: item.articleId,
        ok: false,
        errorCode: extractErrorCode(error),
        errorMessage: extractErrorMessage(error)
      });
    }
  }

  const checkedAt = input.nowIso ?? nowIso();
  const presentation = buildPublishExecutePresentation({
    mode: "batch_due",
    checkedAt,
    dueCount: due.length,
    processed: results.map((r) => ({
      articleId: String(r.articleId ?? ""),
      ok: Boolean(r.ok),
      ...(typeof r.errorCode === "string" ? { errorCode: r.errorCode } : {}),
      ...(typeof r.errorMessage === "string" ? { errorMessage: r.errorMessage } : {})
    })),
    ledgerPath: publishLedgerPath(seoDir)
  });

  return okResult(
    {
      checkedAt,
      dueCount: due.length,
      processed: results
    } as unknown as JsonObject,
    `Processed ${due.length} due scheduled SEO article(s).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function recordUnconfirmedPublish(
  meta: ArticleMeta,
  adapter: PublishAdapterConfig,
  payload: PublishPayload,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  details: {
    reason: ExecutionUncertainty["reason"];
    code: string;
    evidence: string;
    remoteProbeHint: string;
    httpStatus?: number;
  }
): Promise<PluginToolResult> {
  const now = nowIso();
  const receiptId = createShortId("rcpt");
  const uncertainty: ArticlePublishUncertainty = {
    ...buildExecutionUncertainty(
      details.reason,
      "execution",
      details.evidence,
      "Inspect the remote PR/commit state with read-only tools, then call PluginCoTreeSeoPublishExecute(action='reconcile_unconfirmed'). Do NOT blindly retry.",
      details.code
    ),
    remoteProbeHint: details.remoteProbeHint,
    recordedAt: now
  };

  await appendPublishReceipt(context, seoDir, {
    schemaVersion: SCHEMA_VERSION,
    receiptId,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    siteId: meta.siteId,
    articleId: meta.articleId,
    publishEpoch: meta.publish.publishEpoch,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    approvedContentHash: payload.expectedContentHash,
    status: "publish_unconfirmed",
    recordedAt: now,
    executionSettled: false,
    ...(details.httpStatus ? { httpStatus: details.httpStatus } : {}),
    sourceErrorCode: details.code,
    errorMessage: details.evidence,
    uncertainty
  });

  meta.status = "publish_unconfirmed";
  meta.publish = {
    ...meta.publish,
    adapterId: adapter.id,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    receiptId,
    uncertainty
  };
  meta.updatedAt = now;
  await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, meta.siteId);

  throw new SeoToolError("SEO_PUBLISH_UNCONFIRMED", details.evidence, {
    recoverable: true,
    remedy: uncertainty.nextAction,
    uncertainty,
    output: {
      execution: "dispatched",
      executionSettled: false,
      articleId: meta.articleId,
      releaseId: payload.releaseId,
      idempotencyKey: payload.idempotencyKey,
      receiptId,
      status: "publish_unconfirmed",
      uncertainty
    } as unknown as JsonObject
  });
}

export function computePublishIdempotencyKey(parts: {
  siteId: string;
  articleId: string;
  publishEpoch: number;
  approvedContentHash: string;
  adapterId: string;
}): string {
  return sha256Prefixed(
    `${parts.siteId}:${parts.articleId}:${parts.publishEpoch}:${parts.approvedContentHash}:${parts.adapterId}`
  );
}

export function computeReleaseId(parts: {
  siteId: string;
  articleId: string;
  publishEpoch: number;
  approvedContentHash: string;
  adapterId: string;
  headSha?: string;
}): string {
  return `rel_${canonicalHash(parts).slice(7, 23)}`;
}

function resolveAdapter(siteProfile: SiteProfile | undefined, requestedId?: string): PublishAdapterConfig {
  if (requestedId && siteProfile?.publishAdapters?.length) {
    const matched = siteProfile.publishAdapters.find((a) => a.id === requestedId);
    if (matched) return matched;
  }
  if (siteProfile?.publishAdapters?.[0]) {
    return siteProfile.publishAdapters[0];
  }
  return {
    id: requestedId ?? "default-git-static",
    kind: "git_static",
    targetPathTemplate: "content/blog/{{slug}}.md",
    frontmatterMapping: {
      title: "title",
      description: "description",
      canonicalUrl: "canonical",
      publishedAt: "date"
    }
  };
}

function buildPublishPayload(
  meta: ArticleMeta,
  draftText: string,
  adapter: PublishAdapterConfig,
  idempotencyKey: string,
  releaseId: string,
  approvedHash: string
): PublishPayload {
  const { frontmatter, body } = parseFrontmatterDocument(draftText);
  const publishedAt = meta.schedule?.publishAt ?? nowIso();
  const sourceValues: Record<string, unknown> = {
    ...frontmatter,
    title: meta.title,
    description: meta.description,
    slug: meta.slug,
    canonicalUrl: meta.canonicalUrl,
    locale: meta.locale,
    targetKeyword: meta.targetKeyword,
    secondaryKeywords: meta.secondaryKeywords,
    publishedAt,
    releaseId,
    idempotencyKey
  };

  const mappedFrontmatter: JsonObject = {};
  if (adapter.frontmatterMapping && Object.keys(adapter.frontmatterMapping).length > 0) {
    for (const [srcKey, dstKey] of Object.entries(adapter.frontmatterMapping)) {
      const value = sourceValues[srcKey];
      if (value !== undefined) mappedFrontmatter[dstKey] = value as JsonObject[string];
    }
  } else {
    Object.assign(mappedFrontmatter, frontmatter);
  }
  if (!mappedFrontmatter.title) mappedFrontmatter.title = meta.title;
  if (!mappedFrontmatter.canonical && !mappedFrontmatter.canonicalUrl) {
    mappedFrontmatter.canonical = meta.canonicalUrl;
  }

  const jsonLd: JsonObject = {
    "@context": "https://schema.org",
    "@type": meta.schemaType ?? "Article",
    headline: meta.title,
    description: meta.description,
    mainEntityOfPage: meta.canonicalUrl,
    datePublished: publishedAt,
    ...(meta.author ? { author: { "@type": "Person", name: meta.author } } : {})
  };

  let targetPath: string | undefined;
  if (adapter.targetPathTemplate) {
    const renderedPath = adapter.targetPathTemplate
      .replaceAll("{{slug}}", meta.slug)
      .replaceAll("{{articleId}}", meta.articleId)
      .replaceAll("{{date}}", dayKey(publishedAt));
    targetPath = assertSafeRelativePath(renderedPath, "targetPathTemplate");
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    releaseId,
    idempotencyKey,
    siteId: meta.siteId,
    articleId: meta.articleId,
    publishEpoch: meta.publish.publishEpoch,
    adapterId: adapter.id,
    adapterKind: adapter.kind,
    slug: meta.slug,
    title: meta.title,
    description: meta.description,
    canonicalUrl: meta.canonicalUrl,
    locale: meta.locale,
    targetKeyword: meta.targetKeyword,
    secondaryKeywords: meta.secondaryKeywords,
    expectedContentHash: approvedHash,
    frontmatter,
    mappedFrontmatter,
    markdown: body,
    renderedDocument: serializeFrontmatterDocument(mappedFrontmatter, body),
    jsonLd,
    ...(targetPath ? { targetPath } : {}),
    generatedAt: nowIso()
  };
}

function requireArticleId(value: string | undefined): string {
  if (!value || !value.trim()) {
    throw new SeoToolError("SEO_INVALID_INPUT", "articleId is required.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  return assertSafeId(value, "articleId");
}

async function requireMeta(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  articleId: string
): Promise<ArticleMeta> {
  const meta = await loadArticleMeta(context, seoDir, articleId);
  if (!meta) {
    throw new SeoToolError("SEO_ARTICLE_NOT_FOUND", `Article '${articleId}' not found.`, {
      output: { execution: "not_started", executionSettled: true, articleId }
    });
  }
  return meta;
}
