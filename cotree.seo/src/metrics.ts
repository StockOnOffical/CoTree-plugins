import {
  parseToolResultPresentation,
  type PluginNetworkResponse,
  type PluginToolContext,
  type PluginToolResult,
  type ToolResultPresentation,
  type UiBlockAction,
  type UiBlockChartSection,
  type UiBlockSection,
  type UiBlockTone
} from "@cotree/plugin-sdk";
import {
  SCHEMA_VERSION,
  SeoToolError,
  assertNoSecrets,
  buildExecutionUncertainty,
  dayKey,
  extractErrorCode,
  extractErrorMessage,
  isRecord,
  monthKey,
  normalizeLineEndings,
  nowIso,
  okResult,
  parseRetryAfterHeader
} from "./shared.js";
import {
  listArticleMetas,
  listEntriesIfExists,
  loadSiteProfile,
  readJsonl,
  readTextIfExists,
  rebuildCalendarIndex,
  resolveEffectiveSettings,
  saveArticleMeta,
  seoPath
} from "./storage.js";
import type {
  ArticleMeta,
  DecayFinding,
  JsonObject,
  RankingSnapshotRow,
  SeoDirectoryName,
  SiteProfile,
  StrikingDistanceOpportunity
} from "./types.js";

export type ImportMetricRowInput = {
  page: string;
  query: string;
  clicks: number | string;
  impressions: number | string;
  ctr?: number | string;
  position: number | string;
  periodStart?: string;
  periodEnd?: string;
};

export type TrackMetricsInput = {
  action: "sync_gsc" | "import_snapshot" | "detect_decay" | "summary";
  siteUrl?: string;
  startDate?: string;
  endDate?: string;
  rowLimit?: number;
  csvText?: string;
  rows?: ImportMetricRowInput[];
  periodStart?: string;
  periodEnd?: string;
  skipInvalidRows?: boolean;
  currentPeriodEnd?: string;
  previousPeriodEnd?: string;
  decayThresholdPct?: number;
  minBaselineClicks?: number;
  positionDropThreshold?: number;
  minImpressions?: number;
  markArticlesNeedsRefresh?: boolean;
};

const SEMANTICS_NOTICE =
  "Observed search performance metrics (clicks, impressions, CTR, position) are independent from publish execution receipts and indexing submission receipts.";

export async function runTrackMetrics(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as TrackMetricsInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);
  const siteId = siteProfile?.siteId ?? settings.siteId ?? "default-site";

  switch (input.action) {
    case "sync_gsc":
      return handleSyncGsc(input, context, seoDir, siteProfile);
    case "import_snapshot":
      return handleImportSnapshot(input, context, seoDir);
    case "detect_decay":
      return handleDetectDecay(input, context, seoDir, siteId, siteProfile);
    case "summary":
      return handleSummary(context, seoDir);
    default:
      throw new SeoToolError(
        "SEO_INVALID_ACTION",
        `Unsupported track_metrics action: ${String(input.action)}. Expected sync_gsc|import_snapshot|detect_decay|summary.`,
        { output: { execution: "not_started", executionSettled: true } }
      );
  }
}

