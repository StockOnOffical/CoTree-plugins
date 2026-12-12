import type { PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import {
  SCHEMA_VERSION,
  extractErrorCode,
  isRecord,
  normalizeLineEndings,
  nowIso,
  okResult,
  parseFrontmatterDocument
} from "./shared.js";
import {
  articleDraftPath,
  listArticleMetas,
  listEntriesIfExists,
  loadSiteProfile,
  readIndexingReceipts,
  readJsonIfExists,
  readJsonl,
  readPublishReceipts,
  readTextIfExists,
  resolveEffectiveSettings,
  seoPath
} from "./storage.js";
import type {
  ArticleMeta,
  AuditSummary,
  CalendarIndex,
  CrawlGraphSnapshot,
  CwvSnapshotRow,
  JsonObject,
  KeywordsStore,
  PublishReceipt,
  RankingSnapshotRow,
  RedirectsStore,
  SeoDirectoryName,
  SeoSettings,
  WorkbenchArticleItem,
  WorkbenchSnapshot
} from "./types.js";

export type WorkbenchSnapshotInput = {
  seoDirOverride?: SeoDirectoryName;
};

const MAX_EXCERPT_ARTICLES = 25;
const MAX_EXCERPT_READ_BYTES = 4096;
const MAX_EXCERPT_CHARS = 500;
const MAX_AUDIT_CANDIDATES = 3;
const MAX_CWV_SNAPSHOTS = 12;
const MAX_CWV_FILES = 2;
const MAX_LEDGER_ITEMS = 50;

const SETTLED_PUBLISH_STATUSES = new Set<PublishReceipt["status"]>([
  "published",
  "published_pending_verify",
  "publish_failed",
  "reconciled_to_approved"
]);

export async function runWorkbenchSnapshot(
  rawInput: unknown,
  context: PluginToolContext
): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as WorkbenchSnapshotInput;

  const effectiveSettings = await resolveEffectiveSettings(context);
  const seoDir: SeoDirectoryName =
    input.seoDirOverride === "seo" || input.seoDirOverride === ".seo"
      ? input.seoDirOverride
      : effectiveSettings.seoDir;
  const settings: SeoSettings = { ...effectiveSettings, seoDir };

  context.signal.throwIfAborted();
  const siteProfile = (await safeReadJson(context, () => loadSiteProfile(context, seoDir))) ?? null;

  context.signal.throwIfAborted();
  const { latestStaticAudit, latestRuntimeAudit } = await loadLatestAudits(context, seoDir);

  context.signal.throwIfAborted();
  const snapshotEntries = await listEntriesIfExists(context, seoPath(seoDir, "snapshots"), {
    recursive: false,
    maxEntries: 200
  });

  const cwvSnapshots = await loadRecentCwvSnapshots(context, snapshotEntries);
  const crawlGraphSummary = await loadCrawlGraphSummary(context, seoDir, snapshotEntries);
  const rankingSummary = await loadRankingSummary(context, snapshotEntries);

  context.signal.throwIfAborted();
  const articleMetas = await listArticleMetas(context, seoDir);
  const articles = await buildWorkbenchArticles(context, seoDir, articleMetas);

  context.signal.throwIfAborted();
  const calendar =
    (await safeReadJson(context, () => readJsonIfExists<CalendarIndex>(context, seoPath(seoDir, "calendar.json")))) ??
    null;

  context.signal.throwIfAborted();
  const allPublishReceipts = await readPublishReceipts(context, seoDir);
  const publishReceipts = allPublishReceipts.slice(-MAX_LEDGER_ITEMS);

  context.signal.throwIfAborted();
  const allIndexingReceipts = await readIndexingReceipts(context, seoDir);
  const indexingReceipts = allIndexingReceipts.slice(-MAX_LEDGER_ITEMS);

  const unconfirmedPublishes = collectUnconfirmedPublishes(articleMetas, allPublishReceipts);

  context.signal.throwIfAborted();
  const keywordsSummary = await loadKeywordsSummary(context, seoDir);

  context.signal.throwIfAborted();
  const redirectsSummary = await loadRedirectsSummary(context, seoDir);

  context.signal.throwIfAborted();
  const latestReportPath = await findLatestReportPath(context, seoDir);

  const snapshot: WorkbenchSnapshot = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: nowIso(),
    seoDir,
    settings,
    siteProfile,
    latestStaticAudit,
    latestRuntimeAudit,
    cwvSnapshots,
    articles,
    calendar,
    publishReceipts,
    indexingReceipts,
    unconfirmedPublishes,
    keywordsSummary,
    redirectsSummary,
    crawlGraphSummary,
    rankingSummary,
    ...(latestReportPath ? { latestReportPath } : {})
  };

  return okResult(
    snapshot as unknown as JsonObject,
    `Loaded SEO workbench snapshot (${seoDir}): ${articles.length} articles, ${unconfirmedPublishes.length} unconfirmed publishes, ${cwvSnapshots.length} CWV points.`
  );
}

