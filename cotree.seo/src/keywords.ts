import {
  parseToolResultPresentation,
  type PluginToolContext,
  type PluginToolResult,
  type ToolResultPresentation,
  type UiBlockAction,
  type UiBlockMetricItem,
  type UiBlockSection,
  type UiBlockTone
} from "@cotree/plugin-sdk";
import {
  SCHEMA_VERSION,
  SeoToolError,
  assertSafeId,
  createShortId,
  isNonProductionHost,
  isRecord,
  nowIso,
  okResult
} from "./shared.js";
import {
  articleDraftPath,
  listArticleMetas,
  loadSiteProfile,
  readJsonIfExists,
  readTextIfExists,
  resolveEffectiveSettings,
  seoPath,
  writeJsonGuarded
} from "./storage.js";
import type {
  JsonObject,
  KeywordCluster,
  KeywordIntent,
  KeywordsStore,
  SeoDirectoryName,
  SiteProfile
} from "./types.js";

export type PlanKeywordsInput = {
  action: "list" | "upsert" | "delete" | "check_cannibalization" | "suggest_internal_links";
  intent?: KeywordIntent;
  priority?: "P0" | "P1" | "P2" | "P3";
  status?: KeywordCluster["status"];
  query?: string;
  clusterId?: string;
  primaryKeyword?: string;
  secondaryKeywords?: string[];
  targetUrl?: string;
  articleId?: string;
  notes?: string;
  allowOverride?: boolean;
  candidateKeyword?: string;
  candidateUrl?: string;
  overlapThreshold?: number;
  sourceText?: string;
  sourceUrl?: string;
  maxSuggestions?: number;
};

type CannibalizationItemRef = {
  kind: "cluster" | "article" | "candidate";
  id: string;
  primaryKeyword: string;
  targetUrl?: string;
  linkedArticleId?: string;
};

type CannibalizationConflict = {
  type: "exact_primary_keyword_duplicate" | "conflicting_target_url" | "high_keyword_overlap";
  severity: "high" | "medium";
  overlapScore?: number;
  items: Array<{ kind: "cluster" | "article" | "candidate"; id: string; primaryKeyword: string; targetUrl?: string }>;
  reason: string;
  remediation: string;
};

type InternalLinkSuggestion = {
  source: string;
  targetUrl: string;
  suggestedAnchor: string;
  matchedKeyword: string;
  reason: string;
  priority: "P0" | "P1" | "P2" | "P3";
};

const VALID_INTENTS = new Set<KeywordIntent>(["informational", "commercial", "transactional", "navigational"]);
const VALID_PRIORITIES = new Set<KeywordCluster["priority"]>(["P0", "P1", "P2", "P3"]);
const VALID_STATUSES = new Set<KeywordCluster["status"]>(["planned", "assigned", "published", "refresh_needed"]);
const PRIORITY_RANK: Record<KeywordCluster["priority"], number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

export async function runPlanKeywords(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as PlanKeywordsInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);
  const siteId = siteProfile?.siteId ?? settings.siteId ?? "default-site";

  switch (input.action) {
    case "list":
      return handleListClusters(input, context, seoDir);
    case "upsert":
      return handleUpsertCluster(input, context, seoDir, siteId, siteProfile);
    case "delete":
      return handleDeleteCluster(input, context, seoDir, siteId);
    case "check_cannibalization":
      return handleCheckCannibalization(input, context, seoDir, siteProfile);
    case "suggest_internal_links":
      return handleSuggestInternalLinks(input, context, seoDir, siteProfile);
    default:
      throw new SeoToolError(
        "SEO_INVALID_ACTION",
        `Unsupported plan_keywords action: ${String(input.action)}. Expected list|upsert|delete|check_cannibalization|suggest_internal_links.`,
        { output: { execution: "not_started", executionSettled: true } }
      );
  }
}

async function loadKeywordsStore(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string
): Promise<{ path: string; store: KeywordsStore; exists: boolean }> {
  const storePath = seoPath(seoDir, "keywords.json");
  const existing = await readJsonIfExists<KeywordsStore>(context, storePath);
  if (existing && Array.isArray(existing.clusters)) {
    return { path: storePath, store: existing, exists: true };
  }
  return {
    path: storePath,
    store: {
      schemaVersion: SCHEMA_VERSION,
      siteId,
      updatedAt: nowIso(),
      clusters: []
    },
    exists: false
  };
}

