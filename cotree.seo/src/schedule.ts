import type { PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import type { JsonObject } from "./types.js";
import { buildSchedulePublishPresentation } from "./presentation.js";
import {
  SeoToolError,
  assertSafeId,
  canonicalHash,
  extractErrorCode,
  extractErrorMessage,
  isRecord,
  nowIso,
  okResult,
  parseIsoTimestampWithTimezone,
  sha256Prefixed
} from "./shared.js";
import {
  articleDraftPath,
  loadArticleMeta,
  loadSiteProfile,
  readStorageIndex,
  readTextIfExists,
  rebuildCalendarIndex,
  resolveEffectiveSettings,
  saveArticleMeta,
  seoPath,
  writeStorageIndex
} from "./storage.js";
import type { ArticleMeta, SeoDirectoryName, SiteProfile } from "./types.js";

export type SchedulePublishInput = {
  action: "schedule_article" | "reschedule_article" | "cancel_article" | "schedule_maintenance" | "list" | "run_now";
  articleId?: string;
  publishAt?: string;
  timezone?: string;
  adapterId?: string;
  cronExpression?: string;
  maintenanceName?: string;
  jobId?: string;
  expectedRevision?: number;
  requestKey?: string;
  scope?: "current" | "workspace";
};

export async function runSchedulePublish(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as SchedulePublishInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);

  switch (input.action) {
    case "schedule_article":
      return handleScheduleArticle(input, context, seoDir, siteProfile, settings.timezone);
    case "reschedule_article":
      return handleRescheduleArticle(input, context, seoDir, siteProfile, settings.timezone);
    case "cancel_article":
      return handleCancelArticle(input, context, seoDir);
    case "schedule_maintenance":
      return handleScheduleMaintenance(input, context, seoDir, siteProfile, settings.timezone);
    case "list":
      return handleListSchedules(input, context, seoDir);
    case "run_now":
      return handleRunNow(input, context);
    default:
      throw new SeoToolError("SEO_INVALID_ACTION", `Unsupported schedule_publish action: ${String(input.action)}`, {
        output: { execution: "not_started", executionSettled: true }
      });
  }
}