async function safeReadJson<T>(
  context: PluginToolContext,
  loader: () => Promise<T | undefined>
): Promise<T | undefined> {
  try {
    return await loader();
  } catch (error) {
    if (context.signal.aborted) throw error;
    const code = extractErrorCode(error);
    if (code === "SEO_CORRUPT_JSON" || code === "PLUGIN_FILE_NOT_FOUND") {
      return undefined;
    }
    throw error;
  }
}

async function loadLatestAudits(
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<{
  latestStaticAudit: AuditSummary | null;
  latestRuntimeAudit: AuditSummary | null;
}> {
  const entries = await listEntriesIfExists(context, seoPath(seoDir, "audits"), {
    recursive: true,
    maxEntries: 200
  });

  const staticPaths: string[] = [];
  const runtimePaths: string[] = [];

  for (const entry of entries) {
    context.signal.throwIfAborted();
    if (entry.kind !== "file") continue;
    const normalized = entry.path.replace(/\\/g, "/");
    if (normalized.endsWith("/runtime-summary.json")) {
      runtimePaths.push(entry.path);
    } else if (normalized.endsWith("/summary.json")) {
      staticPaths.push(entry.path);
    }
  }

  staticPaths.sort((a, b) => b.localeCompare(a));
  runtimePaths.sort((a, b) => b.localeCompare(a));

  const latestStaticAudit = await pickNewestAudit(context, staticPaths.slice(0, MAX_AUDIT_CANDIDATES));
  const latestRuntimeAudit = await pickNewestAudit(context, runtimePaths.slice(0, MAX_AUDIT_CANDIDATES));

  return { latestStaticAudit, latestRuntimeAudit };
}

async function pickNewestAudit(
  context: PluginToolContext,
  candidatePaths: string[]
): Promise<AuditSummary | null> {
  let newest: AuditSummary | null = null;
  for (const filePath of candidatePaths) {
    context.signal.throwIfAborted();
    const summary = await safeReadJson(context, () => readJsonIfExists<AuditSummary>(context, filePath));
    if (!summary || typeof summary.auditId !== "string") continue;
    if (!newest || compareIsoDesc(summary.createdAt, newest.createdAt) < 0) {
      newest = summary;
    }
  }
  return newest;
}

async function loadRecentCwvSnapshots(
  context: PluginToolContext,
  snapshotEntries: Array<{ path: string; kind: "file" | "directory" | "symlink" | "other" }>
): Promise<CwvSnapshotRow[]> {
  const cwvFiles = snapshotEntries
    .filter((entry) => entry.kind === "file" && /(?:^|\/)cwv-[^/]+\.jsonl$/i.test(entry.path.replace(/\\/g, "/")))
    .map((entry) => entry.path)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, MAX_CWV_FILES);

  const collected: CwvSnapshotRow[] = [];
  for (const filePath of cwvFiles) {
    context.signal.throwIfAborted();
    const rows = await readJsonl<CwvSnapshotRow>(context, filePath);
    for (const row of rows) {
      if (isRecord(row) && typeof row.recordedAt === "string" && typeof row.url === "string") {
        collected.push(row);
      }
    }
    if (collected.length >= MAX_CWV_SNAPSHOTS) break;
  }

  collected.sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  return collected.slice(-MAX_CWV_SNAPSHOTS);
}

