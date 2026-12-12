import {
  parseToolResultPresentation,
  type PluginToolContext,
  type PluginToolResult,
  type ToolResultPresentation,
  type UiBlockAction,
  type UiBlockSection,
  type UiBlockTone
} from "@cotree/plugin-sdk";
import {
  SCHEMA_VERSION,
  dayKey,
  isRecord,
  nowIso,
  okResult
} from "./shared.js";
import {
  createRetainedJsonArtifact,
  listArticleMetas,
  listEntriesIfExists,
  loadSiteProfile,
  readIndexingReceipts,
  readJsonIfExists,
  readJsonl,
  readPublishReceipts,
  resolveEffectiveSettings,
  seoPath,
  writeJsonGuarded,
  writeTextGuarded
} from "./storage.js";
import type {
  ArticleMeta,
  ArticleStatus,
  AuditSummary,
  CalendarIndex,
  CrawlGraphSnapshot,
  CwvSnapshotRow,
  JsonObject,
  KeywordsStore,
  RankingSnapshotRow,
  RedirectsStore,
  SeoDirectoryName,
  SiteProfile
} from "./types.js";

export type SeoReportInput = {
  periodLabel?: string;
  saveReport?: boolean;
  includeDetails?: boolean;
};

type RuntimeAuditSnapshot = AuditSummary & {
  csrHydrationGap?: {
    csrOnlyDetected?: boolean;
    diagnosis?: string;
  };
};

type PriorityActionItem = {
  priority: "P0" | "P1" | "P2" | "P3";
  layer: "technical_health" | "content_pipeline" | "publishing_indexing" | "operations_search";
  title: string;
  detail: string;
  recommendedTool: string;
};

const EVIDENCE_DISCIPLINE_NOTICE =
  "Evidence separation contract: static/runtime audits, publish dispatch receipts, verified live releases, search engine indexing submissions, and observed search traffic/rankings are tracked as independent layers and never inferred from one another.";

const PRIORITY_RANK: Record<PriorityActionItem["priority"], number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