async function handleListClusters(
  input: PlanKeywordsInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<PluginToolResult> {
  const { path: storePath, store, exists } = await loadKeywordsStore(context, seoDir, "default-site");
  const queryNorm = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";

  const filtered = store.clusters.filter((cluster) => {
    if (input.intent && cluster.intent !== input.intent) return false;
    if (input.priority && cluster.priority !== input.priority) return false;
    if (input.status && cluster.status !== input.status) return false;
    if (queryNorm) {
      const haystack = [
        cluster.clusterId,
        cluster.primaryKeyword,
        ...cluster.secondaryKeywords,
        cluster.targetUrl ?? "",
        cluster.articleId ?? "",
        cluster.notes ?? ""
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(queryNorm)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (pDiff !== 0) return pDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  const byStatus: Record<KeywordCluster["status"], number> = {
    planned: 0,
    assigned: 0,
    published: 0,
    refresh_needed: 0
  };
  const byPriority: Record<KeywordCluster["priority"], number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
  const byIntent: Record<KeywordIntent, number> = {
    informational: 0,
    commercial: 0,
    transactional: 0,
    navigational: 0
  };
  for (const cluster of store.clusters) {
    byStatus[cluster.status] = (byStatus[cluster.status] ?? 0) + 1;
    byPriority[cluster.priority] = (byPriority[cluster.priority] ?? 0) + 1;
    byIntent[cluster.intent] = (byIntent[cluster.intent] ?? 0) + 1;
  }

  const summary = `Listed ${filtered.length} of ${store.clusters.length} keyword cluster(s) from ${storePath}.`;
  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: "Keyword Portfolio",
      items: [
        { label: "Total Clusters", value: String(store.clusters.length) },
        { label: "Matched", value: String(filtered.length) },
        { label: "Published", value: String(byStatus.published) },
        { label: "Refresh Needed", value: String(byStatus.refresh_needed), deltaTone: byStatus.refresh_needed > 0 ? "warn" : "ok" }
      ]
    },
    {
      type: "table",
      title: "Keyword Clusters",
      searchable: true,
      sortable: true,
      columns: [
        { key: "clusterId", label: "Cluster ID" },
        { key: "primaryKeyword", label: "Primary Keyword" },
        { key: "intent", label: "Intent" },
        { key: "priority", label: "Priority" },
        { key: "status", label: "Status" },
        { key: "targetUrl", label: "Target URL" },
        { key: "articleId", label: "Article" }
      ],
      rows: filtered.slice(0, 200).map((cluster) => ({
        clusterId: cluster.clusterId,
        primaryKeyword: cluster.primaryKeyword,
        intent: cluster.intent,
        priority: cluster.priority,
        status: cluster.status,
        targetUrl: cluster.targetUrl ?? "-",
        articleId: cluster.articleId ?? "-"
      }))
    }
  ];

  const actions: UiBlockAction[] = [
    ...(exists ? [{ kind: "open_file" as const, label: "Open keywords.json", path: storePath }] : []),
    {
      kind: "prefill_prompt",
      label: "Check Cannibalization",
      prompt: "Run PluginCoTreeSeoPlanKeywords with action='check_cannibalization' to check for keyword overlap and URL conflicts."
    }
  ];

  const presentation = buildPresentation({
    title: "SEO Keyword Clusters",
    summary,
    badgeLabel: `${filtered.length} clusters`,
    badgeTone: filtered.length > 0 ? "info" : "neutral",
    sections,
    actions
  });

  return okResult(
    {
      action: "list",
      storePath,
      storeExists: exists,
      totalClusters: store.clusters.length,
      filteredCount: filtered.length,
      byStatus,
      byPriority,
      byIntent,
      clusters: filtered
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleUpsertCluster(
  input: PlanKeywordsInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  if (typeof input.primaryKeyword !== "string" || !input.primaryKeyword.trim()) {
    throw new SeoToolError("SEO_INVALID_INPUT", "upsert requires a non-empty primaryKeyword.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const primaryKeyword = input.primaryKeyword.trim();
  const normalizedPrimary = normalizeKeyword(primaryKeyword);
  if (!normalizedPrimary) {
    throw new SeoToolError("SEO_INVALID_INPUT", "primaryKeyword cannot be blank.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }

  const intent: KeywordIntent = input.intent ?? "informational";
  if (!VALID_INTENTS.has(intent)) {
    throw new SeoToolError(
      "SEO_INVALID_INPUT",
      `Invalid intent '${String(input.intent)}'. Expected informational|commercial|transactional|navigational.`,
      { output: { execution: "not_started", executionSettled: true } }
    );
  }
  const priority: KeywordCluster["priority"] = input.priority ?? "P2";
  if (!VALID_PRIORITIES.has(priority)) {
    throw new SeoToolError("SEO_INVALID_INPUT", `Invalid priority '${String(input.priority)}'. Expected P0|P1|P2|P3.`, {
      output: { execution: "not_started", executionSettled: true }
    });
  }

  const articleId = input.articleId ? assertSafeId(input.articleId, "articleId") : undefined;
  const status: KeywordCluster["status"] = input.status ?? (articleId ? "assigned" : "planned");
  if (!VALID_STATUSES.has(status)) {
    throw new SeoToolError(
      "SEO_INVALID_INPUT",
      `Invalid status '${String(input.status)}'. Expected planned|assigned|published|refresh_needed.`,
      { output: { execution: "not_started", executionSettled: true } }
    );
  }

  const warnings: string[] = [];
  let normalizedTargetUrl: string | undefined;
  if (typeof input.targetUrl === "string" && input.targetUrl.trim()) {
    const validated = validateTargetUrl(input.targetUrl.trim());
    normalizedTargetUrl = validated.normalized;
    if (validated.warning) warnings.push(validated.warning);
  }

  const secondaryKeywords = normalizeSecondaryKeywords(input.secondaryKeywords, normalizedPrimary);

  const { path: storePath, store } = await loadKeywordsStore(context, seoDir, siteId);
  const existingIndex = input.clusterId
    ? store.clusters.findIndex((item) => item.clusterId === input.clusterId)
    : -1;
  const clusterId = input.clusterId
    ? assertSafeId(input.clusterId, "clusterId")
    : createShortId("kw");
  const isUpdate = existingIndex >= 0;

  // 1:1 uniqueness check against other clusters and active articles
  const articles = await listArticleMetas(context, seoDir);
  const conflicts: Array<{
    kind: "cluster" | "article";
    id: string;
    conflictOn: "primaryKeyword" | "targetUrl";
    existingValue: string;
  }> = [];

  for (const other of store.clusters) {
    if (other.clusterId === clusterId) continue;
    if (normalizeKeyword(other.primaryKeyword) === normalizedPrimary) {
      conflicts.push({
        kind: "cluster",
        id: other.clusterId,
        conflictOn: "primaryKeyword",
        existingValue: other.primaryKeyword
      });
    }
    if (
      normalizedTargetUrl &&
      other.targetUrl &&
      urlsReferToSameTarget(normalizedTargetUrl, other.targetUrl, siteProfile?.primaryDomain)
    ) {
      conflicts.push({
        kind: "cluster",
        id: other.clusterId,
        conflictOn: "targetUrl",
        existingValue: other.targetUrl
      });
    }
  }

  for (const article of articles) {
    if (article.status === "archived") continue;
    if (articleId && article.articleId === articleId) continue;
    if (normalizeKeyword(article.targetKeyword) === normalizedPrimary) {
      conflicts.push({
        kind: "article",
        id: article.articleId,
        conflictOn: "primaryKeyword",
        existingValue: article.targetKeyword
      });
    }
    const articleUrl = article.publish.publishedUrl ?? article.canonicalUrl;
    if (
      normalizedTargetUrl &&
      articleUrl &&
      urlsReferToSameTarget(normalizedTargetUrl, articleUrl, siteProfile?.primaryDomain)
    ) {
      conflicts.push({
        kind: "article",
        id: article.articleId,
        conflictOn: "targetUrl",
        existingValue: articleUrl
      });
    }
  }

  if (conflicts.length > 0 && input.allowOverride !== true) {
    throw new SeoToolError(
      "SEO_KEYWORD_CONFLICT",
      `1:1 keyword/URL mapping conflict detected (${conflicts.map((c) => `${c.kind}:${c.id} on ${c.conflictOn}`).join(", ")}). Update the existing cluster or pass allowOverride=true to record an explicit override.`,
      {
        recoverable: true,
        remedy:
          "Use a distinct primaryKeyword/targetUrl, update the existing cluster by clusterId, or pass allowOverride=true to override with a recorded warning.",
        output: {
          execution: "not_started",
          executionSettled: true,
          conflicts
        }
      }
    );
  }

  if (conflicts.length > 0 && input.allowOverride === true) {
    for (const conflict of conflicts) {
      warnings.push(
        `Override applied: ${conflict.conflictOn} overlaps existing ${conflict.kind} '${conflict.id}' (${conflict.existingValue}).`
      );
    }
  }

  const now = nowIso();
  const nextCluster: KeywordCluster = {
    clusterId,
    primaryKeyword,
    secondaryKeywords,
    intent,
    ...(normalizedTargetUrl ? { targetUrl: normalizedTargetUrl } : {}),
    ...(articleId ? { articleId } : {}),
    priority,
    status,
    ...(typeof input.notes === "string" && input.notes.trim() ? { notes: input.notes.trim() } : {}),
    updatedAt: now
  };

  if (isUpdate) {
    store.clusters[existingIndex] = nextCluster;
  } else {
    store.clusters.push(nextCluster);
  }
  store.siteId = siteId;
  store.updatedAt = now;
  await writeJsonGuarded(context, storePath, store);

  const summary = `${isUpdate ? "Updated" : "Created"} keyword cluster '${clusterId}' for "${primaryKeyword}" (${priority}, ${status})${warnings.length ? ` with ${warnings.length} warning(s)` : ""}.`;
  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      items: [
        { label: "Operation", value: isUpdate ? "Updated" : "Created" },
        { label: "Priority", value: priority },
        { label: "Status", value: status },
        { label: "Total Clusters", value: String(store.clusters.length) }
      ]
    },
    {
      type: "kv",
      title: "Cluster Details",
      items: [
        { label: "Cluster ID", value: clusterId, copyable: true },
        { label: "Primary Keyword", value: truncate(primaryKeyword, 480) },
        { label: "Secondary Keywords", value: secondaryKeywords.length ? truncate(secondaryKeywords.join(", "), 480) : "(none)" },
        { label: "Intent", value: intent },
        { label: "Target URL", value: normalizedTargetUrl ? truncate(normalizedTargetUrl, 480) : "(unassigned)" },
        ...(articleId ? [{ label: "Linked Article", value: articleId }] : [])
      ]
    },
    ...(warnings.length > 0
      ? [
          {
            type: "callout" as const,
            tone: "warn" as const,
            title: "Mapping Warnings",
            body: "Cluster was saved with explicit warnings that should be reviewed to avoid search cannibalization.",
            bullets: warnings.slice(0, 12).map((w) => truncate(w, 290))
          }
        ]
      : [])
  ];

  const presentation = buildPresentation({
    title: `${isUpdate ? "Updated" : "Created"} Keyword Cluster`,
    summary,
    badgeLabel: warnings.length > 0 ? `${warnings.length} warnings` : "Saved",
    badgeTone: warnings.length > 0 ? "warn" : "ok",
    sections,
    actions: [
      { kind: "open_file", label: "Open keywords.json", path: storePath },
      {
        kind: "prefill_prompt",
        label: "Check Cannibalization",
        prompt: "Run PluginCoTreeSeoPlanKeywords with action='check_cannibalization' to audit keyword uniqueness across clusters and articles."
      }
    ]
  });

  return okResult(
    {
      action: "upsert",
      created: !isUpdate,
      cluster: nextCluster,
      warnings,
      totalClusters: store.clusters.length,
      storePath
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleDeleteCluster(
  input: PlanKeywordsInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string
): Promise<PluginToolResult> {
  if (typeof input.clusterId !== "string" || !input.clusterId.trim()) {
    throw new SeoToolError("SEO_INVALID_INPUT", "delete requires clusterId.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const clusterId = assertSafeId(input.clusterId, "clusterId");
  const { path: storePath, store, exists } = await loadKeywordsStore(context, seoDir, siteId);
  const idx = store.clusters.findIndex((item) => item.clusterId === clusterId);
  if (!exists || idx === -1) {
    throw new SeoToolError("SEO_KEYWORD_CLUSTER_NOT_FOUND", `Keyword cluster '${clusterId}' not found.`, {
      recoverable: true,
      remedy: "Call plan_keywords(action='list') to inspect valid clusterId values.",
      output: { execution: "not_started", executionSettled: true, clusterId }
    });
  }

  const [removed] = store.clusters.splice(idx, 1);
  store.updatedAt = nowIso();
  await writeJsonGuarded(context, storePath, store);

  const summary = `Deleted keyword cluster '${clusterId}' ("${removed!.primaryKeyword}"). ${store.clusters.length} cluster(s) remaining.`;
  const presentation = buildPresentation({
    title: "Deleted Keyword Cluster",
    summary,
    badgeLabel: "Deleted",
    badgeTone: "neutral",
    sections: [
      {
        type: "metrics",
        items: [
          { label: "Deleted Cluster", value: truncate(clusterId, 76) },
          { label: "Remaining Clusters", value: String(store.clusters.length) }
        ]
      },
      {
        type: "kv",
        items: [
          { label: "Removed Keyword", value: truncate(removed!.primaryKeyword, 480) },
          { label: "Previous Target URL", value: removed!.targetUrl ? truncate(removed!.targetUrl, 480) : "(unassigned)" }
        ]
      }
    ],
    actions: [{ kind: "open_file", label: "Open keywords.json", path: storePath }]
  });

  return okResult(
    {
      action: "delete",
      deleted: true,
      deletedCluster: removed!,
      remainingCount: store.clusters.length,
      storePath
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleCheckCannibalization(
  input: PlanKeywordsInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  const { path: storePath, store, exists } = await loadKeywordsStore(context, seoDir, "default-site");
  const allArticles = await listArticleMetas(context, seoDir);
  const activeArticles = allArticles.filter((article) => article.status !== "archived");
  const archivedCount = allArticles.length - activeArticles.length;
  const threshold =
    typeof input.overlapThreshold === "number" && input.overlapThreshold > 0 && input.overlapThreshold <= 1
      ? input.overlapThreshold
      : 0.6;

  const items: CannibalizationItemRef[] = [];
  for (const cluster of store.clusters) {
    items.push({
      kind: "cluster",
      id: cluster.clusterId,
      primaryKeyword: cluster.primaryKeyword,
      ...(cluster.targetUrl ? { targetUrl: cluster.targetUrl } : {}),
      ...(cluster.articleId ? { linkedArticleId: cluster.articleId } : {})
    });
  }
  for (const article of activeArticles) {
    const targetUrl = article.publish.publishedUrl ?? article.canonicalUrl;
    items.push({
      kind: "article",
      id: article.articleId,
      primaryKeyword: article.targetKeyword,
      ...(targetUrl ? { targetUrl } : {})
    });
  }

  let candidateAdded = false;
  if (
    (typeof input.candidateKeyword === "string" && input.candidateKeyword.trim()) ||
    (typeof input.candidateUrl === "string" && input.candidateUrl.trim())
  ) {
    let candidateUrl: string | undefined;
    if (typeof input.candidateUrl === "string" && input.candidateUrl.trim()) {
      candidateUrl = validateTargetUrl(input.candidateUrl.trim()).normalized;
    }
    items.push({
      kind: "candidate",
      id: "candidate",
      primaryKeyword: (input.candidateKeyword ?? "").trim(),
      ...(candidateUrl ? { targetUrl: candidateUrl } : {})
    });
    candidateAdded = true;
  }

  const conflicts: CannibalizationConflict[] = [];
  const primaryDomain = siteProfile?.primaryDomain;

  for (let i = 0; i < items.length; i += 1) {
    context.signal.throwIfAborted();
    const left = items[i]!;
    for (let j = i + 1; j < items.length; j += 1) {
      const right = items[j]!;
      // If a cluster explicitly links to this article, only flag if they disagree on keyword/URL.
      const explicitlyLinked =
        (left.kind === "cluster" && right.kind === "article" && left.linkedArticleId === right.id) ||
        (right.kind === "cluster" && left.kind === "article" && right.linkedArticleId === left.id);

      const leftKw = normalizeKeyword(left.primaryKeyword);
      const rightKw = normalizeKeyword(right.primaryKeyword);
      const sameUrl =
        Boolean(left.targetUrl && right.targetUrl) &&
        urlsReferToSameTarget(left.targetUrl!, right.targetUrl!, primaryDomain);

      if (explicitlyLinked) {
        if (leftKw && rightKw && leftKw !== rightKw && sameUrl) {
          conflicts.push({
            type: "conflicting_target_url",
            severity: "high",
            items: [stripLinkedRef(left), stripLinkedRef(right)],
            reason: `Linked cluster/article pair shares URL '${left.targetUrl}' but targets different primary keywords ("${left.primaryKeyword}" vs "${right.primaryKeyword}").`,
            remediation: "Align the cluster's primaryKeyword with the linked article's targetKeyword."
          });
        }
        continue;
      }

      const distinctUrlOrMissing = !left.targetUrl || !right.targetUrl || !sameUrl;

      // 1. Exact normalized primary keyword duplicate across distinct URLs/articles/clusters
      if (leftKw && rightKw && leftKw === rightKw && distinctUrlOrMissing) {
        conflicts.push({
          type: "exact_primary_keyword_duplicate",
          severity: "high",
          overlapScore: 1,
          items: [stripLinkedRef(left), stripLinkedRef(right)],
          reason: `Both ${left.kind}:${left.id} and ${right.kind}:${right.id} target the exact same primary keyword "${left.primaryKeyword}" on distinct or unassigned URLs.`,
          remediation:
            "Consolidate into a single canonical target page with 301 redirect if both are live, or differentiate search intent and primary keyword."
        });
        continue;
      }

      // 2. Same target/canonical URL claimed with disjoint primary keywords
      if (sameUrl && leftKw && rightKw && leftKw !== rightKw) {
        const overlap = computeKeywordOverlap(left.primaryKeyword, right.primaryKeyword);
        if (overlap < threshold) {
          conflicts.push({
            type: "conflicting_target_url",
            severity: "high",
            overlapScore: overlap,
            items: [stripLinkedRef(left), stripLinkedRef(right)],
            reason: `${left.kind}:${left.id} ("${left.primaryKeyword}") and ${right.kind}:${right.id} ("${right.primaryKeyword}") both claim '${left.targetUrl}' with disjoint primary keywords (overlap=${overlap}).`,
            remediation:
              "Assign a dedicated target URL to one topic or merge into one cluster with one primary keyword and the other as a secondary keyword."
          });
          continue;
        }
      }

      // 3. High token/bigram overlap (>= threshold) between distinct clusters/articles
      if (leftKw && rightKw && leftKw !== rightKw && !sameUrl) {
        const overlap = computeKeywordOverlap(left.primaryKeyword, right.primaryKeyword);
        if (overlap >= threshold) {
          conflicts.push({
            type: "high_keyword_overlap",
            severity: "medium",
            overlapScore: overlap,
            items: [stripLinkedRef(left), stripLinkedRef(right)],
            reason: `High keyword overlap (${overlap} >= ${threshold}) between ${left.kind}:${left.id} ("${left.primaryKeyword}") and ${right.kind}:${right.id} ("${right.primaryKeyword}").`,
            remediation:
              "Verify whether both pages serve distinct user intents; if not, merge into one pillar page and cross-link supporting subtopics."
          });
        }
      }
    }
  }

  conflicts.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "high" ? -1 : 1;
    return (b.overlapScore ?? 0) - (a.overlapScore ?? 0);
  });

  const highCount = conflicts.filter((c) => c.severity === "high").length;
  const mediumCount = conflicts.filter((c) => c.severity === "medium").length;
  const recommendations = buildCannibalizationRecommendations(conflicts);
  const summary =
    conflicts.length === 0
      ? `No keyword cannibalization conflicts found across ${store.clusters.length} cluster(s) and ${activeArticles.length} active article(s).`
      : `Detected ${conflicts.length} cannibalization conflict(s) (high=${highCount}, medium=${mediumCount}) across ${store.clusters.length} cluster(s) and ${activeArticles.length} active article(s).`;

  const metricsItems: UiBlockMetricItem[] = [
    { label: "Clusters Checked", value: String(store.clusters.length) },
    { label: "Active Articles", value: String(activeArticles.length) },
    { label: "High Conflicts", value: String(highCount), deltaTone: highCount > 0 ? "bad" : "ok" },
    { label: "Overlap Warnings", value: String(mediumCount), deltaTone: mediumCount > 0 ? "warn" : "ok" }
  ];

  const sections: UiBlockSection[] = [
    { type: "metrics", title: "Cannibalization Audit", items: metricsItems },
    {
      type: "callout",
      tone: highCount > 0 ? "bad" : mediumCount > 0 ? "warn" : "ok",
      title: conflicts.length > 0 ? "Action Required" : "Mapping Healthy",
      body:
        conflicts.length > 0
          ? `Found ${highCount} high-severity duplicate/URL conflict(s) and ${mediumCount} high-overlap warning(s) (threshold=${threshold}).`
          : `All checked keyword clusters and active articles maintain clean 1:1 keyword-to-URL separation (excluded ${archivedCount} archived article(s)).`,
      ...(recommendations.length > 0 ? { bullets: recommendations.slice(0, 8).map((r) => truncate(r, 290)) } : {})
    }
  ];

  if (conflicts.length > 0) {
    sections.push({
      type: "table",
      title: "Detected Conflicts",
      searchable: true,
      sortable: true,
      columns: [
        { key: "severity", label: "Severity" },
        { key: "type", label: "Conflict Type" },
        { key: "left", label: "Item A" },
        { key: "right", label: "Item B" },
        { key: "overlap", label: "Overlap", align: "right" },
        { key: "remediation", label: "Remediation" }
      ],
      rows: conflicts.slice(0, 200).map((conflict) => {
        const a = conflict.items[0]!;
        const b = conflict.items[1]!;
        return {
          severity: conflict.severity.toUpperCase(),
          type: conflict.type,
          left: `${a.kind}:${a.id} (${a.primaryKeyword}${a.targetUrl ? ` -> ${a.targetUrl}` : ""})`,
          right: `${b.kind}:${b.id} (${b.primaryKeyword}${b.targetUrl ? ` -> ${b.targetUrl}` : ""})`,
          overlap: conflict.overlapScore ?? "-",
          remediation: conflict.remediation
        };
      })
    });
  }

  const actions: UiBlockAction[] = [
    ...(exists ? [{ kind: "open_file" as const, label: "Open keywords.json", path: storePath }] : []),
    {
      kind: "prefill_prompt",
      label: "Suggest Internal Links",
      prompt: "Run PluginCoTreeSeoPlanKeywords with action='suggest_internal_links' to find cross-linking opportunities across planned clusters and published articles."
    }
  ];

  const presentation = buildPresentation({
    title: "Keyword Cannibalization Check",
    summary,
    badgeLabel: highCount > 0 ? `${highCount} high conflicts` : mediumCount > 0 ? `${mediumCount} overlaps` : "Clean",
    badgeTone: highCount > 0 ? "bad" : mediumCount > 0 ? "warn" : "ok",
    sections,
    actions
  });

  return okResult(
    {
      action: "check_cannibalization",
      clean: conflicts.length === 0,
      overlapThreshold: threshold,
      checkedClusters: store.clusters.length,
      checkedArticles: activeArticles.length,
      excludedArchivedArticles: archivedCount,
      candidateChecked: candidateAdded,
      highCount,
      mediumCount,
      conflicts,
      recommendations
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleSuggestInternalLinks(
  input: PlanKeywordsInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  const { path: storePath, store, exists } = await loadKeywordsStore(context, seoDir, "default-site");
  const allArticles = await listArticleMetas(context, seoDir);
  const activeArticles = allArticles.filter((article) => article.status !== "archived");
  const maxSuggestions = clampInt(input.maxSuggestions, 1, 100, 25);
  const primaryDomain = siteProfile?.primaryDomain;

  type LinkTarget = {
    key: string;
    targetUrl: string;
    articleId?: string;
    primaryKeyword: string;
    secondaryKeywords: string[];
    title?: string;
    priority: KeywordCluster["priority"];
  };

  // Build deduplicated target pool from clusters (with targetUrl) + active articles
  const targets: LinkTarget[] = [];
  const seenTargetKeys = new Set<string>();

  for (const cluster of store.clusters) {
    if (!cluster.targetUrl) continue;
    const key = canonicalUrlKey(cluster.targetUrl, primaryDomain);
    if (seenTargetKeys.has(key)) continue;
    seenTargetKeys.add(key);
    const linkedArticle = cluster.articleId ? activeArticles.find((a) => a.articleId === cluster.articleId) : undefined;
    targets.push({
      key,
      targetUrl: cluster.targetUrl,
      ...(cluster.articleId ? { articleId: cluster.articleId } : {}),
      primaryKeyword: cluster.primaryKeyword,
      secondaryKeywords: cluster.secondaryKeywords,
      ...(linkedArticle ? { title: linkedArticle.title } : {}),
      priority: cluster.priority
    });
  }

  for (const article of activeArticles) {
    const targetUrl = article.publish.publishedUrl ?? article.canonicalUrl;
    if (!targetUrl) continue;
    const key = canonicalUrlKey(targetUrl, primaryDomain);
    if (seenTargetKeys.has(key)) continue;
    seenTargetKeys.add(key);
    targets.push({
      key,
      targetUrl,
      articleId: article.articleId,
      primaryKeyword: article.targetKeyword,
      secondaryKeywords: article.secondaryKeywords,
      title: article.title,
      priority: article.status === "published" || article.status === "indexing_submitted" ? "P1" : "P2"
    });
  }

  type LinkSource = {
    label: string;
    articleId?: string;
    sourceUrl?: string;
    text: string;
    keywords: string[];
  };

  const sources: LinkSource[] = [];
  if (typeof input.articleId === "string" && input.articleId.trim()) {
    const safeId = assertSafeId(input.articleId, "articleId");
    const matched = allArticles.find((a) => a.articleId === safeId);
    if (!matched) {
      throw new SeoToolError("SEO_ARTICLE_NOT_FOUND", `Article '${safeId}' not found.`, {
        recoverable: true,
        output: { execution: "not_started", executionSettled: true, articleId: safeId }
      });
    }
    const draft = (await readTextIfExists(context, articleDraftPath(seoDir, safeId), 262144)) ?? "";
    sources.push({
      label: `article:${safeId}`,
      articleId: safeId,
      sourceUrl: matched.publish.publishedUrl ?? matched.canonicalUrl,
      text: `${matched.title}\n${matched.description}\n${draft}`,
      keywords: [matched.targetKeyword, ...matched.secondaryKeywords]
    });
  } else if (typeof input.sourceText === "string" && input.sourceText.trim()) {
    let sourceUrl: string | undefined;
    if (typeof input.sourceUrl === "string" && input.sourceUrl.trim()) {
      sourceUrl = validateTargetUrl(input.sourceUrl.trim()).normalized;
    }
    sources.push({
      label: sourceUrl ?? "supplied_text",
      ...(sourceUrl ? { sourceUrl } : {}),
      text: input.sourceText,
      keywords: []
    });
  } else {
    // Scan up to 40 active articles sequentially to stay well within capability budgets
    for (const article of activeArticles.slice(0, 40)) {
      context.signal.throwIfAborted();
      const draft = (await readTextIfExists(context, articleDraftPath(seoDir, article.articleId), 131072)) ?? "";
      sources.push({
        label: article.publish.publishedUrl ?? article.canonicalUrl ?? `article:${article.articleId}`,
        articleId: article.articleId,
        sourceUrl: article.publish.publishedUrl ?? article.canonicalUrl,
        text: `${article.title}\n${article.description}\n${draft}`,
        keywords: [article.targetKeyword, ...article.secondaryKeywords]
      });
    }
    // Also consider clusters that have a targetUrl but no article draft yet
    const representedUrls = new Set(
      sources.filter((s) => s.sourceUrl).map((s) => canonicalUrlKey(s.sourceUrl!, primaryDomain))
    );
    for (const cluster of store.clusters) {
      if (!cluster.targetUrl) continue;
      const key = canonicalUrlKey(cluster.targetUrl, primaryDomain);
      if (representedUrls.has(key)) continue;
      sources.push({
        label: cluster.targetUrl,
        ...(cluster.articleId ? { articleId: cluster.articleId } : {}),
        sourceUrl: cluster.targetUrl,
        text: [cluster.primaryKeyword, ...cluster.secondaryKeywords, cluster.notes ?? ""].join(" "),
        keywords: [cluster.primaryKeyword, ...cluster.secondaryKeywords]
      });
    }
  }

  const suggestions: Array<InternalLinkSuggestion & { _score: number }> = [];
  const dedup = new Set<string>();

  for (const source of sources) {
    context.signal.throwIfAborted();
    const existingLinks = extractExistingLinkKeys(source.text, primaryDomain);
    const sourceKey = source.sourceUrl ? canonicalUrlKey(source.sourceUrl, primaryDomain) : undefined;
    const loweredText = source.text.toLowerCase();

    for (const target of targets) {
      // Never suggest self-links
      if (source.articleId && target.articleId && source.articleId === target.articleId) continue;
      if (sourceKey && sourceKey === target.key) continue;
      // Skip already-linked targets
      if (existingLinks.has(target.key)) continue;

      const pairKey = `${source.label}=>${target.key}`;
      if (dedup.has(pairKey)) continue;

      // 1. Check direct keyword phrase mention in source text
      const candidatePhrases = [target.primaryKeyword, ...target.secondaryKeywords].filter((p) => p.trim().length >= 2);
      let directMatch: { phrase: string; isPrimary: boolean } | undefined;
      for (let i = 0; i < candidatePhrases.length; i += 1) {
        const phrase = candidatePhrases[i]!;
        if (containsKeywordPhrase(loweredText, phrase)) {
          directMatch = { phrase, isPrimary: i === 0 };
          break;
        }
      }

      if (directMatch) {
        dedup.add(pairKey);
        const priority: KeywordCluster["priority"] =
          directMatch.isPrimary && (target.priority === "P0" || target.priority === "P1") ? target.priority : "P1";
        suggestions.push({
          source: source.label,
          targetUrl: target.targetUrl,
          suggestedAnchor: directMatch.phrase,
          matchedKeyword: target.primaryKeyword,
          reason: directMatch.isPrimary
            ? `Source text explicitly mentions target primary keyword "${directMatch.phrase}" without an existing link.`
            : `Source text mentions target secondary keyword "${directMatch.phrase}" without an existing link.`,
          priority,
          _score: (directMatch.isPrimary ? 100 : 80) + (4 - PRIORITY_RANK[target.priority]) * 5
        });
        continue;
      }

      // 2. Check topical overlap between source keywords/text and target primary/secondary keywords
      let bestOverlap = 0;
      let matchedKw = target.primaryKeyword;
      for (const srcKw of source.keywords) {
        const overlap = computeKeywordOverlap(srcKw, target.primaryKeyword);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          matchedKw = target.primaryKeyword;
        }
        for (const sec of target.secondaryKeywords) {
          const secOverlap = computeKeywordOverlap(srcKw, sec);
          if (secOverlap > bestOverlap) {
            bestOverlap = secOverlap;
            matchedKw = sec;
          }
        }
      }

      if (bestOverlap >= 0.35) {
        dedup.add(pairKey);
        suggestions.push({
          source: source.label,
          targetUrl: target.targetUrl,
          suggestedAnchor: target.primaryKeyword,
          matchedKeyword: matchedKw,
          reason: `Topical keyword overlap (${bestOverlap}) between source and target cluster "${target.primaryKeyword}".`,
          priority: bestOverlap >= 0.5 ? "P1" : "P2",
          _score: Math.round(bestOverlap * 70) + (4 - PRIORITY_RANK[target.priority]) * 4
        });
      }
    }
  }

  suggestions.sort((a, b) => b._score - a._score || PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);
  const finalSuggestions: InternalLinkSuggestion[] = suggestions.slice(0, maxSuggestions).map(({ _score: _s, ...rest }) => rest);

  const summary =
    finalSuggestions.length === 0
      ? `No new internal link opportunities found across ${sources.length} source(s) and ${targets.length} target(s).`
      : `Suggested ${finalSuggestions.length} internal link opportunity(ies) across ${sources.length} source(s) and ${targets.length} target(s).`;

  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: "Internal Link Suggestions",
      items: [
        { label: "Suggestions", value: String(finalSuggestions.length) },
        { label: "Sources Checked", value: String(sources.length) },
        { label: "Candidate Targets", value: String(targets.length) },
        { label: "High Priority (P0/P1)", value: String(finalSuggestions.filter((s) => s.priority === "P0" || s.priority === "P1").length) }
      ]
    }
  ];

  if (finalSuggestions.length > 0) {
    sections.push({
      type: "table",
      title: "Recommended Internal Links",
      searchable: true,
      sortable: true,
      columns: [
        { key: "priority", label: "Priority" },
        { key: "source", label: "Source" },
        { key: "targetUrl", label: "Target URL" },
        { key: "suggestedAnchor", label: "Suggested Anchor" },
        { key: "matchedKeyword", label: "Matched Keyword" },
        { key: "reason", label: "Reason" }
      ],
      rows: finalSuggestions.slice(0, 200).map((item) => ({
        priority: item.priority,
        source: item.source,
        targetUrl: item.targetUrl,
        suggestedAnchor: item.suggestedAnchor,
        matchedKeyword: item.matchedKeyword,
        reason: item.reason
      }))
    });
  } else {
    sections.push({
      type: "callout",
      tone: "info",
      title: "No Unlinked Matches Found",
      body: "Add targetUrl values to keyword clusters in keywords.json or supply sourceText/articleId to discover additional contextual link opportunities."
    });
  }

  const presentation = buildPresentation({
    title: "Internal Link Opportunities",
    summary,
    badgeLabel: `${finalSuggestions.length} suggestions`,
    badgeTone: finalSuggestions.length > 0 ? "info" : "neutral",
    sections,
    actions: [
      ...(exists ? [{ kind: "open_file" as const, label: "Open keywords.json", path: storePath }] : []),
      {
        kind: "prefill_prompt",
        label: "Audit Link Graph",
        prompt: "Run PluginCoTreeSeoLinksCheck to verify orphan pages, broken internal links, and crawl depth."
      }
    ]
  });

  return okResult(
    {
      action: "suggest_internal_links",
      checkedSources: sources.length,
      candidateTargets: targets.length,
      suggestionCount: finalSuggestions.length,
      suggestions: finalSuggestions
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

function normalizeKeyword(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeSecondaryKeywords(raw: string[] | undefined, normalizedPrimary: string): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>([normalizedPrimary]);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    const norm = normalizeKeyword(trimmed);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
  }
  return out;
}

function validateTargetUrl(raw: string): { normalized: string; warning?: string } {
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    if (/\s/.test(raw)) {
      throw new SeoToolError("SEO_INVALID_URL", `targetUrl path must not contain whitespace: ${raw}`, {
        output: { execution: "not_started", executionSettled: true }
      });
    }
    const clean = raw.replace(/#.*$/, "").replace(/\/{2,}/g, "/");
    return { normalized: clean.length > 1 ? clean.replace(/\/+$/, "") : "/" };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new SeoToolError("SEO_INVALID_URL", `targetUrl must be a root-relative path (/...) or valid http(s) URL: ${raw}`, {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new SeoToolError("SEO_INVALID_URL", `targetUrl must use http:// or https://: ${raw}`, {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const hostCheck = isNonProductionHost(parsed.hostname);
  const pathPart = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : "/";
  const normalized = `${parsed.origin}${pathPart}${parsed.search}`;
  return {
    normalized,
    ...(hostCheck.isNonProduction
      ? {
          warning: `targetUrl points to a non-production host (${hostCheck.reason}): ${normalized}. Replace with the production domain before publishing.`
        }
      : {})
  };
}

function canonicalUrlKey(urlOrPath: string, primaryDomain?: string): string {
  const trimmed = urlOrPath.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const pathOnly = trimmed.replace(/[?#].*$/, "").replace(/\/{2,}/g, "/");
    return (pathOnly.length > 1 ? pathOnly.replace(/\/+$/, "") : "/").toLowerCase();
  }
  try {
    const parsed = new URL(trimmed);
    const pathOnly = parsed.pathname.replace(/\/{2,}/g, "/");
    const normPath = (pathOnly.length > 1 ? pathOnly.replace(/\/+$/, "") : "/").toLowerCase();
    if (primaryDomain) {
      try {
        const primaryOrigin = new URL(primaryDomain).origin.toLowerCase();
        if (parsed.origin.toLowerCase() === primaryOrigin) {
          return normPath;
        }
      } catch {
        // ignore invalid primaryDomain
      }
    }
    return `${parsed.origin.toLowerCase()}${normPath}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

function extractPathOnly(urlOrPath: string): string {
  const trimmed = urlOrPath.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    const p = trimmed.replace(/[?#].*$/, "").replace(/\/{2,}/g, "/");
    return (p.length > 1 ? p.replace(/\/+$/, "") : "/").toLowerCase();
  }
  try {
    const parsed = new URL(trimmed);
    const p = parsed.pathname.replace(/\/{2,}/g, "/");
    return (p.length > 1 ? p.replace(/\/+$/, "") : "/").toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

function urlsReferToSameTarget(left: string, right: string, primaryDomain?: string): boolean {
  const leftKey = canonicalUrlKey(left, primaryDomain);
  const rightKey = canonicalUrlKey(right, primaryDomain);
  if (leftKey === rightKey) return true;
  // If one is relative (/blog/foo) and the other is absolute (https://site.com/blog/foo), match by normalized path.
  const leftIsRel = left.trim().startsWith("/");
  const rightIsRel = right.trim().startsWith("/");
  if (leftIsRel !== rightIsRel) {
    return extractPathOnly(left) === extractPathOnly(right);
  }
  return false;
}

function extractTokensAndBigrams(phrase: string): { tokens: Set<string>; bigrams: Set<string> } {
  const norm = normalizeKeyword(phrase);
  const tokens = new Set<string>();
  const bigrams = new Set<string>();

  const latinWords = norm.match(/[a-z0-9]+/g) ?? [];
  for (const w of latinWords) tokens.add(w);
  for (let i = 0; i < latinWords.length - 1; i += 1) {
    bigrams.add(`${latinWords[i]} ${latinWords[i + 1]}`);
  }

  const cjkRuns = norm.match(/[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run);
      bigrams.add(run);
    } else {
      for (const ch of run) tokens.add(ch);
      for (let i = 0; i < run.length - 1; i += 1) {
        const bg = run.slice(i, i + 2);
        bigrams.add(bg);
      }
    }
  }
  return { tokens, bigrams };
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function computeKeywordOverlap(left: string, right: string): number {
  const a = extractTokensAndBigrams(left);
  const b = extractTokensAndBigrams(right);
  const tokenScore = jaccardSimilarity(a.tokens, b.tokens);
  const bigramScore = jaccardSimilarity(a.bigrams, b.bigrams);
  const combinedA = new Set([...a.tokens, ...a.bigrams]);
  const combinedB = new Set([...b.tokens, ...b.bigrams]);
  const combinedScore = jaccardSimilarity(combinedA, combinedB);
  return Number(Math.max(tokenScore, bigramScore, combinedScore).toFixed(3));
}

function containsKeywordPhrase(loweredText: string, phrase: string): boolean {
  const norm = normalizeKeyword(phrase);
  if (!norm) return false;
  const hasLatinBoundary = /^[a-z0-9].*[a-z0-9]$/.test(norm) || /^[a-z0-9]$/.test(norm);
  if (hasLatinBoundary) {
    const escaped = norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i").test(loweredText);
  }
  return loweredText.includes(norm);
}

function extractExistingLinkKeys(text: string, primaryDomain?: string): Set<string> {
  const keys = new Set<string>();
  const stripped = text.replace(/```[\s\S]*?```/g, " ");
  for (const match of stripped.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const href = (match[1] ?? "").trim();
    if (href && !href.startsWith("#") && !href.toLowerCase().startsWith("javascript:")) {
      keys.add(canonicalUrlKey(href, primaryDomain));
      keys.add(extractPathOnly(href));
    }
  }
  for (const match of stripped.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const href = (match[1] ?? match[2] ?? "").trim();
    if (href && !href.startsWith("#") && !href.toLowerCase().startsWith("javascript:")) {
      keys.add(canonicalUrlKey(href, primaryDomain));
      keys.add(extractPathOnly(href));
    }
  }
  return keys;
}

function stripLinkedRef(
  item: CannibalizationItemRef
): { kind: "cluster" | "article" | "candidate"; id: string; primaryKeyword: string; targetUrl?: string } {
  return {
    kind: item.kind,
    id: item.id,
    primaryKeyword: item.primaryKeyword,
    ...(item.targetUrl ? { targetUrl: item.targetUrl } : {})
  };
}

function buildCannibalizationRecommendations(conflicts: CannibalizationConflict[]): string[] {
  const recs: string[] = [];
  const exactCount = conflicts.filter((c) => c.type === "exact_primary_keyword_duplicate").length;
  const urlCount = conflicts.filter((c) => c.type === "conflicting_target_url").length;
  const overlapCount = conflicts.filter((c) => c.type === "high_keyword_overlap").length;
  if (exactCount > 0) {
    recs.push(`Resolve ${exactCount} exact primary-keyword duplicate(s): keep one canonical URL per primary keyword and redirect or retarget competing pages.`);
  }
  if (urlCount > 0) {
    recs.push(`Resolve ${urlCount} URL mapping conflict(s): align each URL to a single primary keyword cluster.`);
  }
  if (overlapCount > 0) {
    recs.push(`Review ${overlapCount} high-overlap topic pair(s) to confirm distinct search intent or consolidate into one hub page.`);
  }
  return recs;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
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