async function loadCrawlGraphSummary(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  snapshotEntries: Array<{ path: string; kind: "file" | "directory" | "symlink" | "other" }>
): Promise<WorkbenchSnapshot["crawlGraphSummary"]> {
  const hasCrawlGraph = snapshotEntries.some(
    (entry) => entry.kind === "file" && /(?:^|\/)crawl-graph\.json$/i.test(entry.path.replace(/\\/g, "/"))
  );
  if (!hasCrawlGraph) return null;

  context.signal.throwIfAborted();
  const graph = await safeReadJson(context, () =>
    readJsonIfExists<CrawlGraphSnapshot>(context, seoPath(seoDir, "snapshots", "crawl-graph.json"))
  );
  if (!graph || typeof graph.generatedAt !== "string") return null;

  return {
    generatedAt: graph.generatedAt,
    nodeCount: typeof graph.nodeCount === "number" ? graph.nodeCount : Array.isArray(graph.nodes) ? graph.nodes.length : 0,
    orphanCount: Array.isArray(graph.orphanPages) ? graph.orphanPages.length : 0,
    brokenCount: Array.isArray(graph.brokenLinks) ? graph.brokenLinks.length : 0,
    deepPageCount: Array.isArray(graph.deepPages) ? graph.deepPages.length : 0
  };
}

async function loadRankingSummary(
  context: PluginToolContext,
  snapshotEntries: Array<{ path: string; kind: "file" | "directory" | "symlink" | "other" }>
): Promise<WorkbenchSnapshot["rankingSummary"]> {
  const rankingFiles = snapshotEntries
    .filter((entry) => entry.kind === "file" && /(?:^|\/)rankings-[^/]+\.jsonl$/i.test(entry.path.replace(/\\/g, "/")))
    .map((entry) => entry.path)
    .sort((a, b) => b.localeCompare(a));

  const newestFile = rankingFiles[0];
  if (!newestFile) {
    return {
      rowCount: 0,
      totalClicks: 0,
      totalImpressions: 0
    };
  }

  context.signal.throwIfAborted();
  const rows = await readJsonl<RankingSnapshotRow>(context, newestFile);
  let rowCount = 0;
  let totalClicks = 0;
  let totalImpressions = 0;
  let latestPeriodEnd: string | undefined;

  for (const row of rows) {
    context.signal.throwIfAborted();
    if (!isRecord(row)) continue;
    rowCount += 1;
    if (typeof row.clicks === "number" && Number.isFinite(row.clicks)) {
      totalClicks += row.clicks;
    }
    if (typeof row.impressions === "number" && Number.isFinite(row.impressions)) {
      totalImpressions += row.impressions;
    }
    if (typeof row.periodEnd === "string" && row.periodEnd.trim()) {
      if (!latestPeriodEnd || row.periodEnd.localeCompare(latestPeriodEnd) > 0) {
        latestPeriodEnd = row.periodEnd;
      }
    }
  }

  return {
    rowCount,
    ...(latestPeriodEnd ? { latestPeriodEnd } : {}),
    totalClicks,
    totalImpressions
  };
}