export async function runSeoReport(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as SeoReportInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const saveReport = input.saveReport !== false;
  const includeDetails = input.includeDetails !== false;
  const generatedAt = nowIso();
  const dateStamp = dayKey(generatedAt);
  const periodLabel =
    typeof input.periodLabel === "string" && input.periodLabel.trim()
      ? input.periodLabel.trim()
      : dateStamp;

  // Strictly sequential reads to honor maxConcurrentCapabilities <= 4
  const siteProfile = await loadSiteProfile(context, seoDir);
  const siteId = siteProfile?.siteId ?? settings.siteId ?? "default-site";

  context.signal.throwIfAborted();
  const { latestStaticAudit, latestRuntimeAudit } = await loadLatestAudits(context, seoDir);

  context.signal.throwIfAborted();
  const { cwvSnapshots, crawlGraph, rankingRows } = await loadSnapshots(context, seoDir);

  context.signal.throwIfAborted();
  const articles = await listArticleMetas(context, seoDir);
  const calendar = await readJsonIfExists<CalendarIndex>(context, seoPath(seoDir, "calendar.json"));

  context.signal.throwIfAborted();
  const publishReceipts = await readPublishReceipts(context, seoDir);
  const indexingReceipts = await readIndexingReceipts(context, seoDir);

  context.signal.throwIfAborted();
  const keywordsStore = await readJsonIfExists<KeywordsStore>(context, seoPath(seoDir, "keywords.json"));
  const redirectsStore = await readJsonIfExists<RedirectsStore>(context, seoPath(seoDir, "redirects.json"));

  // Layer 1: Technical Health
  const latestCwv = cwvSnapshots.length > 0 ? cwvSnapshots[cwvSnapshots.length - 1] : undefined;
  const csrOnlyDetected =
    latestRuntimeAudit?.csrHydrationGap && typeof latestRuntimeAudit.csrHydrationGap.csrOnlyDetected === "boolean"
      ? latestRuntimeAudit.csrHydrationGap.csrOnlyDetected
      : null;

  const technicalHealth = {
    siteProfileConfigured: Boolean(siteProfile),
    ...(siteProfile
      ? {
          framework: siteProfile.stack.framework,
          ssrCapability: siteProfile.stack.ssrCapability,
          primaryDomain: siteProfile.primaryDomain ?? null
        }
      : { framework: null, ssrCapability: null, primaryDomain: settings.primaryDomain ?? null }),
    staticAudit: latestStaticAudit
      ? {
          observed: true,
          auditId: latestStaticAudit.auditId,
          createdAt: latestStaticAudit.createdAt,
          score: latestStaticAudit.score,
          counts: latestStaticAudit.counts,
          scannedFiles: latestStaticAudit.scannedFiles ?? null,
          ...(includeDetails
            ? {
                topIssues: latestStaticAudit.issues.slice(0, 10).map((i) => ({
                  id: i.id,
                  severity: i.severity,
                  rule: i.rule,
                  ...(i.file ? { file: i.file } : {}),
                  evidence: i.evidence
                }))
              }
            : {})
        }
      : { observed: false, status: "not_observed" as const },
    runtimeAudit: latestRuntimeAudit
      ? {
          observed: true,
          auditId: latestRuntimeAudit.auditId,
          createdAt: latestRuntimeAudit.createdAt,
          score: latestRuntimeAudit.score,
          counts: latestRuntimeAudit.counts,
          url: latestRuntimeAudit.url ?? null,
          csrOnlyDetected,
          ...(includeDetails
            ? {
                topIssues: latestRuntimeAudit.issues.slice(0, 10).map((i) => ({
                  id: i.id,
                  severity: i.severity,
                  rule: i.rule,
                  evidence: i.evidence
                }))
              }
            : {})
        }
      : { observed: false, status: "not_observed" as const },
    cwv: latestCwv
      ? {
          observed: true,
          snapshotCount: cwvSnapshots.length,
          latest: latestCwv
        }
      : { observed: false, status: "not_observed" as const, snapshotCount: 0 }
  };

  // Layer 2: Content Pipeline & Governance
  const countsByStatus: Partial<Record<ArticleStatus, number>> = {};
  for (const article of articles) {
    countsByStatus[article.status] = (countsByStatus[article.status] ?? 0) + 1;
  }
  const upcomingScheduled = articles
    .filter((a) => a.status === "scheduled")
    .sort((a, b) => (a.schedule?.publishAt ?? "").localeCompare(b.schedule?.publishAt ?? ""))
    .map((a) => ({
      articleId: a.articleId,
      title: a.title,
      slug: a.slug,
      publishAt: a.schedule?.publishAt ?? null,
      timezone: a.schedule?.timezone ?? null,
      adapterId: a.schedule?.adapterId ?? null
    }));

  const needsRefreshArticles = articles
    .filter((a) => a.status === "needs_refresh")
    .map((a) => ({
      articleId: a.articleId,
      title: a.title,
      canonicalUrl: a.publish.publishedUrl ?? a.canonicalUrl,
      updatedAt: a.updatedAt
    }));

  const pendingReviewArticles = articles
    .filter((a) => a.status === "pending_review")
    .map((a) => ({
      articleId: a.articleId,
      title: a.title,
      contentHash: a.contentHash,
      updatedAt: a.updatedAt
    }));

  const contentPipeline = {
    totalArticles: articles.length,
    calendarEntryCount: calendar?.entries.length ?? 0,
    countsByStatus,
    upcomingScheduledCount: upcomingScheduled.length,
    needsRefreshCount: needsRefreshArticles.length,
    pendingReviewCount: pendingReviewArticles.length,
    ...(includeDetails ? { upcomingScheduled, needsRefreshArticles, pendingReviewArticles } : {})
  };

  // Layer 3: Publishing & Indexing Ledger
  const confirmedPublished = articles.filter((a) => a.status === "published" || a.status === "indexing_submitted");
  const pendingVerify = articles.filter((a) => a.status === "published_pending_verify");
  const unconfirmedPublishes = articles
    .filter((a) => a.status === "publish_unconfirmed")
    .map((a) => ({
      articleId: a.articleId,
      title: a.title,
      releaseId: a.publish.releaseId ?? null,
      idempotencyKey: a.publish.idempotencyKey ?? null,
      adapterId: a.publish.adapterId ?? null,
      evidence: a.publish.uncertainty?.evidence ?? "Publish dispatch did not settle cleanly.",
      remoteProbeHint:
        a.publish.uncertainty?.remoteProbeHint ?? "Inspect remote repository/CMS before reconciling.",
      nextAction:
        a.publish.uncertainty?.nextAction ??
        "Perform a read-only remote probe, then run publish_execute(action='reconcile_unconfirmed')."
    }));

  const indexingByChannel: Record<string, number> = {};
  const indexingByStatus: Record<string, number> = {};
  for (const rec of indexingReceipts) {
    indexingByChannel[rec.channel] = (indexingByChannel[rec.channel] ?? 0) + 1;
    indexingByStatus[rec.status] = (indexingByStatus[rec.status] ?? 0) + 1;
  }

  const publishingAndIndexingLedger = {
    confirmedPublishedCount: confirmedPublished.length,
    pendingVerifyCount: pendingVerify.length,
    unconfirmedPublishCount: unconfirmedPublishes.length,
    unconfirmedPublishes,
    publishReceiptCount: publishReceipts.length,
    indexingReceiptCount: indexingReceipts.length,
    indexingByChannel,
    indexingByStatus,
    ...(includeDetails
      ? {
          recentPublishReceipts: publishReceipts.slice(-10).reverse().map((r) => ({
            receiptId: r.receiptId,
            articleId: r.articleId,
            status: r.status,
            recordedAt: r.recordedAt,
            executionSettled: r.executionSettled
          })),
          recentIndexingReceipts: indexingReceipts.slice(-10).reverse().map((r) => ({
            receiptId: r.receiptId,
            channel: r.channel,
            status: r.status,
            urlCount: r.urls.length,
            recordedAt: r.recordedAt
          }))
        }
      : {}),
    semanticsNotice:
      "Publish dispatch receipts, live release verification, and indexing channel receipts prove separate steps and do not certify search engine crawling or organic ranking."
  };

  // Layer 4: Operations & Observed Search Performance
  const keywordCountsByStatus: Record<string, number> = {
    planned: 0,
    assigned: 0,
    published: 0,
    refresh_needed: 0
  };
  if (keywordsStore?.clusters) {
    for (const c of keywordsStore.clusters) {
      keywordCountsByStatus[c.status] = (keywordCountsByStatus[c.status] ?? 0) + 1;
    }
  }

  const redirectCountsByStatusCode: Record<string, number> = { "301": 0, "302": 0, "307": 0, "308": 0, "410": 0 };
  if (redirectsStore?.rules) {
    for (const r of redirectsStore.rules) {
      const k = String(r.statusCode);
      redirectCountsByStatusCode[k] = (redirectCountsByStatusCode[k] ?? 0) + 1;
    }
  }

  const searchPerformance = summarizeRankings(rankingRows, includeDetails);

  const operationsAndSearchPerformance = {
    keywords: keywordsStore
      ? {
          observed: true,
          clusterCount: keywordsStore.clusters.length,
          byStatus: keywordCountsByStatus,
          updatedAt: keywordsStore.updatedAt
        }
      : { observed: false, status: "not_observed" as const, clusterCount: 0 },
    redirects: redirectsStore
      ? {
          observed: true,
          ruleCount: redirectsStore.rules.length,
          countsByStatusCode: redirectCountsByStatusCode,
          updatedAt: redirectsStore.updatedAt
        }
      : { observed: false, status: "not_observed" as const, ruleCount: 0 },
    crawlGraph: crawlGraph
      ? {
          observed: true,
          generatedAt: crawlGraph.generatedAt,
          nodeCount: crawlGraph.nodeCount,
          edgeCount: crawlGraph.edgeCount,
          orphanCount: crawlGraph.orphanPages.length,
          brokenCount: crawlGraph.brokenLinks.length,
          deepPageCount: crawlGraph.deepPages.length,
          nonCrawlableCount: crawlGraph.nonCrawlableLinks.length
        }
      : { observed: false, status: "not_observed" as const },
    searchPerformance
  };

  // Assemble prioritized action items
  const actionItems = buildActionItems({
    siteProfile,
    latestStaticAudit,
    latestRuntimeAudit,
    csrOnlyDetected,
    unconfirmedPublishes,
    pendingVerify,
    needsRefreshArticles,
    pendingReviewArticles,
    crawlGraph,
    searchPerformanceObserved: searchPerformance.observed
  });

  const reportPayload = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt,
    periodLabel,
    siteId,
    evidenceDiscipline: EVIDENCE_DISCIPLINE_NOTICE,
    layers: {
      technicalHealth,
      contentPipeline,
      publishingAndIndexingLedger,
      operationsAndSearchPerformance
    },
    actionItems
  };

  let markdownReportPath: string | undefined;
  let jsonReportPath: string | undefined;
  if (saveReport) {
    markdownReportPath = seoPath(seoDir, "reports", `${dateStamp}.md`);
    jsonReportPath = seoPath(seoDir, "reports", `${dateStamp}.json`);
    await writeJsonGuarded(context, jsonReportPath, reportPayload);
    await writeTextGuarded(context, markdownReportPath, formatMarkdownReport(reportPayload));
  }

  const p0Count = actionItems.filter((a) => a.priority === "P0").length;
  const p1Count = actionItems.filter((a) => a.priority === "P1").length;
  const summary = `SEO health report (${periodLabel}): static=${latestStaticAudit ? `${latestStaticAudit.score}/100` : "not_observed"}, runtime=${latestRuntimeAudit ? `${latestRuntimeAudit.score}/100` : "not_observed"}, published=${confirmedPublished.length}, unconfirmed=${unconfirmedPublishes.length}, searchClicks=${searchPerformance.observed ? searchPerformance.totalClicks : "not_observed"}, actions=${actionItems.length} (P0:${p0Count}, P1:${p1Count}).`;

  const artifactRef = await createRetainedJsonArtifact(context, reportPayload, summary);

  // Build UiBlockDocument presentation
  const hasCriticalAlert = unconfirmedPublishes.length > 0 || p0Count > 0;
  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: `SEO Health Overview (${periodLabel})`,
      items: [
        {
          label: "Static Audit",
          value: latestStaticAudit ? `${latestStaticAudit.score}/100` : "Not observed",
          ...(latestStaticAudit
            ? { delta: `P0:${latestStaticAudit.counts.P0} P1:${latestStaticAudit.counts.P1}`, deltaTone: latestStaticAudit.counts.P0 > 0 ? "bad" : latestStaticAudit.counts.P1 > 0 ? "warn" : "ok" }
            : {})
        },
        {
          label: "Runtime Audit",
          value: latestRuntimeAudit ? `${latestRuntimeAudit.score}/100` : "Not observed",
          ...(csrOnlyDetected === true ? { delta: "CSR-only gap", deltaTone: "bad" } : {})
        },
        {
          label: "Confirmed Published",
          value: String(confirmedPublished.length),
          hint: `Pending verify: ${pendingVerify.length}`
        },
        {
          label: "Unconfirmed Publishes",
          value: String(unconfirmedPublishes.length),
          deltaTone: unconfirmedPublishes.length > 0 ? "bad" : "ok"
        },
        {
          label: "Link Graph Issues",
          value: crawlGraph ? `${crawlGraph.brokenLinks.length} broken / ${crawlGraph.orphanPages.length} orphan` : "Not observed",
          deltaTone: crawlGraph && crawlGraph.brokenLinks.length > 0 ? "bad" : crawlGraph && crawlGraph.orphanPages.length > 0 ? "warn" : "neutral"
        },
        {
          label: "Search Clicks",
          value: searchPerformance.observed ? String(searchPerformance.totalClicks) : "Not observed",
          ...(searchPerformance.observed && searchPerformance.clickDeltaPct !== null
            ? {
                delta: `${searchPerformance.clickDeltaPct >= 0 ? "+" : ""}${searchPerformance.clickDeltaPct}%`,
                deltaTone: searchPerformance.clickDeltaPct < -15 ? "bad" : searchPerformance.clickDeltaPct < 0 ? "warn" : "ok"
              }
            : {})
        }
      ]
    },
    {
      type: "callout",
      tone: hasCriticalAlert ? "bad" : p1Count > 0 ? "warn" : "info",
      title: hasCriticalAlert
        ? "Critical Items Require Immediate Attention"
        : "4-Layer Evidence Separation Summary",
      body: hasCriticalAlert
        ? `${unconfirmedPublishes.length > 0 ? `${unconfirmedPublishes.length} publish_unconfirmed article(s) require remote read-only probe + reconciliation before any retry. ` : ""}${p0Count > 0 ? `${p0Count} P0 priority action(s) flagged. ` : ""}${EVIDENCE_DISCIPLINE_NOTICE}`
        : EVIDENCE_DISCIPLINE_NOTICE,
      ...(hasCriticalAlert
        ? {
            bullets: actionItems
              .filter((a) => a.priority === "P0")
              .slice(0, 8)
              .map((a) => truncate(`[P0] ${a.title}: ${a.detail}`, 290))
          }
        : {})
    }
  ];

  if (actionItems.length > 0) {
    sections.push({
      type: "table",
      title: "Prioritized Action Items",
      searchable: true,
      sortable: true,
      columns: [
        { key: "priority", label: "Priority" },
        { key: "layer", label: "Evidence Layer" },
        { key: "title", label: "Action" },
        { key: "detail", label: "Detail" },
        { key: "recommendedTool", label: "Tool" }
      ],
      rows: actionItems.slice(0, 200).map((item) => ({
        priority: item.priority,
        layer: item.layer,
        title: item.title,
        detail: item.detail,
        recommendedTool: item.recommendedTool
      }))
    });
  }

  const actions: UiBlockAction[] = [];
  if (markdownReportPath) {
    actions.push({ kind: "open_file", label: "Open Report (.md)", path: markdownReportPath });
  }
  if (jsonReportPath) {
    actions.push({ kind: "open_file", label: "Open Report (.json)", path: jsonReportPath });
  }
  if (unconfirmedPublishes.length > 0) {
    actions.push({
      kind: "prefill_prompt",
      label: "Reconcile Unconfirmed Publish",
      prompt: `Probe remote status for publish_unconfirmed article '${unconfirmedPublishes[0]!.articleId}' and reconcile via PluginCoTreeSeoPublishExecute(action='reconcile_unconfirmed').`
    });
  } else if (needsRefreshArticles.length > 0) {
    actions.push({
      kind: "prefill_prompt",
      label: "Refresh Decaying Articles",
      prompt: `Review articles in needs_refresh status (${needsRefreshArticles.map((a) => a.articleId).slice(0, 5).join(", ")}) and prepare updates with PluginCoTreeSeoArticleManage.`
    });
  } else {
    actions.push({
      kind: "prefill_prompt",
      label: "Run Decay Detection",
      prompt: "Run PluginCoTreeSeoTrackMetrics with action='detect_decay' to check search trends and striking-distance opportunities."
    });
  }

  const presentation = buildPresentation({
    title: `SEO Health Report · ${periodLabel}`,
    summary,
    badgeLabel: p0Count > 0 ? `${p0Count} P0 alerts` : p1Count > 0 ? `${p1Count} P1 items` : "Healthy",
    badgeTone: p0Count > 0 ? "bad" : p1Count > 0 ? "warn" : "ok",
    sections,
    actions
  });

  return okResult(
    {
      ...reportPayload,
      ...(markdownReportPath ? { markdownReportPath } : {}),
      ...(jsonReportPath ? { jsonReportPath } : {}),
      ...(artifactRef ? { artifactRef } : {})
    } as unknown as JsonObject,
    summary,
    {
      ...(artifactRef ? { artifacts: [artifactRef] } : {}),
      ...(presentation ? { presentation } : {})
    }
  );
}