async function handleSyncGsc(
  input: TrackMetricsInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  const siteUrl =
    (typeof input.siteUrl === "string" && input.siteUrl.trim()) ||
    siteProfile?.indexing.googleSearchConsole?.property ||
    siteProfile?.primaryDomain;
  if (!siteUrl) {
    throw new SeoToolError(
      "SEO_GSC_CONFIG_REQUIRED",
      "sync_gsc requires siteUrl (verified GSC property such as 'sc-domain:example.com' or 'https://example.com/') or primaryDomain in site.json.",
      {
        recoverable: true,
        remedy: "Pass siteUrl explicitly or configure indexing.googleSearchConsole.property in .seo/site.json.",
        output: { execution: "not_started", executionSettled: true }
      }
    );
  }

  const defaultEnd = dayKey();
  const endDate = input.endDate ? assertValidIsoDate(input.endDate, "endDate") : defaultEnd;
  const startDate = input.startDate
    ? assertValidIsoDate(input.startDate, "startDate")
    : shiftIsoDateDays(endDate, -28);
  if (startDate > endDate) {
    throw new SeoToolError(
      "SEO_METRICS_INVALID_INPUT",
      `startDate (${startDate}) must be on or before endDate (${endDate}).`,
      { output: { execution: "not_started", executionSettled: true } }
    );
  }
  const rowLimit = clampInt(input.rowLimit, 1, 1000, 250);
  const endpoint = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;

  context.signal.throwIfAborted();
  let response: PluginNetworkResponse;
  try {
    response = await context.credentials.fetch({
      url: endpoint,
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json"
      },
      body: JSON.stringify({
        startDate,
        endDate,
        dimensions: ["page", "query"],
        rowLimit
      }),
      secret: "SEO_GSC_OAUTH",
      authorization: { kind: "bearer" },
      timeoutMs: 25000
    });
  } catch (error) {
    const code = extractErrorCode(error);
    const message = extractErrorMessage(error);
    if (
      code === "PLUGIN_CREDENTIAL_NOT_FOUND" ||
      code === "PLUGIN_CREDENTIAL_UNAVAILABLE" ||
      code === "PLUGIN_SECRET_NOT_FOUND" ||
      code === "PLUGIN_SECRET_UNAVAILABLE" ||
      /secret|credential.*not found/i.test(message)
    ) {
      throw new SeoToolError(
        "SEO_GSC_AUTH_MISSING",
        `Google Search Console OAuth credential 'SEO_GSC_OAUTH' is not configured (${code}).`,
        {
          recoverable: true,
          remedy:
            "Store a Google Search Console OAuth bearer token under secret SEO_GSC_OAUTH in CoTree CredentialVault, or export Search Analytics CSV/JSON from GSC and import via track_metrics(action='import_snapshot').",
          output: { execution: "not_started", executionSettled: true, sourceErrorCode: code }
        }
      );
    }
    throw new SeoToolError(
      "SEO_GSC_UNAVAILABLE",
      `Google Search Console request failed (${code}): ${message}`,
      {
        recoverable: true,
        remedy: "Retry after network connectivity recovers, or import exported GSC data via import_snapshot.",
        uncertainty: buildExecutionUncertainty(
          /timeout/i.test(code) || /timeout/i.test(message) ? "timeout" : "transport_interrupted",
          "observation",
          `GSC Search Analytics POST to searchconsole.googleapis.com failed (${code}).`,
          "Retry sync_gsc when connectivity recovers or import a CSV snapshot.",
          code
        )
      }
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new SeoToolError(
      "SEO_GSC_AUTH_EXPIRED",
      `Google Search Console rejected authentication (HTTP ${response.status}). OAuth access tokens expire after ~1 hour or lack access to '${siteUrl}'.`,
      {
        recoverable: true,
        remedy:
          "Refresh the OAuth token stored in SEO_GSC_OAUTH and confirm property permissions in Google Search Console, or import an exported GSC CSV via import_snapshot.",
        output: {
          httpStatus: response.status,
          siteUrl,
          bodyPreview: response.body.slice(0, 400)
        }
      }
    );
  }

  if (response.status === 429) {
    const retryAfterSec = parseRetryAfterHeader(response.headers);
    throw new SeoToolError(
      "SEO_GSC_RATE_LIMITED",
      `Google Search Console API rate limited (HTTP 429)${retryAfterSec ? `; retry after ${retryAfterSec}s` : ""}.`,
      {
        recoverable: true,
        remedy: `Wait ${retryAfterSec ?? 60} seconds before retrying sync_gsc.`,
        output: { httpStatus: 429, ...(retryAfterSec ? { retryAfterSec } : {}) }
      }
    );
  }

  if (response.status >= 500) {
    throw new SeoToolError(
      "SEO_GSC_UNAVAILABLE",
      `Google Search Console API returned HTTP ${response.status}.`,
      {
        recoverable: true,
        remedy: "Retry sync_gsc later or import exported GSC CSV via import_snapshot.",
        uncertainty: buildExecutionUncertainty(
          "handler_failed",
          "observation",
          `GSC Search Analytics API returned HTTP ${response.status}.`,
          "Retry sync_gsc after upstream recovery."
        ),
        output: { httpStatus: response.status, bodyPreview: response.body.slice(0, 400) }
      }
    );
  }

  if (response.status < 200 || response.status >= 300) {
    throw new SeoToolError(
      "SEO_GSC_API_ERROR",
      `Google Search Console API returned HTTP ${response.status}.`,
      {
        recoverable: false,
        output: { httpStatus: response.status, bodyPreview: response.body.slice(0, 400) }
      }
    );
  }

  let parsedBody: Record<string, unknown>;
  try {
    const raw = JSON.parse(response.body) as unknown;
    if (!isRecord(raw)) throw new Error("Response root is not a JSON object.");
    parsedBody = raw;
  } catch (error) {
    throw new SeoToolError(
      "SEO_GSC_INVALID_RESPONSE",
      `Failed to parse GSC Search Analytics JSON response: ${extractErrorMessage(error)}`,
      {
        uncertainty: buildExecutionUncertainty(
          "external_result_invalid",
          "observation",
          "GSC Search Analytics returned non-JSON or unexpected payload.",
          "Inspect the property URL and retry sync_gsc."
        )
      }
    );
  }

  const rawRows = Array.isArray(parsedBody.rows) ? parsedBody.rows : [];
  const recordedAt = nowIso();
  const normalizedRows: RankingSnapshotRow[] = [];
  let skippedMalformed = 0;

  for (const item of rawRows) {
    if (!isRecord(item) || !Array.isArray(item.keys) || item.keys.length < 2) {
      skippedMalformed += 1;
      continue;
    }
    const page = typeof item.keys[0] === "string" ? item.keys[0].trim() : "";
    const query = typeof item.keys[1] === "string" ? item.keys[1].trim() : "";
    const clicks = parseStrictNonNegativeNumber(item.clicks);
    const impressions = parseStrictNonNegativeNumber(item.impressions);
    const position = parseStrictPositiveNumber(item.position);
    const rawCtr = parseStrictNonNegativeNumber(item.ctr);
    if (!page || !query || clicks === undefined || impressions === undefined || position === undefined) {
      skippedMalformed += 1;
      continue;
    }
    const ctr = rawCtr !== undefined ? rawCtr : impressions > 0 ? Number((clicks / impressions).toFixed(6)) : 0;
    normalizedRows.push({
      schemaVersion: SCHEMA_VERSION,
      recordedAt,
      source: "gsc_api",
      periodStart: startDate,
      periodEnd: endDate,
      page,
      query,
      clicks,
      impressions,
      ctr,
      position: Number(position.toFixed(2))
    });
  }

  const snapshotPath = seoPath(seoDir, "snapshots", `rankings-${monthKey(endDate)}.jsonl`);
  if (normalizedRows.length > 0) {
    await appendJsonlBatchGuarded(context, snapshotPath, normalizedRows);
  }

  const totals = computePeriodTotals(normalizedRows);
  const summary = `Synced ${normalizedRows.length} GSC ranking row(s) for ${siteUrl} (${startDate}..${endDate}): clicks=${totals.totalClicks}, impressions=${totals.totalImpressions}.`;

  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: `GSC Sync (${startDate} to ${endDate})`,
      items: [
        { label: "Synced Rows", value: String(normalizedRows.length) },
        { label: "Total Clicks", value: String(totals.totalClicks) },
        { label: "Impressions", value: String(totals.totalImpressions) },
        { label: "Avg Position", value: totals.avgPosition !== null ? String(totals.avgPosition) : "Not observed" }
      ]
    }
  ];

  const topPages = aggregateTopPages(normalizedRows).slice(0, 10);
  if (topPages.length > 0) {
    sections.push(buildTopPagesChart(topPages, "Top Synced Pages by Clicks"));
  }
  sections.push({
    type: "callout",
    tone: "info",
    title: "Evidence Separation Notice",
    body: SEMANTICS_NOTICE
  });

  const presentation = buildPresentation({
    title: "Google Search Console Sync",
    summary,
    badgeLabel: `${normalizedRows.length} rows`,
    badgeTone: normalizedRows.length > 0 ? "ok" : "neutral",
    sections,
    actions: [
      ...(normalizedRows.length > 0 ? [{ kind: "open_file" as const, label: "Open Snapshot", path: snapshotPath }] : []),
      {
        kind: "prefill_prompt",
        label: "Detect Content Decay",
        prompt: "Run PluginCoTreeSeoTrackMetrics with action='detect_decay' to compare periods and find striking-distance opportunities."
      }
    ]
  });

  return okResult(
    {
      action: "sync_gsc",
      siteUrl,
      periodStart: startDate,
      periodEnd: endDate,
      syncedCount: normalizedRows.length,
      skippedMalformed,
      snapshotWritten: normalizedRows.length > 0,
      ...(normalizedRows.length > 0 ? { snapshotPath } : {}),
      ...totals,
      semanticsNotice: SEMANTICS_NOTICE
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleImportSnapshot(
  input: TrackMetricsInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<PluginToolResult> {
  const hasCsv = typeof input.csvText === "string" && input.csvText.trim().length > 0;
  const hasRows = Array.isArray(input.rows) && input.rows.length > 0;
  if (!hasCsv && !hasRows) {
    throw new SeoToolError(
      "SEO_METRICS_INVALID_INPUT",
      "import_snapshot requires either non-empty 'csvText' or a non-empty 'rows' array.",
      { recoverable: true, output: { execution: "not_started", executionSettled: true } }
    );
  }

  const fallbackStart = input.periodStart ? assertValidIsoDate(input.periodStart, "periodStart") : undefined;
  const fallbackEnd = input.periodEnd ? assertValidIsoDate(input.periodEnd, "periodEnd") : undefined;
  if (fallbackStart && fallbackEnd && fallbackStart > fallbackEnd) {
    throw new SeoToolError(
      "SEO_METRICS_INVALID_INPUT",
      `periodStart (${fallbackStart}) must be on or before periodEnd (${fallbackEnd}).`,
      { output: { execution: "not_started", executionSettled: true } }
    );
  }

  const skipInvalid = input.skipInvalidRows === true;
  const recordedAt = nowIso();
  const validatedRows: RankingSnapshotRow[] = [];
  const skippedRows: Array<{ line: number; reason: string }> = [];

  if (hasCsv) {
    const parsedCsv = parseCsvRecords(input.csvText!);
    if (parsedCsv.length < 2) {
      throw new SeoToolError(
        "SEO_METRICS_INVALID_INPUT",
        "csvText must include a header row and at least one data row.",
        { recoverable: true, output: { execution: "not_started", executionSettled: true } }
      );
    }
    const headers = parsedCsv[0]!.map((h) => normalizeCsvHeader(h));
    const colIndex = {
      page: findHeaderIndex(headers, ["page", "url", "top pages", "landing page", "page url"]),
      query: findHeaderIndex(headers, ["query", "keyword", "top queries", "search query"]),
      clicks: findHeaderIndex(headers, ["clicks", "click"]),
      impressions: findHeaderIndex(headers, ["impressions", "impression"]),
      ctr: findHeaderIndex(headers, ["ctr"]),
      position: findHeaderIndex(headers, ["position", "avg position", "average position", "pos"]),
      periodStart: findHeaderIndex(headers, ["periodstart", "period start", "start date", "startdate"]),
      periodEnd: findHeaderIndex(headers, ["periodend", "period end", "end date", "enddate"])
    };

    const missingCols = (["page", "query", "clicks", "impressions", "position"] as const).filter(
      (key) => colIndex[key] === -1
    );
    if (missingCols.length > 0) {
      throw new SeoToolError(
        "SEO_METRICS_INVALID_INPUT",
        `CSV header is missing required column(s): ${missingCols.join(", ")}. Expected columns matching page/url, query/keyword, clicks, impressions, position.`,
        { recoverable: true, output: { execution: "not_started", executionSettled: true, missingCols } }
      );
    }

    for (let rowIdx = 1; rowIdx < parsedCsv.length; rowIdx += 1) {
      context.signal.throwIfAborted();
      const cells = parsedCsv[rowIdx]!;
      const lineNum = rowIdx + 1;
      const result = validateMetricRecord(
        {
          page: cells[colIndex.page] ?? "",
          query: cells[colIndex.query] ?? "",
          clicks: cells[colIndex.clicks] ?? "",
          impressions: cells[colIndex.impressions] ?? "",
          ...(colIndex.ctr !== -1 ? { ctr: cells[colIndex.ctr] } : {}),
          position: cells[colIndex.position] ?? "",
          ...(colIndex.periodStart !== -1 && cells[colIndex.periodStart]?.trim()
            ? { periodStart: cells[colIndex.periodStart] }
            : {}),
          ...(colIndex.periodEnd !== -1 && cells[colIndex.periodEnd]?.trim()
            ? { periodEnd: cells[colIndex.periodEnd] }
            : {})
        },
        fallbackStart,
        fallbackEnd,
        "csv_import",
        recordedAt
      );
      if (!result.ok) {
        if (skipInvalid) {
          skippedRows.push({ line: lineNum, reason: result.reason });
          continue;
        }
        throw new SeoToolError(
          "SEO_METRICS_INVALID_INPUT",
          `Invalid CSV row at line ${lineNum}: ${result.reason}`,
          { recoverable: true, output: { execution: "not_started", executionSettled: true, line: lineNum, reason: result.reason } }
        );
      }
      validatedRows.push(result.row);
    }
  } else if (hasRows) {
    for (let i = 0; i < input.rows!.length; i += 1) {
      context.signal.throwIfAborted();
      const rawRow = input.rows![i]!;
      const lineNum = i + 1;
      const result = validateMetricRecord(rawRow, fallbackStart, fallbackEnd, "json_import", recordedAt);
      if (!result.ok) {
        if (skipInvalid) {
          skippedRows.push({ line: lineNum, reason: result.reason });
          continue;
        }
        throw new SeoToolError(
          "SEO_METRICS_INVALID_INPUT",
          `Invalid row at index ${i}: ${result.reason}`,
          { recoverable: true, output: { execution: "not_started", executionSettled: true, index: i, reason: result.reason } }
        );
      }
      validatedRows.push(result.row);
    }
  }

  if (validatedRows.length === 0) {
    throw new SeoToolError(
      "SEO_METRICS_INVALID_INPUT",
      `No valid ranking rows to import (skipped ${skippedRows.length} invalid row(s)).`,
      { recoverable: true, output: { execution: "not_started", executionSettled: true, skippedRows } }
    );
  }

  // Group by monthKey(periodEnd) and batch-append sequentially
  const byMonth = new Map<string, RankingSnapshotRow[]>();
  for (const row of validatedRows) {
    const bucketKey = monthKey(row.periodEnd);
    const list = byMonth.get(bucketKey) ?? [];
    list.push(row);
    byMonth.set(bucketKey, list);
  }

  const snapshotPaths: string[] = [];
  for (const [ym, rows] of [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    context.signal.throwIfAborted();
    const targetPath = seoPath(seoDir, "snapshots", `rankings-${ym}.jsonl`);
    await appendJsonlBatchGuarded(context, targetPath, rows);
    snapshotPaths.push(targetPath);
  }

  const totals = computePeriodTotals(validatedRows);
  const periods = [...new Set(validatedRows.map((r) => `${r.periodStart}..${r.periodEnd}`))].sort();
  const summary = `Imported ${validatedRows.length} ranking row(s) (${hasCsv ? "CSV" : "JSON"})${skippedRows.length ? `, skipped ${skippedRows.length} invalid row(s)` : ""} into ${snapshotPaths.join(", ")}.`;

  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: "Ranking Snapshot Import",
      items: [
        { label: "Imported Rows", value: String(validatedRows.length) },
        { label: "Skipped Rows", value: String(skippedRows.length), deltaTone: skippedRows.length > 0 ? "warn" : "ok" },
        { label: "Total Clicks", value: String(totals.totalClicks) },
        { label: "Total Impressions", value: String(totals.totalImpressions) }
      ]
    }
  ];

  const topPages = aggregateTopPages(validatedRows).slice(0, 10);
  if (topPages.length > 0) {
    sections.push(buildTopPagesChart(topPages, "Imported Top Pages by Clicks"));
  }
  if (skippedRows.length > 0) {
    sections.push({
      type: "callout",
      tone: "warn",
      title: "Skipped Malformed Rows",
      body: `${skippedRows.length} malformed row(s) were skipped rather than fabricating zero values.`,
      bullets: skippedRows.slice(0, 8).map((s) => truncate(`Line ${s.line}: ${s.reason}`, 290))
    });
  } else {
    sections.push({
      type: "callout",
      tone: "info",
      title: "Evidence Separation Notice",
      body: SEMANTICS_NOTICE
    });
  }

  const presentation = buildPresentation({
    title: "Imported Search Ranking Snapshot",
    summary,
    badgeLabel: `${validatedRows.length} imported`,
    badgeTone: skippedRows.length > 0 ? "warn" : "ok",
    sections,
    actions: [
      ...(snapshotPaths[0] ? [{ kind: "open_file" as const, label: "Open Snapshot", path: snapshotPaths[0] }] : []),
      {
        kind: "prefill_prompt",
        label: "Detect Decay & Opportunities",
        prompt: "Run PluginCoTreeSeoTrackMetrics with action='detect_decay' to analyze click/position changes and striking-distance keywords."
      }
    ]
  });

  return okResult(
    {
      action: "import_snapshot",
      source: hasCsv ? "csv_import" : "json_import",
      importedCount: validatedRows.length,
      skippedCount: skippedRows.length,
      skippedRows,
      periods,
      snapshotPaths,
      ...totals,
      semanticsNotice: SEMANTICS_NOTICE
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleDetectDecay(
  input: TrackMetricsInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  const allRows = await loadAllRankingSnapshots(context, seoDir);
  const periods = groupRowsByPeriod(allRows);
  const minImpressions = clampNumber(input.minImpressions, 1, 1_000_000, 50);

  if (periods.length < 2) {
    const latest = periods[periods.length - 1];
    const strikingDistanceOpportunities = latest
      ? findStrikingDistanceOpportunities(latest.rows, minImpressions)
      : [];
    const reason = periods.length === 0 ? "no_ranking_snapshots" : "insufficient_periods";
    const summary =
      periods.length === 0
        ? "Cannot detect ranking decay: no ranking snapshots exist yet in snapshots/rankings-*.jsonl."
        : `Cannot detect ranking decay: only 1 period observed (${latest!.periodStart}..${latest!.periodEnd}); at least 2 distinct periods are required.`;

    const sections: UiBlockSection[] = [
      {
        type: "metrics",
        title: "Decay Detection Status",
        items: [
          { label: "Observed Periods", value: String(periods.length) },
          { label: "Required Periods", value: "2+" },
          { label: "Data Sufficient", value: "No" },
          { label: "Striking-Distance Ops", value: String(strikingDistanceOpportunities.length) }
        ]
      },
      {
        type: "callout",
        tone: "warn",
        title: "Insufficient Historical Periods",
        body:
          periods.length === 0
            ? `No ranking snapshots were found under ${seoPath(seoDir, "snapshots")}. Run sync_gsc or import_snapshot for at least two periods before running decay detection. ${SEMANTICS_NOTICE}`
            : `Only one ranking period (${latest!.periodStart} to ${latest!.periodEnd}) is recorded. Sync or import a second period to compare real click and position deltas without fabricating baseline zeros. ${SEMANTICS_NOTICE}`
      }
    ];

    if (strikingDistanceOpportunities.length > 0) {
      sections.push(buildStrikingDistanceTable(strikingDistanceOpportunities));
    }

    const presentation = buildPresentation({
      title: "Content Decay Detection",
      summary,
      badgeLabel: "Insufficient Data",
      badgeTone: "warn",
      sections,
      actions: [
        {
          kind: "prefill_prompt",
          label: "Import Ranking Snapshot",
          prompt: "Run PluginCoTreeSeoTrackMetrics with action='import_snapshot' or action='sync_gsc' to load ranking snapshots."
        }
      ]
    });

    return okResult(
      {
        action: "detect_decay",
        dataSufficient: false,
        reason,
        observedPeriodCount: periods.length,
        availablePeriods: periods.map((p) => ({ periodStart: p.periodStart, periodEnd: p.periodEnd, rowCount: p.rows.length })),
        decayFindings: [],
        strikingDistanceOpportunities,
        markedNeedsRefresh: [],
        semanticsNotice: SEMANTICS_NOTICE
      } as unknown as JsonObject,
      summary,
      { ...(presentation ? { presentation } : {}) }
    );
  }

  let currentIdx = periods.length - 1;
  if (input.currentPeriodEnd) {
    const targetEnd = assertValidIsoDate(input.currentPeriodEnd, "currentPeriodEnd");
    currentIdx = periods.findIndex((p) => p.periodEnd === targetEnd);
    if (currentIdx === -1) {
      throw new SeoToolError(
        "SEO_METRICS_PERIOD_NOT_FOUND",
        `No ranking snapshot period found with periodEnd=${targetEnd}.`,
        { recoverable: true, output: { execution: "not_started", executionSettled: true } }
      );
    }
  }

  let previousIdx = currentIdx - 1;
  if (input.previousPeriodEnd) {
    const prevEnd = assertValidIsoDate(input.previousPeriodEnd, "previousPeriodEnd");
    previousIdx = periods.findIndex((p) => p.periodEnd === prevEnd);
    if (previousIdx === -1) {
      throw new SeoToolError(
        "SEO_METRICS_PERIOD_NOT_FOUND",
        `No ranking snapshot period found with periodEnd=${prevEnd}.`,
        { recoverable: true, output: { execution: "not_started", executionSettled: true } }
      );
    }
  }
  if (previousIdx < 0 || previousIdx === currentIdx) {
    throw new SeoToolError(
      "SEO_METRICS_PERIOD_NOT_FOUND",
      "Could not resolve two distinct periods for decay comparison.",
      { recoverable: true, output: { execution: "not_started", executionSettled: true } }
    );
  }

  const currentPeriod = periods[currentIdx]!;
  const previousPeriod = periods[previousIdx]!;

  const decayThresholdPct = clampNumber(input.decayThresholdPct, 1, 100, 25);
  const minBaselineClicks = clampNumber(input.minBaselineClicks, 1, 1_000_000, 10);
  const positionDropThreshold = clampNumber(input.positionDropThreshold, 0.5, 100, 3.0);

  const prevByPage = aggregateByPage(previousPeriod.rows);
  const currByPage = aggregateByPage(currentPeriod.rows);
  const articles = await listArticleMetas(context, seoDir);

  const decayFindings: DecayFinding[] = [];
  for (const [pageKey, prevStats] of prevByPage.entries()) {
    const currStats = currByPage.get(pageKey);
    const currentClicks = currStats?.clicks ?? 0;
    const clickDeltaPct =
      prevStats.clicks > 0 ? Number((((currentClicks - prevStats.clicks) / prevStats.clicks) * 100).toFixed(1)) : 0;
    const previousPosition = prevStats.avgPosition;
    const currentPosition = currStats?.avgPosition ?? null;
    const positionDelta =
      previousPosition !== null && currentPosition !== null
        ? Number((currentPosition - previousPosition).toFixed(2))
        : null;

    const clickDecayed = prevStats.clicks >= minBaselineClicks && clickDeltaPct <= -decayThresholdPct;
    const positionDecayed = positionDelta !== null && positionDelta >= positionDropThreshold;

    if (!clickDecayed && !positionDecayed) continue;

    const severity: DecayFinding["severity"] =
      (prevStats.clicks >= minBaselineClicks && clickDeltaPct <= -40) ||
      (positionDelta !== null && positionDelta >= 5)
        ? "high"
        : "medium";

    const matchedArticle = matchArticleForPage(pageKey, articles, siteProfile?.primaryDomain);
    const recommendedAction = buildDecayRecommendation(
      prevStats.page,
      clickDeltaPct,
      positionDelta,
      matchedArticle?.articleId
    );

    decayFindings.push({
      page: prevStats.page,
      previousClicks: prevStats.clicks,
      currentClicks,
      clickDeltaPct,
      previousPosition,
      currentPosition,
      positionDelta,
      ...(matchedArticle ? { matchedArticleId: matchedArticle.articleId } : {}),
      severity,
      recommendedAction
    });
  }

  decayFindings.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "high" ? -1 : 1;
    return a.clickDeltaPct - b.clickDeltaPct;
  });

  const strikingDistanceOpportunities = findStrikingDistanceOpportunities(currentPeriod.rows, minImpressions);

  // Optionally mark matched published/indexing_submitted articles as needs_refresh
  const markedNeedsRefresh: string[] = [];
  if (input.markArticlesNeedsRefresh === true && decayFindings.length > 0) {
    const articleById = new Map(articles.map((a) => [a.articleId, a]));
    const updatedIds = new Set<string>();
    for (const finding of decayFindings) {
      context.signal.throwIfAborted();
      if (!finding.matchedArticleId || updatedIds.has(finding.matchedArticleId)) continue;
      const meta = articleById.get(finding.matchedArticleId);
      if (!meta) continue;
      if (meta.status === "published" || meta.status === "indexing_submitted") {
        meta.status = "needs_refresh";
        meta.updatedAt = nowIso();
        await saveArticleMeta(context, seoDir, meta);
        markedNeedsRefresh.push(meta.articleId);
        updatedIds.add(meta.articleId);
      }
    }
    if (markedNeedsRefresh.length > 0) {
      await rebuildCalendarIndex(context, seoDir, siteId);
    }
  }

  const prevTotals = computePeriodTotals(previousPeriod.rows);
  const currTotals = computePeriodTotals(currentPeriod.rows);
  const overallClickDeltaPct =
    prevTotals.totalClicks > 0
      ? Number((((currTotals.totalClicks - prevTotals.totalClicks) / prevTotals.totalClicks) * 100).toFixed(1))
      : null;

  const highCount = decayFindings.filter((f) => f.severity === "high").length;
  const summary = `Compared ${previousPeriod.periodStart}..${previousPeriod.periodEnd} vs ${currentPeriod.periodStart}..${currentPeriod.periodEnd}: ${decayFindings.length} decaying page(s) (high=${highCount}), ${strikingDistanceOpportunities.length} striking-distance opportunity(ies)${markedNeedsRefresh.length ? `, marked ${markedNeedsRefresh.length} article(s) needs_refresh` : ""}.`;

  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: `Period Comparison (${previousPeriod.periodEnd} vs ${currentPeriod.periodEnd})`,
      items: [
        {
          label: "Current Clicks",
          value: String(currTotals.totalClicks),
          ...(overallClickDeltaPct !== null
            ? {
                delta: `${overallClickDeltaPct >= 0 ? "+" : ""}${overallClickDeltaPct}%`,
                deltaTone: overallClickDeltaPct < -15 ? "bad" : overallClickDeltaPct < 0 ? "warn" : "ok"
              }
            : {})
        },
        { label: "Decaying Pages", value: String(decayFindings.length), deltaTone: highCount > 0 ? "bad" : decayFindings.length > 0 ? "warn" : "ok" },
        { label: "High Severity Decay", value: String(highCount), deltaTone: highCount > 0 ? "bad" : "ok" },
        { label: "Striking-Distance (5-20)", value: String(strikingDistanceOpportunities.length), deltaTone: "info" }
      ]
    }
  ];

  // Bar chart comparing previous vs current clicks for top decayed pages (or top current pages)
  const chartRows: UiBlockChartSection["data"] = (
    decayFindings.length > 0
      ? decayFindings.slice(0, 10).map((f) => ({
          page: shortenUrlLabel(f.page, 36),
          previousClicks: f.previousClicks,
          currentClicks: f.currentClicks
        }))
      : aggregateTopPages(currentPeriod.rows)
          .slice(0, 10)
          .map((p) => ({
            page: shortenUrlLabel(p.page, 36),
            previousClicks: prevByPage.get(normalizePageKey(p.page))?.clicks ?? 0,
            currentClicks: p.clicks
          }))
  );
  if (chartRows.length > 0) {
    sections.push({
      type: "chart",
      title: decayFindings.length > 0 ? "Decaying Pages: Previous vs Current Clicks" : "Top Pages: Previous vs Current Clicks",
      chartType: "bar",
      xKey: "page",
      series: [
        { key: "previousClicks", label: `Prior (${previousPeriod.periodEnd})`, color: "neutral" },
        { key: "currentClicks", label: `Current (${currentPeriod.periodEnd})`, color: decayFindings.length > 0 ? "rose" : "blue" }
      ],
      data: chartRows,
      showLegend: true
    });
  }

  if (decayFindings.length > 0) {
    sections.push({
      type: "table",
      title: "Content Decay Findings",
      searchable: true,
      sortable: true,
      columns: [
        { key: "severity", label: "Severity" },
        { key: "page", label: "Page" },
        { key: "previousClicks", label: "Prior Clicks", align: "right" },
        { key: "currentClicks", label: "Curr Clicks", align: "right" },
        { key: "clickDeltaPct", label: "Click Δ%", align: "right" },
        { key: "positionDelta", label: "Pos Δ", align: "right" },
        { key: "article", label: "Article" }
      ],
      rows: decayFindings.slice(0, 200).map((f) => ({
        severity: f.severity.toUpperCase(),
        page: f.page,
        previousClicks: f.previousClicks,
        currentClicks: f.currentClicks,
        clickDeltaPct: `${f.clickDeltaPct}%`,
        positionDelta: f.positionDelta !== null ? `${f.positionDelta > 0 ? "+" : ""}${f.positionDelta}` : "-",
        article: f.matchedArticleId ?? "-"
      }))
    });
  }

  if (strikingDistanceOpportunities.length > 0) {
    sections.push(buildStrikingDistanceTable(strikingDistanceOpportunities));
  }

  sections.push({
    type: "callout",
    tone: highCount > 0 ? "bad" : decayFindings.length > 0 ? "warn" : "ok",
    title: highCount > 0 ? "High-Severity Content Decay Detected" : "Observation Boundary",
    body:
      highCount > 0
        ? `${highCount} page(s) experienced severe click or position decline. Refresh titles, intros, factual data, and internal links, then re-verify after publishing. ${SEMANTICS_NOTICE}`
        : SEMANTICS_NOTICE
  });

  const firstDecay = decayFindings[0];
  const actions: UiBlockAction[] = [
    {
      kind: "prefill_prompt",
      label: firstDecay ? "Plan Content Refresh" : "Optimize Striking-Distance",
      prompt: firstDecay
        ? `Plan a content refresh for decaying page ${firstDecay.page}${firstDecay.matchedArticleId ? ` (articleId: ${firstDecay.matchedArticleId})` : ""} using PluginCoTreeSeoArticleManage.`
        : "Review the striking-distance queries (positions 5-20) and strengthen on-page coverage and internal link anchors."
    }
  ];

  const presentation = buildPresentation({
    title: "Search Decay & Opportunities",
    summary,
    badgeLabel: highCount > 0 ? `${highCount} high decay` : decayFindings.length > 0 ? `${decayFindings.length} decaying` : "Stable",
    badgeTone: highCount > 0 ? "bad" : decayFindings.length > 0 ? "warn" : "ok",
    sections,
    actions
  });

  return okResult(
    {
      action: "detect_decay",
      dataSufficient: true,
      previousPeriod: {
        periodStart: previousPeriod.periodStart,
        periodEnd: previousPeriod.periodEnd,
        ...prevTotals
      },
      currentPeriod: {
        periodStart: currentPeriod.periodStart,
        periodEnd: currentPeriod.periodEnd,
        ...currTotals
      },
      overallClickDeltaPct,
      thresholds: { decayThresholdPct, minBaselineClicks, positionDropThreshold, minImpressions },
      decayCount: decayFindings.length,
      highSeverityCount: highCount,
      decayFindings,
      strikingDistanceOpportunities,
      markedNeedsRefresh,
      semanticsNotice: SEMANTICS_NOTICE
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleSummary(context: PluginToolContext, seoDir: SeoDirectoryName): Promise<PluginToolResult> {
  const allRows = await loadAllRankingSnapshots(context, seoDir);
  const periods = groupRowsByPeriod(allRows);

  if (periods.length === 0) {
    const summary = "No observed search ranking snapshots exist yet under snapshots/rankings-*.jsonl.";
    const presentation = buildPresentation({
      title: "Search Performance Summary",
      summary,
      badgeLabel: "Not Observed",
      badgeTone: "neutral",
      sections: [
        {
          type: "metrics",
          items: [
            { label: "Total Clicks", value: "Not observed" },
            { label: "Impressions", value: "Not observed" },
            { label: "Avg Position", value: "Not observed" },
            { label: "Periods Recorded", value: "0" }
          ]
        },
        {
          type: "callout",
          tone: "info",
          title: "No Ranking Data Recorded",
          body: `No GSC or imported snapshots were found. Call track_metrics(action='sync_gsc') with SEO_GSC_OAUTH or track_metrics(action='import_snapshot') with exported CSV/JSON rows. ${SEMANTICS_NOTICE}`
        }
      ],
      actions: [
        {
          kind: "prefill_prompt",
          label: "Sync GSC Metrics",
          prompt: "Run PluginCoTreeSeoTrackMetrics with action='sync_gsc' to pull the last 28 days of Search Analytics data."
        }
      ]
    });

    return okResult(
      {
        action: "summary",
        dataAvailable: false,
        reason: "no_ranking_snapshots",
        periodCount: 0,
        semanticsNotice: SEMANTICS_NOTICE
      } as unknown as JsonObject,
      summary,
      { ...(presentation ? { presentation } : {}) }
    );
  }

  const latest = periods[periods.length - 1]!;
  const totals = computePeriodTotals(latest.rows);
  const topPages = aggregateTopPages(latest.rows).slice(0, 15);
  const topQueries = aggregateTopQueries(latest.rows).slice(0, 15);

  const summary = `Latest observed search period (${latest.periodStart}..${latest.periodEnd}, ${periods.length} period(s) total): clicks=${totals.totalClicks}, impressions=${totals.totalImpressions}, avgCTR=${totals.avgCtr !== null ? `${(totals.avgCtr * 100).toFixed(2)}%` : "n/a"}, avgPos=${totals.avgPosition ?? "n/a"}.`;

  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: `Latest Period (${latest.periodStart} to ${latest.periodEnd})`,
      items: [
        { label: "Total Clicks", value: String(totals.totalClicks) },
        { label: "Impressions", value: String(totals.totalImpressions) },
        { label: "Avg CTR", value: totals.avgCtr !== null ? `${(totals.avgCtr * 100).toFixed(2)}%` : "Not observed" },
        { label: "Avg Position", value: totals.avgPosition !== null ? String(totals.avgPosition) : "Not observed" },
        { label: "Recorded Periods", value: String(periods.length) }
      ]
    }
  ];

  if (topPages.length > 0) {
    sections.push(buildTopPagesChart(topPages.slice(0, 10), "Top Pages by Clicks"));
  }
  if (topQueries.length > 0) {
    sections.push({
      type: "table",
      title: "Top Queries",
      searchable: true,
      sortable: true,
      columns: [
        { key: "query", label: "Query" },
        { key: "clicks", label: "Clicks", align: "right" },
        { key: "impressions", label: "Impressions", align: "right" },
        { key: "ctr", label: "CTR", align: "right" },
        { key: "avgPosition", label: "Avg Pos", align: "right" }
      ],
      rows: topQueries.map((q) => ({
        query: q.query,
        clicks: q.clicks,
        impressions: q.impressions,
        ctr: `${(q.ctr * 100).toFixed(2)}%`,
        avgPosition: q.avgPosition ?? "-"
      }))
    });
  }
  sections.push({
    type: "callout",
    tone: "info",
    title: "Evidence Separation Notice",
    body: SEMANTICS_NOTICE
  });

  const presentation = buildPresentation({
    title: "Search Performance Summary",
    summary,
    badgeLabel: `${periods.length} period(s)`,
    badgeTone: "info",
    sections,
    actions: [
      {
        kind: "prefill_prompt",
        label: "Detect Content Decay",
        prompt: "Run PluginCoTreeSeoTrackMetrics with action='detect_decay' to check for decaying pages and striking-distance keywords."
      }
    ]
  });

  return okResult(
    {
      action: "summary",
      dataAvailable: true,
      periodCount: periods.length,
      periodStart: latest.periodStart,
      periodEnd: latest.periodEnd,
      rowCount: latest.rows.length,
      ...totals,
      topPages,
      topQueries,
      availablePeriods: periods.map((p) => ({ periodStart: p.periodStart, periodEnd: p.periodEnd, rowCount: p.rows.length })),
      semanticsNotice: SEMANTICS_NOTICE
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function appendJsonlBatchGuarded(
  context: PluginToolContext,
  relativePath: string,
  entries: unknown[]
): Promise<void> {
  if (entries.length === 0) return;
  const serializedBlock = entries.map((entry) => JSON.stringify(entry)).join("\n");
  assertNoSecrets(serializedBlock, relativePath);
  const existing = await readTextIfExists(context, relativePath);
  const prefix = existing && existing.length > 0 ? (existing.endsWith("\n") ? existing : `${existing}\n`) : "";
  await context.files.write(relativePath, `${prefix}${serializedBlock}\n`, { create: true, overwrite: true });
}

async function loadAllRankingSnapshots(
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<RankingSnapshotRow[]> {
  const entries = await listEntriesIfExists(context, seoPath(seoDir, "snapshots"), {
    recursive: false,
    maxEntries: 200
  });
  const rankingFiles = entries
    .filter((entry) => entry.kind === "file" && /(?:^|\/)rankings-\d{4}-\d{2}\.jsonl$/i.test(entry.path))
    .map((entry) => entry.path)
    .sort((a, b) => a.localeCompare(b));

  const rows: RankingSnapshotRow[] = [];
  for (const filePath of rankingFiles) {
    context.signal.throwIfAborted();
    const parsed = await readJsonl<RankingSnapshotRow>(context, filePath);
    for (const row of parsed) {
      if (
        row &&
        typeof row.page === "string" &&
        typeof row.query === "string" &&
        typeof row.periodStart === "string" &&
        typeof row.periodEnd === "string" &&
        typeof row.clicks === "number" &&
        Number.isFinite(row.clicks) &&
        typeof row.impressions === "number" &&
        Number.isFinite(row.impressions) &&
        typeof row.position === "number" &&
        Number.isFinite(row.position)
      ) {
        rows.push(row);
      }
    }
  }
  return rows;
}

function groupRowsByPeriod(
  rows: RankingSnapshotRow[]
): Array<{ periodStart: string; periodEnd: string; rows: RankingSnapshotRow[] }> {
  // Deduplicate by (periodStart, periodEnd, page, query), retaining latest recordedAt
  const byPeriod = new Map<string, { periodStart: string; periodEnd: string; dedup: Map<string, RankingSnapshotRow> }>();
  for (const row of rows) {
    const periodKey = `${row.periodStart}..${row.periodEnd}`;
    let bucket = byPeriod.get(periodKey);
    if (!bucket) {
      bucket = { periodStart: row.periodStart, periodEnd: row.periodEnd, dedup: new Map() };
      byPeriod.set(periodKey, bucket);
    }
    const rowKey = `${normalizePageKey(row.page)}::${row.query.trim().toLowerCase()}`;
    const prev = bucket.dedup.get(rowKey);
    if (!prev || row.recordedAt >= prev.recordedAt) {
      bucket.dedup.set(rowKey, row);
    }
  }

  return [...byPeriod.values()]
    .map((bucket) => ({
      periodStart: bucket.periodStart,
      periodEnd: bucket.periodEnd,
      rows: [...bucket.dedup.values()]
    }))
    .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd) || a.periodStart.localeCompare(b.periodStart));
}

function aggregateByPage(
  rows: RankingSnapshotRow[]
): Map<string, { page: string; clicks: number; impressions: number; avgPosition: number | null }> {
  const acc = new Map<
    string,
    { page: string; clicks: number; impressions: number; weightedPosSum: number; posSum: number; count: number }
  >();
  for (const row of rows) {
    const key = normalizePageKey(row.page);
    const cur = acc.get(key) ?? {
      page: row.page,
      clicks: 0,
      impressions: 0,
      weightedPosSum: 0,
      posSum: 0,
      count: 0
    };
    cur.clicks += row.clicks;
    cur.impressions += row.impressions;
    cur.weightedPosSum += row.position * row.impressions;
    cur.posSum += row.position;
    cur.count += 1;
    acc.set(key, cur);
  }
  const out = new Map<string, { page: string; clicks: number; impressions: number; avgPosition: number | null }>();
  for (const [key, item] of acc.entries()) {
    const avgPos =
      item.impressions > 0
        ? Number((item.weightedPosSum / item.impressions).toFixed(2))
        : item.count > 0
          ? Number((item.posSum / item.count).toFixed(2))
          : null;
    out.set(key, {
      page: item.page,
      clicks: item.clicks,
      impressions: item.impressions,
      avgPosition: avgPos
    });
  }
  return out;
}

function aggregateTopPages(rows: RankingSnapshotRow[]) {
  return [...aggregateByPage(rows).values()]
    .map((item) => ({
      ...item,
      ctr: item.impressions > 0 ? Number((item.clicks / item.impressions).toFixed(4)) : 0
    }))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
}

function aggregateTopQueries(rows: RankingSnapshotRow[]) {
  const acc = new Map<
    string,
    { query: string; clicks: number; impressions: number; weightedPosSum: number; posSum: number; count: number }
  >();
  for (const row of rows) {
    const key = row.query.trim().toLowerCase();
    const cur = acc.get(key) ?? {
      query: row.query,
      clicks: 0,
      impressions: 0,
      weightedPosSum: 0,
      posSum: 0,
      count: 0
    };
    cur.clicks += row.clicks;
    cur.impressions += row.impressions;
    cur.weightedPosSum += row.position * row.impressions;
    cur.posSum += row.position;
    cur.count += 1;
    acc.set(key, cur);
  }
  return [...acc.values()]
    .map((item) => ({
      query: item.query,
      clicks: item.clicks,
      impressions: item.impressions,
      ctr: item.impressions > 0 ? Number((item.clicks / item.impressions).toFixed(4)) : 0,
      avgPosition:
        item.impressions > 0
          ? Number((item.weightedPosSum / item.impressions).toFixed(2))
          : item.count > 0
            ? Number((item.posSum / item.count).toFixed(2))
            : null
    }))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
}

function computePeriodTotals(rows: RankingSnapshotRow[]): {
  totalClicks: number;
  totalImpressions: number;
  avgCtr: number | null;
  avgPosition: number | null;
} {
  if (rows.length === 0) {
    return { totalClicks: 0, totalImpressions: 0, avgCtr: null, avgPosition: null };
  }
  let totalClicks = 0;
  let totalImpressions = 0;
  let weightedPosSum = 0;
  let unweightedPosSum = 0;
  for (const row of rows) {
    totalClicks += row.clicks;
    totalImpressions += row.impressions;
    weightedPosSum += row.position * row.impressions;
    unweightedPosSum += row.position;
  }
  const avgCtr = totalImpressions > 0 ? Number((totalClicks / totalImpressions).toFixed(4)) : null;
  const avgPosition =
    totalImpressions > 0
      ? Number((weightedPosSum / totalImpressions).toFixed(2))
      : Number((unweightedPosSum / rows.length).toFixed(2));
  return { totalClicks, totalImpressions, avgCtr, avgPosition };
}

function findStrikingDistanceOpportunities(
  rows: RankingSnapshotRow[],
  minImpressions: number
): StrikingDistanceOpportunity[] {
  const opportunities: StrikingDistanceOpportunity[] = [];
  for (const row of rows) {
    if (row.position >= 5 && row.position <= 20 && row.impressions >= minImpressions) {
      opportunities.push({
        page: row.page,
        query: row.query,
        position: row.position,
        impressions: row.impressions,
        clicks: row.clicks,
        ctr: row.ctr,
        recommendedAction: `Query "${row.query}" ranks at pos ${row.position} with ${row.impressions} impressions. Strengthen section coverage, optimize title/meta description for CTR, and add contextual internal links.`
      });
    }
  }
  opportunities.sort((a, b) => b.impressions - a.impressions || a.position - b.position);
  return opportunities.slice(0, 30);
}

function matchArticleForPage(
  normalizedPageKey: string,
  articles: ArticleMeta[],
  primaryDomain?: string
): ArticleMeta | undefined {
  const pagePath = extractPathFromUrl(normalizedPageKey);
  for (const article of articles) {
    const candidates = [article.publish.publishedUrl, article.canonicalUrl].filter(Boolean) as string[];
    for (const cand of candidates) {
      if (normalizePageKey(cand) === normalizedPageKey) return article;
      if (pagePath && extractPathFromUrl(cand) === pagePath) return article;
      if (primaryDomain) {
        const joined = `${primaryDomain.replace(/\/$/, "")}/${article.slug}`;
        if (normalizePageKey(joined) === normalizedPageKey) return article;
      }
    }
    if (pagePath && (pagePath === `/${article.slug}` || pagePath.endsWith(`/${article.slug}`))) {
      return article;
    }
  }
  return undefined;
}

function buildDecayRecommendation(
  page: string,
  clickDeltaPct: number,
  positionDelta: number | null,
  matchedArticleId?: string
): string {
  const parts: string[] = [];
  if (clickDeltaPct < 0) parts.push(`clicks changed by ${clickDeltaPct}%`);
  if (positionDelta !== null && positionDelta > 0) parts.push(`average position worsened by +${positionDelta}`);
  const summary = parts.length > 0 ? parts.join(" and ") : "search performance declined";
  return matchedArticleId
    ? `Page ${page} (${summary}) maps to article '${matchedArticleId}'. Refresh draft facts/sections, verify canonical/schema, and add internal links from high-authority pages.`
    : `Page ${page} (${summary}). Audit SERP intent alignment, update outdated information, optimize title/description, and reinforce internal links.`;
}

function validateMetricRecord(
  raw: ImportMetricRowInput,
  fallbackStart: string | undefined,
  fallbackEnd: string | undefined,
  source: "csv_import" | "json_import",
  recordedAt: string
): { ok: true; row: RankingSnapshotRow } | { ok: false; reason: string } {
  const page = typeof raw.page === "string" ? raw.page.trim() : "";
  const query = typeof raw.query === "string" ? raw.query.trim() : "";
  if (!page) return { ok: false, reason: "Missing 'page' value." };
  if (!query) return { ok: false, reason: "Missing 'query' value." };

  const clicks = parseStrictNonNegativeNumber(raw.clicks);
  if (clicks === undefined) return { ok: false, reason: `Invalid 'clicks' value: ${String(raw.clicks)}` };
  const impressions = parseStrictNonNegativeNumber(raw.impressions);
  if (impressions === undefined) return { ok: false, reason: `Invalid 'impressions' value: ${String(raw.impressions)}` };
  const position = parseStrictPositiveNumber(raw.position);
  if (position === undefined) return { ok: false, reason: `Invalid 'position' value (must be > 0): ${String(raw.position)}` };

  let ctr: number;
  if (raw.ctr !== undefined && raw.ctr !== "") {
    const parsedCtr = parseStrictCtr(raw.ctr);
    if (parsedCtr === undefined) return { ok: false, reason: `Invalid 'ctr' value: ${String(raw.ctr)}` };
    ctr = parsedCtr;
  } else {
    ctr = impressions > 0 ? Number((clicks / impressions).toFixed(6)) : 0;
  }

  const startRaw = typeof raw.periodStart === "string" && raw.periodStart.trim() ? raw.periodStart.trim() : fallbackStart;
  const endRaw = typeof raw.periodEnd === "string" && raw.periodEnd.trim() ? raw.periodEnd.trim() : fallbackEnd;
  if (!startRaw || !endRaw) {
    return { ok: false, reason: "Missing periodStart or periodEnd (supply per row or at top-level)." };
  }
  if (!isValidIsoDate(startRaw) || !isValidIsoDate(endRaw)) {
    return { ok: false, reason: `Invalid period dates (${startRaw}..${endRaw}); expected YYYY-MM-DD.` };
  }
  if (startRaw > endRaw) {
    return { ok: false, reason: `periodStart (${startRaw}) is after periodEnd (${endRaw}).` };
  }

  return {
    ok: true,
    row: {
      schemaVersion: SCHEMA_VERSION,
      recordedAt,
      source,
      periodStart: startRaw,
      periodEnd: endRaw,
      page,
      query,
      clicks,
      impressions,
      ctr,
      position: Number(position.toFixed(2))
    }
  };
}

function parseStrictNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim().replace(/,/g, "");
  if (!cleaned || !/^\d+(?:\.\d+)?$/.test(cleaned)) return undefined;
  const num = Number(cleaned);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function parseStrictPositiveNumber(value: unknown): number | undefined {
  const num = parseStrictNonNegativeNumber(value);
  return num !== undefined && num > 0 ? num : undefined;
}

function parseStrictCtr(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return undefined;
    return value > 1 && value <= 100 ? Number((value / 100).toFixed(6)) : value <= 1 ? Number(value.toFixed(6)) : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.endsWith("%")) {
    const num = parseStrictNonNegativeNumber(trimmed.slice(0, -1));
    if (num === undefined || num > 100) return undefined;
    return Number((num / 100).toFixed(6));
  }
  const num = parseStrictNonNegativeNumber(trimmed);
  if (num === undefined || num > 1) return undefined;
  return Number(num.toFixed(6));
}

function parseCsvRecords(rawText: string): string[][] {
  const text = normalizeLineEndings(rawText.replace(/^\uFEFF/, ""));
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          field += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === "\"") {
      inQuotes = true;
    } else if (ch === ",") {
      currentRow.push(field.trim());
      field = "";
    } else if (ch === "\n") {
      currentRow.push(field.trim());
      field = "";
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
    } else {
      field += ch;
    }
  }

  currentRow.push(field.trim());
  if (currentRow.some((cell) => cell.length > 0)) {
    rows.push(currentRow);
  }
  return rows;
}

function normalizeCsvHeader(header: string): string {
  return header.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

function findHeaderIndex(headers: string[], candidates: string[]): number {
  for (const cand of candidates) {
    const idx = headers.indexOf(cand);
    if (idx !== -1) return idx;
  }
  return -1;
}

function isValidIsoDate(value: string): boolean {
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  const [y, m, d] = trimmed.split("-").map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

function assertValidIsoDate(value: string, label: string): string {
  const trimmed = value.trim();
  if (!isValidIsoDate(trimmed)) {
    throw new SeoToolError(
      "SEO_METRICS_INVALID_INPUT",
      `${label} must be a valid calendar date in YYYY-MM-DD format: ${value}`,
      { output: { execution: "not_started", executionSettled: true, field: label } }
    );
  }
  return trimmed;
}

function shiftIsoDateDays(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split("-").map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function normalizePageKey(urlOrPath: string): string {
  const trimmed = urlOrPath.trim();
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : "/";
    return `${parsed.origin.toLowerCase()}${cleanPath.toLowerCase()}`;
  } catch {
    const clean = trimmed.replace(/[?#].*$/, "").replace(/\/{2,}/g, "/");
    return (clean.length > 1 ? clean.replace(/\/+$/, "") : clean || "/").toLowerCase();
  }
}

function extractPathFromUrl(urlOrPath: string): string {
  try {
    const parsed = new URL(urlOrPath);
    return (parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : "/").toLowerCase();
  } catch {
    const clean = urlOrPath.replace(/[?#].*$/, "").replace(/\/{2,}/g, "/");
    return (clean.length > 1 ? clean.replace(/\/+$/, "") : clean || "/").toLowerCase();
  }
}

function shortenUrlLabel(page: string, maxLen: number): string {
  try {
    const parsed = new URL(page);
    return truncate(parsed.pathname || "/", maxLen);
  } catch {
    return truncate(page, maxLen);
  }
}

function buildTopPagesChart(
  topPages: Array<{ page: string; clicks: number; impressions: number }>,
  title: string
): UiBlockSection {
  const data: UiBlockChartSection["data"] = topPages.slice(0, 10).map((p) => ({
    page: shortenUrlLabel(p.page, 36),
    clicks: p.clicks
  }));
  return {
    type: "chart",
    title: truncate(title, 120),
    chartType: "bar",
    xKey: "page",
    series: [{ key: "clicks", label: "Clicks", color: "blue" }],
    data
  };
}

function buildStrikingDistanceTable(opportunities: StrikingDistanceOpportunity[]): UiBlockSection {
  return {
    type: "table",
    title: "Striking-Distance Opportunities (Position 5-20)",
    searchable: true,
    sortable: true,
    columns: [
      { key: "query", label: "Query" },
      { key: "page", label: "Page" },
      { key: "position", label: "Position", align: "right" },
      { key: "impressions", label: "Impressions", align: "right" },
      { key: "clicks", label: "Clicks", align: "right" }
    ],
    rows: opportunities.slice(0, 200).map((op) => ({
      query: op.query,
      page: op.page,
      position: op.position,
      impressions: op.impressions,
      clicks: op.clicks
    }))
  };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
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