async function buildWorkbenchArticles(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  metas: ArticleMeta[]
): Promise<WorkbenchArticleItem[]> {
  const items: WorkbenchArticleItem[] = [];

  for (let index = 0; index < metas.length; index += 1) {
    context.signal.throwIfAborted();
    const meta = metas[index]!;
    const draftPath = articleDraftPath(seoDir, meta.articleId);
    let draftExcerpt: string | undefined;

    if (index < MAX_EXCERPT_ARTICLES) {
      try {
        const rawDraft = await readTextIfExists(context, draftPath, MAX_EXCERPT_READ_BYTES);
        if (rawDraft !== undefined) {
          draftExcerpt = buildDraftExcerpt(rawDraft, MAX_EXCERPT_CHARS);
        }
      } catch (error) {
        if (context.signal.aborted) throw error;
      }
    }

    const adapterId = meta.schedule?.adapterId ?? meta.publish?.adapterId;
    items.push({
      articleId: meta.articleId,
      slug: meta.slug,
      title: meta.title,
      targetKeyword: meta.targetKeyword,
      canonicalUrl: meta.canonicalUrl,
      status: meta.status,
      contentHash: meta.contentHash,
      ...(meta.reviewApproval?.approvedContentHash
        ? { approvedContentHash: meta.reviewApproval.approvedContentHash }
        : {}),
      ...(meta.reviewApproval?.approvalExpiresAt ? { approvalExpiresAt: meta.reviewApproval.approvalExpiresAt } : {}),
      ...(meta.schedule?.publishAt ? { publishAt: meta.schedule.publishAt } : {}),
      ...(meta.schedule?.timezone ? { timezone: meta.schedule.timezone } : {}),
      ...(meta.schedule?.automationJobId ? { automationJobId: meta.schedule.automationJobId } : {}),
      ...(adapterId ? { adapterId } : {}),
      ...(meta.publish?.publishedUrl ? { publishedUrl: meta.publish.publishedUrl } : {}),
      updatedAt: meta.updatedAt,
      ...(meta.guardrails ? { guardrails: meta.guardrails } : {}),
      draftPath,
      ...(draftExcerpt !== undefined ? { draftExcerpt } : {}),
      ...(meta.publish?.uncertainty !== undefined ? { uncertainty: meta.publish.uncertainty } : {})
    });
  }

  return items;
}