async function loadLatestAudits(
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<{
  latestStaticAudit: AuditSummary | undefined;
  latestRuntimeAudit: RuntimeAuditSnapshot | undefined;
}> {
  const entries = await listEntriesIfExists(context, seoPath(seoDir, "audits"), {
    recursive: true,
    maxEntries: 500
  });

  const staticPaths = entries
    .filter((e) => e.kind === "file" && e.path.endsWith("/summary.json"))
    .map((e) => e.path)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, 5);

  const runtimePaths = entries
    .filter((e) => e.kind === "file" && e.path.endsWith("/runtime-summary.json"))
    .map((e) => e.path)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, 5);

  let latestStaticAudit: AuditSummary | undefined;
  for (const path of staticPaths) {
    context.signal.throwIfAborted();
    const parsed = await readJsonIfExists<AuditSummary>(context, path);
    if (parsed && parsed.kind === "static") {
      if (!latestStaticAudit || parsed.createdAt > latestStaticAudit.createdAt) {
        latestStaticAudit = parsed;
      }
    }
  }

  let latestRuntimeAudit: RuntimeAuditSnapshot | undefined;
  for (const path of runtimePaths) {
    context.signal.throwIfAborted();
    const parsed = await readJsonIfExists<RuntimeAuditSnapshot>(context, path);
    if (parsed && parsed.kind === "runtime") {
      if (!latestRuntimeAudit || parsed.createdAt > latestRuntimeAudit.createdAt) {
        latestRuntimeAudit = parsed;
      }
    }
  }

  return { latestStaticAudit, latestRuntimeAudit };
}