async function handleScheduleArticle(
  input: SchedulePublishInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined,
  defaultTimezone: string
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  if (!input.publishAt) {
    throw new SeoToolError("SEO_INVALID_INPUT", "schedule_article requires publishAt (ISO-8601 timestamp with timezone offset).", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const targetDate = parseIsoTimestampWithTimezone(input.publishAt, "publishAt");
  if (targetDate.getTime() <= Date.now()) {
    throw new SeoToolError("SEO_SCHEDULE_IN_PAST", `publishAt (${input.publishAt}) must be in the future.`, {
      output: { execution: "not_started", executionSettled: true, publishAt: input.publishAt }
    });
  }

  const meta = await requireMeta(context, seoDir, articleId);
  await assertApprovedAndUnchanged(context, seoDir, meta, targetDate, false);

  const adapterId =
    input.adapterId ??
    meta.publish.adapterId ??
    siteProfile?.publishAdapters[0]?.id ??
    "default-git-static";
  const timezone = input.timezone ?? siteProfile?.timezone ?? defaultTimezone;
  const approvedHash = meta.reviewApproval!.approvedContentHash;

  const prompt = buildMinimalPublishPrompt({
    siteId: meta.siteId,
    articleId: meta.articleId,
    expectedContentHash: approvedHash,
    adapterId,
    publishEpoch: meta.publish.publishEpoch
  });

  const requestKey =
    input.requestKey ??
    `seo-sched-${canonicalHash({
      siteId: meta.siteId,
      articleId: meta.articleId,
      epoch: meta.publish.publishEpoch,
      approvedHash,
      publishAt: input.publishAt
    }).slice(7, 31)}`;

  const created = await invokeAutomation(() =>
    context.automations.create({
      requestKey,
      name: `SEO Publish: ${meta.slug} (e${meta.publish.publishEpoch})`,
      prompt,
      enabled: true,
      schedule: { kind: "once", runAt: input.publishAt! },
      target: { kind: "task_session" }
    })
  );

  const jobId = created.jobId || created.id;
  const revision = typeof created.revision === "number" ? created.revision : 1;

  meta.status = "scheduled";
  meta.publish.adapterId = adapterId;
  meta.schedule = {
    publishAt: input.publishAt,
    timezone,
    automationJobId: jobId,
    automationRevision: revision,
    adapterId,
    scheduledAt: nowIso(),
    ...(created.nextRunAt ? { nextRunAt: created.nextRunAt } : {})
  };
  meta.updatedAt = nowIso();

  await saveArticleMeta(context, seoDir, meta);
  const { path: calendarPath } = await rebuildCalendarIndex(context, seoDir, meta.siteId);
  await updateAutomationStorageIndex(context, jobId, {
    articleId: meta.articleId,
    siteId: meta.siteId,
    publishAt: input.publishAt,
    revision
  });

  const presentation = buildSchedulePublishPresentation({
    action: "schedule_article",
    articleId,
    publishAt: input.publishAt,
    timezone,
    adapterId,
    automationJobId: jobId,
    status: meta.status,
    executionHostAvailable: created.executionHostAvailable,
    calendarPath
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      jobId,
      revision,
      schedule: { kind: "once", runAt: input.publishAt, timezone },
      targetSessionKind: "task_session",
      executionHostAvailable: created.executionHostAvailable,
      nextRunAt: created.nextRunAt ?? input.publishAt,
      calendarUpdated: true,
      calendarPath,
      hostLivenessNote:
        "Scheduled execution relies on CoTree Desktop or Serve staying online. If offline at publishAt, the host catches up once on restart; uninstalling this plugin does not delete saved host Automation jobs."
    } as unknown as JsonObject,
    `Scheduled article ${articleId} for ${input.publishAt} (jobId=${jobId}, rev=${revision}, hostAvailable=${created.executionHostAvailable}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleRescheduleArticle(
  input: SchedulePublishInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined,
  defaultTimezone: string
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  if (!input.publishAt) {
    throw new SeoToolError("SEO_INVALID_INPUT", "reschedule_article requires publishAt.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const targetDate = parseIsoTimestampWithTimezone(input.publishAt, "publishAt");
  if (targetDate.getTime() <= Date.now()) {
    throw new SeoToolError("SEO_SCHEDULE_IN_PAST", `publishAt (${input.publishAt}) must be in the future.`, {
      output: { execution: "not_started", executionSettled: true }
    });
  }

  const meta = await requireMeta(context, seoDir, articleId);
  if (!meta.schedule?.automationJobId) {
    throw new SeoToolError("SEO_NOT_SCHEDULED", `Article ${articleId} has no existing scheduled Automation job.`, {
      output: { execution: "not_started", executionSettled: true, articleId }
    });
  }

  // If rescheduling exceeds approval window, revert to pending_review so human re-approves!
  await assertApprovedAndUnchanged(context, seoDir, meta, targetDate, true);

  const jobId = input.jobId ?? meta.schedule.automationJobId;
  const expectedRevision = input.expectedRevision ?? meta.schedule.automationRevision;
  const timezone = input.timezone ?? meta.schedule.timezone ?? siteProfile?.timezone ?? defaultTimezone;
  const requestKey =
    input.requestKey ?? `seo-resched-${articleId}-${expectedRevision}-${targetDate.getTime()}`;

  const updated = await invokeAutomation(() =>
    context.automations.update(
      jobId,
      expectedRevision,
      { schedule: { kind: "once", runAt: input.publishAt! } },
      requestKey
    )
  );

  const nextRevision = typeof updated.revision === "number" ? updated.revision : expectedRevision + 1;
  meta.schedule = {
    ...meta.schedule,
    publishAt: input.publishAt,
    timezone,
    automationRevision: nextRevision,
    ...(updated.nextRunAt ? { nextRunAt: updated.nextRunAt } : {})
  };
  meta.updatedAt = nowIso();
  await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, meta.siteId);
  await updateAutomationStorageIndex(context, jobId, {
    articleId: meta.articleId,
    siteId: meta.siteId,
    publishAt: input.publishAt,
    revision: nextRevision
  });

  const presentation = buildSchedulePublishPresentation({
    action: "reschedule_article",
    articleId,
    publishAt: input.publishAt,
    timezone,
    adapterId: meta.schedule.adapterId,
    automationJobId: jobId,
    status: meta.status,
    executionHostAvailable: updated.executionHostAvailable,
    calendarPath: seoPath(seoDir, "calendar.json")
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      jobId,
      revision: nextRevision,
      schedule: { kind: "once", runAt: input.publishAt, timezone },
      executionHostAvailable: updated.executionHostAvailable,
      nextRunAt: updated.nextRunAt ?? input.publishAt
    } as unknown as JsonObject,
    `Rescheduled article ${articleId} to ${input.publishAt} (jobId=${jobId}, rev=${nextRevision}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleCancelArticle(
  input: SchedulePublishInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<PluginToolResult> {
  const articleId = requireArticleId(input.articleId);
  const meta = await requireMeta(context, seoDir, articleId);
  const jobId = input.jobId ?? meta.schedule?.automationJobId;
  if (!jobId) {
    throw new SeoToolError("SEO_NOT_SCHEDULED", `Article ${articleId} has no scheduled Automation job to cancel.`, {
      output: { execution: "not_started", executionSettled: true, articleId }
    });
  }
  const expectedRevision = input.expectedRevision ?? meta.schedule?.automationRevision;
  if (!expectedRevision) {
    throw new SeoToolError("SEO_REVISION_REQUIRED", "expectedRevision is required to cancel an Automation job.", {
      output: { execution: "not_started", executionSettled: true, jobId }
    });
  }
  const requestKey = input.requestKey ?? `seo-cancel-${articleId}-${expectedRevision}`;
  const deleted = await invokeAutomation(() => context.automations.delete(jobId, expectedRevision, requestKey));

  meta.schedule = null;
  if (meta.status === "scheduled") {
    meta.status = meta.reviewApproval ? "approved" : "pending_review";
  }
  meta.updatedAt = nowIso();
  await saveArticleMeta(context, seoDir, meta);
  await rebuildCalendarIndex(context, seoDir, meta.siteId);

  const presentation = buildSchedulePublishPresentation({
    action: "cancel_article",
    articleId,
    automationJobId: jobId,
    status: meta.status,
    executionHostAvailable: deleted.executionHostAvailable,
    calendarPath: seoPath(seoDir, "calendar.json")
  });

  return okResult(
    {
      articleId,
      status: meta.status,
      jobId,
      deleted: deleted.deleted,
      runningOccurrences: deleted.running,
      executionHostAvailable: deleted.executionHostAvailable
    } as unknown as JsonObject,
    `Cancelled scheduled Automation job ${jobId} for article ${articleId} (status=${meta.status}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleScheduleMaintenance(
  input: SchedulePublishInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined,
  defaultTimezone: string
): Promise<PluginToolResult> {
  const siteId = siteProfile?.siteId ?? "default-site";
  const expression = input.cronExpression ?? "*/15 * * * *";
  const timezone = input.timezone ?? siteProfile?.timezone ?? defaultTimezone;
  const calendarRel = seoPath(seoDir, "calendar.json");
  const requestKey = input.requestKey ?? `seo-maint-${canonicalHash({ siteId, expression, timezone }).slice(7, 27)}`;
  const prompt = [
    `Run periodic SEO publishing check for siteId="${siteId}".`,
    `Call PluginCoTreeSeoPublishExecute with {"action":"batch_due"}.`,
    "Only publish articles that are already approved/scheduled with matching approvedContentHash and publishAt <= now.",
    "Never modify drafts or self-approve articles. After any release, run PluginCoTreeSeoVerifyRelease and PluginCoTreeSeoSubmitIndexing."
  ].join(" ");

  const created = await invokeAutomation(() =>
    context.automations.create({
      requestKey,
      name: input.maintenanceName ?? `SEO Periodic Publisher (${siteId})`,
      prompt,
      enabled: true,
      schedule: { kind: "cron", expression, timezone },
      target: { kind: "task_session" }
    })
  );

  const jobId = created.jobId || created.id;
  const revision = typeof created.revision === "number" ? created.revision : 1;

  // Cross-platform zero-model prerunScript recipe (Automation tool schema v1 omits prerunScript directly;
  // attach via CLI `cotree cron update <jobId> --prerun ...` or Desktop Automation settings when Shell is enabled).
  const prerunScriptRecipe = `node -e "const fs=require('fs');const p='${calendarRel}';if(!fs.existsSync(p)){console.log(JSON.stringify({wake:false}));process.exit(0);}const c=JSON.parse(fs.readFileSync(p,'utf8'));const now=Date.now();const due=(c.entries||[]).filter(e=>e.status==='scheduled'&&e.publishAt&&Date.parse(e.publishAt)<=now).map(e=>e.articleId);console.log(JSON.stringify(due.length?{wake:true,context:'due_articles='+due.join(',')}:{wake:false}));"`;

  await updateAutomationStorageIndex(context, jobId, {
    kind: "maintenance",
    siteId,
    expression,
    timezone,
    revision
  });

  const presentation = buildSchedulePublishPresentation({
    action: "schedule_maintenance",
    siteId,
    automationJobId: jobId,
    cronExpression: expression,
    timezone,
    executionHostAvailable: created.executionHostAvailable,
    calendarPath: calendarRel
  });

  return okResult(
    {
      jobId,
      revision,
      siteId,
      schedule: { kind: "cron", expression, timezone },
      targetSessionKind: "task_session",
      executionHostAvailable: created.executionHostAvailable,
      nextRunAt: created.nextRunAt ?? null,
      prerunScriptAttached: false,
      prerunScriptRecipe,
      prerunScriptNote:
        "The host Automation tool schema (context.automations.create) currently omits prerunScript. To enable zero-model skip when no articles are due, attach prerunScriptRecipe via `cotree cron update <jobId> --prerun <script>` or Desktop Automation settings (requires Shell enabled; otherwise keep single-article 'once' schedules)."
    } as unknown as JsonObject,
    `Created periodic SEO maintenance job ${jobId} (${expression} ${timezone}, hostAvailable=${created.executionHostAvailable}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleListSchedules(
  input: SchedulePublishInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<PluginToolResult> {
  const listed = await invokeAutomation(() =>
    context.automations.list(input.scope ? { scope: input.scope } : {})
  );
  const index = await readStorageIndex(context, "index.automations");
  const trackedIds = new Set(Object.keys(index));
  const seoJobs = listed.jobs.filter(
    (job) => trackedIds.has(job.jobId || job.id) || (job.name ?? "").startsWith("SEO ")
  );

  const calendarPath = seoPath(seoDir, "calendar.json");
  const mappedJobs = seoJobs.map((job) => ({
    jobId: job.jobId || job.id,
    name: job.name ?? null,
    enabled: job.enabled,
    revision: job.revision ?? 1,
    schedule: job.schedule,
    nextRunAt: job.nextRunAt ?? null,
    lastRunAt: job.lastRunAt ?? null,
    trackedMeta: index[job.jobId || job.id] ?? null
  }));
  const presentation = buildSchedulePublishPresentation({
    action: "list",
    timezone: listed.timezone,
    executionHostAvailable: listed.executionHostAvailable,
    totalWorkspaceJobs: listed.jobs.length,
    seoJobs: mappedJobs,
    calendarPath
  });

  return okResult(
    {
      currentTime: listed.currentTime,
      timezone: listed.timezone,
      executionHostAvailable: listed.executionHostAvailable,
      totalWorkspaceJobs: listed.jobs.length,
      seoJobs: mappedJobs,
      calendarPath
    } as unknown as JsonObject,
    `Found ${seoJobs.length} SEO Automation job(s) (hostAvailable=${listed.executionHostAvailable}).`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleRunNow(input: SchedulePublishInput, context: PluginToolContext): Promise<PluginToolResult> {
  if (!input.jobId) {
    throw new SeoToolError("SEO_INVALID_INPUT", "run_now requires jobId.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const requestKey = input.requestKey ?? `seo-runnow-${input.jobId}-${Date.now()}`;
  const receipt = await invokeAutomation(() => context.automations.runNow(input.jobId!, requestKey));
  const presentation = buildSchedulePublishPresentation({
    action: "run_now",
    automationJobId: input.jobId
  });
  return okResult(
    {
      jobId: input.jobId,
      admissionReceipt: receipt,
      note: "run_now returns an admission receipt only; observe the target task_session or publish-receipts.jsonl for completion."
    } as unknown as JsonObject,
    `Submitted run_now admission for Automation job ${input.jobId}.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function assertApprovedAndUnchanged(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  meta: ArticleMeta,
  targetPublishDate: Date,
  revertOnWindowExceeded: boolean
): Promise<void> {
  if (!meta.reviewApproval || (meta.status !== "approved" && meta.status !== "scheduled")) {
    throw new SeoToolError(
      "SEO_NOT_APPROVED",
      `Article ${meta.articleId} is not approved (status=${meta.status}). Complete human approval before scheduling.`,
      {
        recoverable: true,
        remedy: "Approve the article with PluginCoTreeSeoApproveArticle before calling schedule_publish.",
        output: { execution: "not_started", executionSettled: true, articleId: meta.articleId, status: meta.status }
      }
    );
  }

  const draftText = await readTextIfExists(context, articleDraftPath(seoDir, meta.articleId));
  if (draftText === undefined) {
    throw new SeoToolError("SEO_DRAFT_NOT_FOUND", `Draft file missing for ${meta.articleId}.`, {
      output: { execution: "not_started", executionSettled: true, articleId: meta.articleId }
    });
  }
  const actualHash = sha256Prefixed(draftText);
  const previousApprovedHash = meta.reviewApproval.approvedContentHash;
  const approvalExpiresAt = meta.reviewApproval.approvalExpiresAt;
  if (actualHash !== previousApprovedHash) {
    meta.status = "pending_review";
    meta.reviewApproval = null;
    meta.schedule = null;
    meta.contentHash = actualHash;
    meta.updatedAt = nowIso();
    await saveArticleMeta(context, seoDir, meta);
    await rebuildCalendarIndex(context, seoDir, meta.siteId);
    throw new SeoToolError(
      "SEO_CONTENT_HASH_DRIFT",
      `Draft content hash changed after approval (approved=${previousApprovedHash}, actual=${actualHash}). Article reverted to pending_review.`,
      {
        recoverable: true,
        remedy: "Re-run submit_review and obtain fresh human approval before scheduling.",
        output: {
          execution: "not_started",
          executionSettled: true,
          articleId: meta.articleId,
          approvedContentHash: previousApprovedHash,
          actualContentHash: actualHash,
          revertedStatus: "pending_review"
        }
      }
    );
  }

  const expiresMs = Date.parse(approvalExpiresAt);
  if (!Number.isNaN(expiresMs) && targetPublishDate.getTime() > expiresMs) {
    if (revertOnWindowExceeded) {
      meta.status = "pending_review";
      meta.reviewApproval = null;
      meta.updatedAt = nowIso();
      await saveArticleMeta(context, seoDir, meta);
      await rebuildCalendarIndex(context, seoDir, meta.siteId);
    }
    throw new SeoToolError(
      "SEO_APPROVAL_WINDOW_EXCEEDED",
      `Requested publishAt (${targetPublishDate.toISOString()}) exceeds approval window (${approvalExpiresAt}). Re-review is required.`,
      {
        recoverable: true,
        remedy: "Choose a publishAt within the approved window or re-approve the article with an updated window.",
        output: {
          execution: "not_started",
          executionSettled: true,
          articleId: meta.articleId,
          requestedPublishAt: targetPublishDate.toISOString(),
          approvalExpiresAt,
          revertedToPendingReview: revertOnWindowExceeded
        }
      }
    );
  }
}

function buildMinimalPublishPrompt(params: {
  siteId: string;
  articleId: string;
  expectedContentHash: string;
  adapterId: string;
  publishEpoch: number;
}): string {
  return [
    `Execute scheduled SEO publication for {"siteId":${JSON.stringify(params.siteId)},"articleId":${JSON.stringify(params.articleId)},"expectedContentHash":${JSON.stringify(params.expectedContentHash)},"adapterId":${JSON.stringify(params.adapterId)},"publishEpoch":${params.publishEpoch}}.`,
    "Steps:",
    "1) Call PluginCoTreeSeoPublishExecute with action='execute', articleId, expectedContentHash, and adapterId.",
    "2) Do NOT edit draft.md or self-approve unapproved drafts; if SEO_CONTENT_HASH_DRIFT or SEO_APPROVAL_WINDOW_EXCEEDED occurs, stop and report.",
    "3) If status is publish_unconfirmed, STOP retrying and report the reconciliation hint.",
    "4) After dispatch succeeds (published_pending_verify), run PluginCoTreeSeoVerifyRelease to verify public HTML, canonical, and sitemap.",
    "5) Only after verify_release marks status='published', call PluginCoTreeSeoSubmitIndexing for the verified canonical URL."
  ].join("\n");
}

async function invokeAutomation<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const code = extractErrorCode(error);
    if (code === "PLUGIN_ORCHESTRATION_UNAVAILABLE") {
      throw new SeoToolError(
        "PLUGIN_ORCHESTRATION_UNAVAILABLE",
        "Scheduling requires an active Kernel Session context (standalone commands or views cannot create host Automations).",
        {
          recoverable: true,
          remedy: "Invoke PluginCoTreeSeoSchedulePublish from an active CoTree chat/task Session.",
          output: { execution: "not_started", executionSettled: true }
        }
      );
    }
    throw new SeoToolError(code, extractErrorMessage(error), {
      recoverable: true,
      output: { execution: "not_started", executionSettled: true, sourceErrorCode: code }
    });
  }
}

async function updateAutomationStorageIndex(
  context: PluginToolContext,
  jobId: string,
  entry: JsonObject
): Promise<void> {
  const index = await readStorageIndex(context, "index.automations");
  index[jobId] = { ...entry, updatedAt: nowIso() };
  await writeStorageIndex(context, "index.automations", index);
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