function buildDraftExcerpt(rawDraft: string, maxChars: number): string {
  const { body } = parseFrontmatterDocument(rawDraft);
  const cleaned = normalizeLineEndings(body)
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?/g, "").trim())
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function collectUnconfirmedPublishes(
  metas: ArticleMeta[],
  receipts: PublishReceipt[]
): WorkbenchSnapshot["unconfirmedPublishes"] {
  const metaById = new Map<string, ArticleMeta>();
  for (const meta of metas) {
    metaById.set(meta.articleId, meta);
  }

  // Track the latest index of any settled receipt per releaseId.
  const latestSettledIndexByRelease = new Map<string, number>();
  for (let i = 0; i < receipts.length; i += 1) {
    const receipt = receipts[i]!;
    if (receipt.releaseId && SETTLED_PUBLISH_STATUSES.has(receipt.status)) {
      latestSettledIndexByRelease.set(receipt.releaseId, i);
    }
  }

  // Keep the latest unresolved publish_unconfirmed receipt per releaseId (or articleId).
  const unresolvedReceiptByKey = new Map<string, PublishReceipt>();
  for (let i = 0; i < receipts.length; i += 1) {
    const receipt = receipts[i]!;
    if (receipt.status !== "publish_unconfirmed") continue;
    const settledIdx = receipt.releaseId ? latestSettledIndexByRelease.get(receipt.releaseId) : undefined;
    if (settledIdx !== undefined && settledIdx > i) {
      continue;
    }
    const key = `${receipt.articleId}::${receipt.releaseId || "no-release"}`;
    unresolvedReceiptByKey.set(key, receipt);
  }

  const results = new Map<string, WorkbenchSnapshot["unconfirmedPublishes"][number]>();

  for (const meta of metas) {
    if (meta.status !== "publish_unconfirmed") continue;
    const releaseId = meta.publish?.releaseId;
    const key = `${meta.articleId}::${releaseId || "no-release"}`;
    const matchingReceipt = unresolvedReceiptByKey.get(key);
    const uncertainty = meta.publish?.uncertainty ?? matchingReceipt?.uncertainty;
    const idempotencyKey = meta.publish?.idempotencyKey ?? matchingReceipt?.idempotencyKey;
    const adapterId = meta.publish?.adapterId ?? meta.schedule?.adapterId ?? matchingReceipt?.adapterId;

    results.set(key, {
      articleId: meta.articleId,
      title: meta.title,
      ...(releaseId ? { releaseId } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(adapterId ? { adapterId } : {}),
      evidence:
        uncertainty?.evidence ??
        matchingReceipt?.errorMessage ??
        "发布执行未收到确认落盘回执，远端发布结果尚未核实。",
      remoteProbeHint:
        uncertainty?.remoteProbeHint ??
        "请核查远端目标仓库、PR 状态或部署平台记录，确认该次发布是否已生效。",
      nextAction:
        uncertainty?.nextAction ??
        "禁止盲目重试；请在会话中执行 publish_execute(action=reconcile_unconfirmed) 完成对账。",
      recordedAt: uncertainty?.recordedAt ?? matchingReceipt?.recordedAt ?? meta.updatedAt
    });
  }

  for (const [key, receipt] of unresolvedReceiptByKey.entries()) {
    if (results.has(key)) continue;
    const meta = metaById.get(receipt.articleId);
    const uncertainty = receipt.uncertainty;
    results.set(key, {
      articleId: receipt.articleId,
      title: meta?.title ?? receipt.articleId,
      ...(receipt.releaseId ? { releaseId: receipt.releaseId } : {}),
      ...(receipt.idempotencyKey ? { idempotencyKey: receipt.idempotencyKey } : {}),
      ...(receipt.adapterId ? { adapterId: receipt.adapterId } : {}),
      evidence:
        uncertainty?.evidence ??
        receipt.errorMessage ??
        "发布账本存在未落盘的 publish_unconfirmed 回执，尚无后续确认记录。",
      remoteProbeHint:
        uncertainty?.remoteProbeHint ??
        "请按 releaseId / idempotencyKey 核查远端目标状态后再执行对账。",
      nextAction:
        uncertainty?.nextAction ??
        "禁止盲目重试；请在会话中执行 publish_execute(action=reconcile_unconfirmed) 完成对账。",
      recordedAt: uncertainty?.recordedAt ?? receipt.recordedAt
    });
  }

  return [...results.values()].sort((a, b) => compareIsoDesc(a.recordedAt, b.recordedAt));
}

async function loadKeywordsSummary(
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<WorkbenchSnapshot["keywordsSummary"]> {
  const store = await safeReadJson(context, () =>
    readJsonIfExists<KeywordsStore>(context, seoPath(seoDir, "keywords.json"))
  );
  const clusters = Array.isArray(store?.clusters) ? store.clusters : [];
  let assignedCount = 0;
  let plannedCount = 0;
  let refreshNeededCount = 0;

  for (const cluster of clusters) {
    if (!isRecord(cluster)) continue;
    if (cluster.status === "assigned") assignedCount += 1;
    else if (cluster.status === "planned") plannedCount += 1;
    else if (cluster.status === "refresh_needed") refreshNeededCount += 1;
  }

  return {
    clusterCount: clusters.length,
    assignedCount,
    plannedCount,
    refreshNeededCount
  };
}

async function loadRedirectsSummary(
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<WorkbenchSnapshot["redirectsSummary"]> {
  const store = await safeReadJson(context, () =>
    readJsonIfExists<RedirectsStore>(context, seoPath(seoDir, "redirects.json"))
  );
  return {
    ruleCount: Array.isArray(store?.rules) ? store.rules.length : 0
  };
}

async function findLatestReportPath(
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<string | undefined> {
  const entries = await listEntriesIfExists(context, seoPath(seoDir, "reports"), {
    recursive: false,
    maxEntries: 100
  });
  const mdFiles = entries
    .filter((entry) => entry.kind === "file" && entry.path.toLowerCase().endsWith(".md"))
    .map((entry) => entry.path)
    .sort((a, b) => b.localeCompare(a));
  return mdFiles[0];
}

function compareIsoDesc(a: string | undefined, b: string | undefined): number {
  const left = typeof a === "string" ? a : "";
  const right = typeof b === "string" ? b : "";
  return right.localeCompare(left);
}