async function loadSnapshots(
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<{
  cwvSnapshots: CwvSnapshotRow[];
  crawlGraph: CrawlGraphSnapshot | undefined;
  rankingRows: RankingSnapshotRow[];
}> {
  const entries = await listEntriesIfExists(context, seoPath(seoDir, "snapshots"), {
    recursive: false,
    maxEntries: 200
  });

  const cwvFiles = entries
    .filter((e) => e.kind === "file" && /(?:^|\/)cwv-\d{4}-\d{2}\.jsonl$/i.test(e.path))
    .map((e) => e.path)
    .sort((a, b) => a.localeCompare(b));

  const cwvSnapshots: CwvSnapshotRow[] = [];
  for (const file of cwvFiles) {
    context.signal.throwIfAborted();
    const rows = await readJsonl<CwvSnapshotRow>(context, file);
    cwvSnapshots.push(...rows);
  }
  cwvSnapshots.sort((a, b) => (a.recordedAt ?? "").localeCompare(b.recordedAt ?? ""));

  const hasCrawlGraph = entries.some((e) => e.kind === "file" && /(?:^|\/)crawl-graph\.json$/i.test(e.path));
  const crawlGraph = hasCrawlGraph
    ? await readJsonIfExists<CrawlGraphSnapshot>(context, seoPath(seoDir, "snapshots", "crawl-graph.json"))
    : undefined;

  const rankingFiles = entries
    .filter((e) => e.kind === "file" && /(?:^|\/)rankings-\d{4}-\d{2}\.jsonl$/i.test(e.path))
    .map((e) => e.path)
    .sort((a, b) => a.localeCompare(b));

  const rankingRows: RankingSnapshotRow[] = [];
  for (const file of rankingFiles) {
    context.signal.throwIfAborted();
    const rows = await readJsonl<RankingSnapshotRow>(context, file);
    rankingRows.push(...rows);
  }

  return { cwvSnapshots, crawlGraph, rankingRows };
}

function summarizeRankings(rows: RankingSnapshotRow[], includeDetails: boolean) {
  const byPeriod = new Map<string, { periodStart: string; periodEnd: string; dedup: Map<string, RankingSnapshotRow> }>();
  for (const row of rows) {
    if (!row || typeof row.page !== "string" || typeof row.query !== "string" || typeof row.periodEnd !== "string") {
      continue;
    }
    const key = `${row.periodStart}..${row.periodEnd}`;
    let bucket = byPeriod.get(key);
    if (!bucket) {
      bucket = { periodStart: row.periodStart, periodEnd: row.periodEnd, dedup: new Map() };
      byPeriod.set(key, bucket);
    }
    const rk = `${row.page.toLowerCase()}::${row.query.toLowerCase()}`;
    const prev = bucket.dedup.get(rk);
    if (!prev || row.recordedAt >= prev.recordedAt) {
      bucket.dedup.set(rk, row);
    }
  }

  const periods = [...byPeriod.values()]
    .map((b) => ({ periodStart: b.periodStart, periodEnd: b.periodEnd, rows: [...b.dedup.values()] }))
    .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd) || a.periodStart.localeCompare(b.periodStart));

  if (periods.length === 0) {
    return {
      observed: false as const,
      status: "not_observed" as const,
      periodCount: 0,
      note: "No GSC or imported ranking snapshots recorded yet; search clicks/impressions/positions are not observed."
    };
  }

  const latest = periods[periods.length - 1]!;
  const previous = periods.length >= 2 ? periods[periods.length - 2] : undefined;
  const latestTotals = sumRankingRows(latest.rows);
  const previousTotals = previous ? sumRankingRows(previous.rows) : undefined;
  const clickDeltaPct =
    previousTotals && previousTotals.totalClicks > 0
      ? Number((((latestTotals.totalClicks - previousTotals.totalClicks) / previousTotals.totalClicks) * 100).toFixed(1))
      : null;

  const pageClicks = new Map<string, { page: string; clicks: number; impressions: number }>();
  for (const row of latest.rows) {
    const cur = pageClicks.get(row.page) ?? { page: row.page, clicks: 0, impressions: 0 };
    cur.clicks += row.clicks;
    cur.impressions += row.impressions;
    pageClicks.set(row.page, cur);
  }
  const topPages = [...pageClicks.values()]
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
    .slice(0, 10);

  return {
    observed: true as const,
    status: "observed" as const,
    periodCount: periods.length,
    latestPeriod: { periodStart: latest.periodStart, periodEnd: latest.periodEnd },
    ...(previous ? { previousPeriod: { periodStart: previous.periodStart, periodEnd: previous.periodEnd } } : {}),
    totalClicks: latestTotals.totalClicks,
    totalImpressions: latestTotals.totalImpressions,
    avgCtr: latestTotals.avgCtr,
    avgPosition: latestTotals.avgPosition,
    clickDeltaPct,
    ...(includeDetails ? { topPages } : {}),
    note: previous
      ? `Observed ${periods.length} ranking period(s); click delta compares ${previous.periodEnd} vs ${latest.periodEnd}.`
      : "Only 1 observed ranking period exists; delta requires a second period snapshot."
  };
}

function sumRankingRows(rows: RankingSnapshotRow[]): {
  totalClicks: number;
  totalImpressions: number;
  avgCtr: number | null;
  avgPosition: number | null;
} {
  if (rows.length === 0) return { totalClicks: 0, totalImpressions: 0, avgCtr: null, avgPosition: null };
  let totalClicks = 0;
  let totalImpressions = 0;
  let weightedPos = 0;
  let posSum = 0;
  for (const r of rows) {
    totalClicks += r.clicks;
    totalImpressions += r.impressions;
    weightedPos += r.position * r.impressions;
    posSum += r.position;
  }
  return {
    totalClicks,
    totalImpressions,
    avgCtr: totalImpressions > 0 ? Number((totalClicks / totalImpressions).toFixed(4)) : null,
    avgPosition:
      totalImpressions > 0
        ? Number((weightedPos / totalImpressions).toFixed(2))
        : Number((posSum / rows.length).toFixed(2))
  };
}

function buildActionItems(params: {
  siteProfile: SiteProfile | undefined;
  latestStaticAudit: AuditSummary | undefined;
  latestRuntimeAudit: RuntimeAuditSnapshot | undefined;
  csrOnlyDetected: boolean | null;
  unconfirmedPublishes: Array<{ articleId: string; title: string; evidence: string }>;
  pendingVerify: ArticleMeta[];
  needsRefreshArticles: Array<{ articleId: string; title: string }>;
  pendingReviewArticles: Array<{ articleId: string; title: string }>;
  crawlGraph: CrawlGraphSnapshot | undefined;
  searchPerformanceObserved: boolean;
}): PriorityActionItem[] {
  const items: PriorityActionItem[] = [];

  for (const unconfirmed of params.unconfirmedPublishes) {
    items.push({
      priority: "P0",
      layer: "publishing_indexing",
      title: `Reconcile unconfirmed publish: ${unconfirmed.articleId}`,
      detail: `${unconfirmed.title} — ${unconfirmed.evidence}. Perform read-only remote probe before retrying.`,
      recommendedTool: "PluginCoTreeSeoPublishExecute(action='reconcile_unconfirmed')"
    });
  }

  if (params.latestStaticAudit && params.latestStaticAudit.counts.P0 > 0) {
    items.push({
      priority: "P0",
      layer: "technical_health",
      title: `Fix ${params.latestStaticAudit.counts.P0} static P0 SEO blocker(s)`,
      detail: `Static audit ${params.latestStaticAudit.auditId} scored ${params.latestStaticAudit.score}/100 with P0 blockers.`,
      recommendedTool: "PluginCoTreeSeoAuditStatic"
    });
  }

  if (params.latestRuntimeAudit && params.latestRuntimeAudit.counts.P0 > 0) {
    items.push({
      priority: "P0",
      layer: "technical_health",
      title: `Fix ${params.latestRuntimeAudit.counts.P0} runtime P0 SEO blocker(s)`,
      detail: `Runtime audit ${params.latestRuntimeAudit.auditId} scored ${params.latestRuntimeAudit.score}/100.`,
      recommendedTool: "PluginCoTreeSeoAuditRuntime"
    });
  }

  if (params.csrOnlyDetected === true) {
    items.push({
      priority: "P0",
      layer: "technical_health",
      title: "Resolve CSR-only rendering gap",
      detail: "Initial raw HTML lacks substantive content or H1 compared to rendered DOM.",
      recommendedTool: "PluginCoTreeSeoAuditRuntime"
    });
  }

  if (params.latestStaticAudit && params.latestStaticAudit.counts.P1 > 0) {
    items.push({
      priority: "P1",
      layer: "technical_health",
      title: `Address ${params.latestStaticAudit.counts.P1} static P1 SEO issue(s)`,
      detail: `Audit ${params.latestStaticAudit.auditId} flagged crawlability/metadata issues.`,
      recommendedTool: "PluginCoTreeSeoAuditStatic"
    });
  }

  if (params.pendingVerify.length > 0) {
    items.push({
      priority: "P1",
      layer: "publishing_indexing",
      title: `Verify ${params.pendingVerify.length} pending live release(s)`,
      detail: `Articles awaiting live HTML/canonical/sitemap verification: ${params.pendingVerify.map((a) => a.articleId).slice(0, 5).join(", ")}.`,
      recommendedTool: "PluginCoTreeSeoVerifyRelease"
    });
  }

  if (params.crawlGraph && params.crawlGraph.brokenLinks.length > 0) {
    items.push({
      priority: "P1",
      layer: "operations_search",
      title: `Fix ${params.crawlGraph.brokenLinks.length} broken internal link(s)`,
      detail: `Crawl graph (${params.crawlGraph.generatedAt.slice(0, 10)}) detected internal links targeting missing routes or 410 pages.`,
      recommendedTool: "PluginCoTreeSeoLinksCheck"
    });
  }

  if (params.needsRefreshArticles.length > 0) {
    items.push({
      priority: "P2",
      layer: "content_pipeline",
      title: `Refresh ${params.needsRefreshArticles.length} decaying article(s)`,
      detail: `Articles marked needs_refresh: ${params.needsRefreshArticles.map((a) => a.articleId).slice(0, 5).join(", ")}.`,
      recommendedTool: "PluginCoTreeSeoArticleManage"
    });
  }

  if (params.pendingReviewArticles.length > 0) {
    items.push({
      priority: "P2",
      layer: "content_pipeline",
      title: `Review ${params.pendingReviewArticles.length} pending_review draft(s)`,
      detail: `Awaiting human approval: ${params.pendingReviewArticles.map((a) => a.articleId).slice(0, 5).join(", ")}.`,
      recommendedTool: "PluginCoTreeSeoApproveArticle"
    });
  }

  if (params.crawlGraph && params.crawlGraph.orphanPages.length > 0) {
    items.push({
      priority: "P2",
      layer: "operations_search",
      title: `Link ${params.crawlGraph.orphanPages.length} orphan page(s)`,
      detail: `Sample orphans: ${params.crawlGraph.orphanPages.slice(0, 5).join(", ")}.`,
      recommendedTool: "PluginCoTreeSeoPlanKeywords(action='suggest_internal_links')"
    });
  }

  if (params.crawlGraph && params.crawlGraph.deepPages.length > 0) {
    items.push({
      priority: "P2",
      layer: "operations_search",
      title: `Flatten ${params.crawlGraph.deepPages.length} deep page(s)`,
      detail: `Pages exceed recommended click depth from homePath (${params.crawlGraph.homePath}).`,
      recommendedTool: "PluginCoTreeSeoLinksCheck"
    });
  }

  if (!params.siteProfile) {
    items.push({
      priority: "P2",
      layer: "technical_health",
      title: "Initialize site SEO profile",
      detail: "site.json has not been generated yet.",
      recommendedTool: "PluginCoTreeSeoDetectSite"
    });
  }

  if (!params.latestStaticAudit) {
    items.push({
      priority: "P2",
      layer: "technical_health",
      title: "Run baseline static SEO audit",
      detail: "No static audit summary found under audits/*/summary.json.",
      recommendedTool: "PluginCoTreeSeoAuditStatic"
    });
  }

  if (!params.searchPerformanceObserved) {
    items.push({
      priority: "P3",
      layer: "operations_search",
      title: "Connect GSC or import ranking snapshot",
      detail: "Search clicks, impressions, and positions are not observed yet.",
      recommendedTool: "PluginCoTreeSeoTrackMetrics(action='sync_gsc' | 'import_snapshot')"
    });
  }

  items.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);
  return items;
}

function formatMarkdownReport(payload: {
  generatedAt: string;
  periodLabel: string;
  siteId: string;
  evidenceDiscipline: string;
  layers: {
    technicalHealth: Record<string, unknown>;
    contentPipeline: Record<string, unknown>;
    publishingAndIndexingLedger: Record<string, unknown>;
    operationsAndSearchPerformance: Record<string, unknown>;
  };
  actionItems: PriorityActionItem[];
}): string {
  const th = payload.layers.technicalHealth as {
    siteProfileConfigured: boolean;
    framework: string | null;
    ssrCapability: string | null;
    primaryDomain: string | null;
    staticAudit: { observed: boolean; auditId?: string; score?: number; counts?: Record<string, number> };
    runtimeAudit: { observed: boolean; auditId?: string; score?: number; counts?: Record<string, number>; csrOnlyDetected?: boolean | null };
    cwv: { observed: boolean; snapshotCount: number; latest?: CwvSnapshotRow };
  };
  const cp = payload.layers.contentPipeline as {
    totalArticles: number;
    countsByStatus: Record<string, number>;
    upcomingScheduledCount: number;
    needsRefreshCount: number;
    pendingReviewCount: number;
  };
  const pi = payload.layers.publishingAndIndexingLedger as {
    confirmedPublishedCount: number;
    pendingVerifyCount: number;
    unconfirmedPublishCount: number;
    unconfirmedPublishes: Array<{ articleId: string; title: string; evidence: string; nextAction: string }>;
    publishReceiptCount: number;
    indexingReceiptCount: number;
  };
  const os = payload.layers.operationsAndSearchPerformance as {
    keywords: { observed: boolean; clusterCount: number };
    redirects: { observed: boolean; ruleCount: number };
    crawlGraph: { observed: boolean; nodeCount?: number; orphanCount?: number; brokenCount?: number; deepPageCount?: number };
    searchPerformance: {
      observed: boolean;
      periodCount: number;
      totalClicks?: number;
      totalImpressions?: number;
      avgPosition?: number | null;
      clickDeltaPct?: number | null;
      note: string;
    };
  };

  const lines: string[] = [
    `# SEO Health & Operations Report (${payload.periodLabel})`,
    "",
    `- **Site ID**: ${payload.siteId}`,
    `- **Generated At**: ${payload.generatedAt}`,
    `- **Evidence Separation**: ${payload.evidenceDiscipline}`,
    "",
    "## 1. Technical Health",
    "",
    `- **Site Profile**: ${th.siteProfileConfigured ? `${th.framework ?? "configured"} (SSR: ${th.ssrCapability ?? "unclassified"}, domain: ${th.primaryDomain ?? "unset"})` : "Not observed (run detect_site)"}`,
    `- **Static Audit**: ${th.staticAudit.observed ? `score ${th.staticAudit.score}/100 (${th.staticAudit.auditId}, P0:${th.staticAudit.counts?.P0 ?? 0}, P1:${th.staticAudit.counts?.P1 ?? 0}, P2:${th.staticAudit.counts?.P2 ?? 0}, P3:${th.staticAudit.counts?.P3 ?? 0})` : "Not observed"}`,
    `- **Runtime Audit**: ${th.runtimeAudit.observed ? `score ${th.runtimeAudit.score}/100 (${th.runtimeAudit.auditId}, P0:${th.runtimeAudit.counts?.P0 ?? 0}, P1:${th.runtimeAudit.counts?.P1 ?? 0}, csrOnly=${String(th.runtimeAudit.csrOnlyDetected)})` : "Not observed"}`,
    `- **Core Web Vitals**: ${th.cwv.observed && th.cwv.latest ? `${th.cwv.snapshotCount} snapshot(s), latest ${th.cwv.latest.url} (${th.cwv.latest.strategy}): LCP=${th.cwv.latest.cwv.lcpMs ?? "n/a"}ms, INP=${th.cwv.latest.cwv.inpMs ?? "n/a"}ms, CLS=${th.cwv.latest.cwv.cls ?? "n/a"}` : "Not observed"}`,
    "",
    "## 2. Content Pipeline & Governance",
    "",
    `- **Total Articles**: ${cp.totalArticles}`,
    `- **Pending Human Review**: ${cp.pendingReviewCount}`,
    `- **Upcoming Scheduled**: ${cp.upcomingScheduledCount}`,
    `- **Needs Refresh**: ${cp.needsRefreshCount}`,
    `- **Counts by Status**: ${Object.entries(cp.countsByStatus).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
    "",
    "## 3. Publishing & Indexing Ledger",
    "",
    `- **Confirmed Published (verified)**: ${pi.confirmedPublishedCount}`,
    `- **Pending Live Verification**: ${pi.pendingVerifyCount}`,
    `- **Unconfirmed Publishes (reconciliation required)**: ${pi.unconfirmedPublishCount}`,
    `- **Publish Receipts**: ${pi.publishReceiptCount} | **Indexing Receipts**: ${pi.indexingReceiptCount}`,
    ""
  ];

  if (pi.unconfirmedPublishes.length > 0) {
    lines.push("### Unconfirmed Publishes Requiring Reconciliation", "");
    for (const u of pi.unconfirmedPublishes) {
      lines.push(`- **${u.articleId}** (${u.title}): ${u.evidence} — Next: ${u.nextAction}`);
    }
    lines.push("");
  }

  lines.push(
    "## 4. Operations & Observed Search Performance",
    "",
    `- **Keyword Clusters**: ${os.keywords.observed ? `${os.keywords.clusterCount} cluster(s)` : "Not observed"}`,
    `- **Redirect Rules**: ${os.redirects.observed ? `${os.redirects.ruleCount} rule(s)` : "Not observed"}`,
    `- **Internal Link Graph**: ${os.crawlGraph.observed ? `${os.crawlGraph.nodeCount} pages, ${os.crawlGraph.brokenCount} broken, ${os.crawlGraph.orphanCount} orphan, ${os.crawlGraph.deepPageCount} deep` : "Not observed"}`,
    `- **Observed Search Performance**: ${
      os.searchPerformance.observed
        ? `clicks=${os.searchPerformance.totalClicks}, impressions=${os.searchPerformance.totalImpressions}, avgPosition=${os.searchPerformance.avgPosition ?? "n/a"}${os.searchPerformance.clickDeltaPct !== null && os.searchPerformance.clickDeltaPct !== undefined ? `, clickDelta=${os.searchPerformance.clickDeltaPct}%` : ""} (${os.searchPerformance.periodCount} period(s))`
        : "Not observed"
    }`,
    `  - ${os.searchPerformance.note}`,
    "",
    "## Prioritized Action Items",
    ""
  );

  if (payload.actionItems.length === 0) {
    lines.push("No open action items.");
  } else {
    for (const item of payload.actionItems) {
      lines.push(`- **[${item.priority}] (${item.layer}) ${item.title}**: ${item.detail} (\`${item.recommendedTool}\`)`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function truncate(text: string, maxLength: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxLength - 1))}…`;
}

function buildPresentation(params: {
  title: string;
  summary: string;
  badgeLabel: string;
  badgeTone: UiBlockTone;
  sections: UiBlockSection[];
  actions?: UiBlockAction[];
}): ToolResultPresentation | undefined {
  const safeTitle = truncate(params.title, 160);
  const safeSummary = truncate(params.summary, 280);
  return parseToolResultPresentation({
    kind: "ui_block",
    title: safeTitle,
    summary: safeSummary,
    block: {
      version: 1,
      title: safeTitle,
      badge: { label: truncate(params.badgeLabel, 48), tone: params.badgeTone },
      sections: params.sections.slice(0, 24),
      ...(params.actions?.length ? { actions: params.actions.slice(0, 8) } : {})
    }
  });
}
