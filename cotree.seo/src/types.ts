import type { PluginJsonValue, PluginToolResult } from "@cotree/plugin-sdk";

export type JsonValue = PluginJsonValue;
export type JsonObject = { [key: string]: JsonValue };
export type ExecutionUncertainty = NonNullable<PluginToolResult["uncertainty"]>;

export type SeoDirectoryName = ".seo" | "seo";

export type SeoSettings = {
  seoDir: SeoDirectoryName;
  siteId?: string;
  primaryDomain?: string;
  defaultLocale: string;
  timezone: string;
  maxPostsPerDay: number;
  maxKeywordDensityPct: number;
  blockerKeywordDensityPct: number;
  similarityBlockerThreshold: number;
  approvalWindowHours: number;
  dryRunDefault: boolean;
};

export type PublishAdapterKind = "git_static" | "github_pr" | "mcp_bridge" | "workspace_cli_adapter";

export type PublishAdapterConfig = {
  id: string;
  kind: PublishAdapterKind;
  targetPathTemplate?: string;
  frontmatterMapping?: Record<string, string>;
  branchPrefix?: string;
  buildVerifyCommand?: string;
  deployTrigger?: string;
  /** github_pr configuration */
  repo?: string;
  baseBranch?: string;
  mergeMethod?: "merge" | "squash" | "rebase";
  minApprovals?: number;
  allowedPathPrefixes?: string[];
  /** mcp_bridge configuration */
  serverId?: string;
  createTool?: string;
  updateTool?: string;
  probeTool?: string;
  fieldMapping?: Record<string, string>;
  /** workspace_cli_adapter configuration */
  scriptPath?: string;
  commandTemplate?: string;
  tokenEnvVar?: string;
};

export type SiteStackProfile = {
  framework: string;
  routerKind: string;
  backend: string;
  ssrCapability: "ssr" | "ssg" | "hybrid" | "csr_only" | "server_templates" | "unclassified";
  contentDir?: string;
  publicDir?: string;
  cmsHints: string[];
  ciHints: string[];
  isMonorepo: boolean;
  siteRoot?: string;
  monorepoCandidates?: string[];
  detectedAt: string;
  confidence: number;
  evidenceFiles: string[];
  existingSeoFiles: string[];
  verifiedByUser: boolean;
};

export type SiteIndexingConfig = {
  sitemapUrl?: string;
  indexNow?: {
    enabled: boolean;
    host?: string;
    key?: string;
    keyLocation?: string;
  };
  googleSearchConsole?: {
    enabled: boolean;
    property?: string;
  };
  googleIndexingApi?: {
    enabled: boolean;
    eligibleSchemaTypes: string[];
  };
  baiduPush?: {
    enabled: boolean;
    plane: "workspace_cli";
    tokenEnvVar: string;
    endpoint?: string;
  };
};

export type SiteGuardrailsConfig = {
  protectedRoutes: string[];
  maxPostsPerDay: number;
  requireHumanApproval: boolean;
  maxKeywordDensityPct: number;
  blockerKeywordDensityPct: number;
  similarityBlockerThreshold: number;
  approvalWindowHours: number;
};

export type SiteProfile = {
  schemaVersion: 1;
  siteId: string;
  primaryDomain?: string;
  defaultLocale: string;
  timezone: string;
  stack: SiteStackProfile;
  publishAdapters: PublishAdapterConfig[];
  indexing: SiteIndexingConfig;
  guardrails: SiteGuardrailsConfig;
};

export type AuditSeverity = "P0" | "P1" | "P2" | "P3";

export type AuditFinding = {
  id: string;
  severity: AuditSeverity;
  category: "indexability" | "crawlability" | "metadata" | "structured_data" | "i18n" | "performance" | "compliance" | "links";
  rule: string;
  file?: string;
  line?: number;
  url?: string;
  evidence: string;
  ownerFile?: string;
  fileGuess?: string;
  proposedChange: string;
  acceptance: string;
  rollback: string;
  fixGuidance: string;
};

export type AuditSummary = {
  schemaVersion: 1;
  auditId: string;
  kind: "static" | "runtime";
  createdAt: string;
  score: number;
  counts: Record<AuditSeverity, number>;
  scannedFiles?: number;
  url?: string;
  finalUrl?: string;
  issues: AuditFinding[];
  notes: string[];
};

export type ArticleStatus =
  | "idea"
  | "briefed"
  | "drafting"
  | "lint_failed"
  | "pending_review"
  | "changes_requested"
  | "approved"
  | "scheduled"
  | "publishing"
  | "publish_unconfirmed"
  | "published_pending_verify"
  | "published"
  | "indexing_submitted"
  | "needs_refresh"
  | "archived";

export type GuardrailViolation = {
  code: string;
  severity: "blocker" | "warning";
  category: string;
  message: string;
  evidence?: string;
  remediation: string;
};

export type GuardrailReport = {
  schemaVersion: 1;
  articleId: string;
  checkedAt: string;
  checkedContentHash: string;
  passed: boolean;
  blockerCount: number;
  warningCount: number;
  metrics: {
    wordCount: number;
    titleLength: number;
    descriptionLength: number;
    h1Count: number;
    internalLinkCount: number;
    imageCount: number;
    imagesMissingAlt: number;
    keywordDensityPct: number;
    maxSimilarityScore: number;
    mostSimilarArticleId?: string;
    dailyPublishedToday: number;
  };
  blockers: GuardrailViolation[];
  warnings: GuardrailViolation[];
};

export type ReviewApprovalRecord = {
  mode: "local_approval" | "github_pr";
  approvedContentHash: string;
  approvedAt: string;
  approvalExpiresAt: string;
  approvalReceiptId: string;
  reviewerNote?: string;
  /** github_pr specific provenance */
  repo?: string;
  prNumber?: number;
  headSha?: string;
  baseBranch?: string;
  reviewIds?: number[];
  reviewers?: string[];
  changedFiles?: string[];
};

export type ArticleScheduleRecord = {
  publishAt: string;
  timezone: string;
  automationJobId: string;
  automationRevision: number;
  adapterId: string;
  scheduledAt: string;
  nextRunAt?: string;
};

export type ArticlePublishUncertainty = ExecutionUncertainty & {
  remoteProbeHint: string;
  recordedAt: string;
};

export type ArticlePublishRecord = {
  adapterId?: string;
  publishEpoch: number;
  releaseId?: string;
  idempotencyKey?: string;
  receiptId?: string;
  mergeSha?: string;
  commitSha?: string;
  externalId?: string;
  deploymentId?: string;
  publishedUrl?: string;
  publishedAt?: string;
  verifiedAt?: string;
  indexingSubmittedAt?: string;
  uncertainty?: ArticlePublishUncertainty | null;
};

export type ArticleMeta = {
  schemaVersion: 1;
  articleId: string;
  siteId: string;
  slug: string;
  title: string;
  description: string;
  canonicalUrl: string;
  locale: string;
  targetKeyword: string;
  secondaryKeywords: string[];
  schemaType?: string;
  author?: string;
  sources: string[];
  status: ArticleStatus;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
  reviewComment?: string;
  archiveRedirectTo?: string;
  archiveGone410?: boolean;
  guardrails?: {
    passed: boolean;
    checkedContentHash: string;
    checkedAt: string;
    blockerCount: number;
    warningCount: number;
  };
  reviewApproval?: ReviewApprovalRecord | null;
  schedule?: ArticleScheduleRecord | null;
  publish: ArticlePublishRecord;
};

export type CalendarEntry = {
  articleId: string;
  slug: string;
  title: string;
  status: ArticleStatus;
  publishAt?: string;
  timezone?: string;
  automationJobId?: string;
  adapterId?: string;
  contentHash: string;
  approvedContentHash?: string;
  updatedAt: string;
};

export type CalendarIndex = {
  schemaVersion: 1;
  siteId: string;
  updatedAt: string;
  entries: CalendarEntry[];
};

export type PublishReceipt = {
  schemaVersion: 1;
  receiptId: string;
  releaseId: string;
  idempotencyKey: string;
  siteId: string;
  articleId: string;
  publishEpoch: number;
  adapterId: string;
  adapterKind: PublishAdapterKind;
  approvedContentHash: string;
  status:
    | "dispatch_intent"
    | "handoff_ready"
    | "published_pending_verify"
    | "published"
    | "publish_failed"
    | "publish_unconfirmed"
    | "reconciled_to_approved";
  recordedAt: string;
  executionSettled: boolean;
  publishedUrl?: string;
  mergeSha?: string;
  commitSha?: string;
  externalId?: string;
  deploymentId?: string;
  httpStatus?: number;
  retryAfterSec?: number;
  sourceErrorCode?: string;
  errorMessage?: string;
  uncertainty?: ArticlePublishUncertainty;
  verification?: ReleaseVerificationEvidence;
};

export type ReleaseCheckStatus = "passed" | "failed" | "not_observed" | "stale_cache";

export type ReleaseCheckItem = {
  name: "merge_or_commit" | "deployment" | "public_page" | "canonical" | "robots_indexable" | "sitemap";
  required: boolean;
  status: ReleaseCheckStatus;
  observedAt: string;
  evidence: string;
  nextAction?: string;
};

export type ReleaseVerificationEvidence = {
  releaseId: string;
  articleId: string;
  checkedAt: string;
  allRequiredPassed: boolean;
  checks: ReleaseCheckItem[];
  unsatisfiedChecks: string[];
};

export type IndexingReceipt = {
  schemaVersion: 1;
  receiptId: string;
  siteId: string;
  articleId?: string;
  releaseId?: string;
  channel: "indexnow" | "gsc_sitemap" | "gsc_inspect" | "google_indexing" | "baidu_handoff" | "baidu_recorded";
  urls: string[];
  status: "accepted" | "accepted_pending_verification" | "handoff_ready" | "rejected" | "rate_limited" | "unconfirmed" | "dry_run";
  httpStatus?: number;
  retryAfterSec?: number;
  recordedAt: string;
  evidence: string;
  warnings: string[];
  nextAction: string;
  uncertainty?: ExecutionUncertainty;
};

export type PublishPayload = {
  schemaVersion: 1;
  releaseId: string;
  idempotencyKey: string;
  siteId: string;
  articleId: string;
  publishEpoch: number;
  adapterId: string;
  adapterKind: PublishAdapterKind;
  slug: string;
  title: string;
  description: string;
  canonicalUrl: string;
  locale: string;
  targetKeyword: string;
  secondaryKeywords: string[];
  expectedContentHash: string;
  frontmatter: JsonObject;
  mappedFrontmatter: JsonObject;
  markdown: string;
  renderedDocument: string;
  jsonLd: JsonObject;
  targetPath?: string;
  generatedAt: string;
};

export type JsonRecord = Record<string, JsonValue>;

export type KeywordIntent = "informational" | "commercial" | "transactional" | "navigational";

export type KeywordCluster = {
  clusterId: string;
  primaryKeyword: string;
  secondaryKeywords: string[];
  intent: KeywordIntent;
  targetUrl?: string;
  articleId?: string;
  priority: "P0" | "P1" | "P2" | "P3";
  status: "planned" | "assigned" | "published" | "refresh_needed";
  notes?: string;
  updatedAt: string;
};

export type KeywordsStore = {
  schemaVersion: 1;
  siteId: string;
  updatedAt: string;
  clusters: KeywordCluster[];
};

export type RedirectStatusCode = 301 | 302 | 307 | 308 | 410;

export type RedirectRule = {
  id: string;
  from: string;
  to?: string;
  statusCode: RedirectStatusCode;
  reason: string;
  createdAt: string;
  updatedAt: string;
};

export type RedirectsStore = {
  schemaVersion: 1;
  siteId: string;
  updatedAt: string;
  rules: RedirectRule[];
};

export type CrawlGraphNode = {
  path: string;
  sourceFile?: string;
  title?: string;
  inboundCount: number;
  outboundCount: number;
  depthFromHome: number | null;
  isOrphan: boolean;
};

export type CrawlGraphEdge = {
  from: string;
  to: string;
  anchor: string;
  kind: "internal" | "external" | "non_crawlable" | "broken";
  sourceFile?: string;
  line?: number;
};

export type CrawlGraphSnapshot = {
  schemaVersion: 1;
  generatedAt: string;
  siteRoot?: string;
  homePath: string;
  nodeCount: number;
  edgeCount: number;
  orphanPages: string[];
  brokenLinks: Array<{ from: string; to: string; anchor: string; sourceFile?: string; line?: number }>;
  nonCrawlableLinks: Array<{ from: string; href: string; anchor: string; sourceFile?: string; line?: number }>;
  deepPages: Array<{ path: string; depth: number }>;
  anchorDistribution: Array<{ target: string; totalLinks: number; uniqueAnchors: number; genericRatio: number }>;
  nodes: CrawlGraphNode[];
  edges: CrawlGraphEdge[];
};

export type RankingSnapshotRow = {
  schemaVersion: 1;
  recordedAt: string;
  source: "gsc_api" | "csv_import" | "json_import";
  periodStart: string;
  periodEnd: string;
  page: string;
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

export type CwvSnapshotRow = {
  schemaVersion: 1;
  recordedAt: string;
  url: string;
  strategy: "mobile" | "desktop";
  scores: Record<string, number | null>;
  cwv: {
    lcpMs?: number | null;
    inpMs?: number | null;
    cls?: number | null;
    ttfbMs?: number | null;
    fcpMs?: number | null;
  };
  failingAuditCount?: number;
};

export type DecayFinding = {
  page: string;
  previousClicks: number;
  currentClicks: number;
  clickDeltaPct: number;
  previousPosition: number | null;
  currentPosition: number | null;
  positionDelta: number | null;
  matchedArticleId?: string;
  severity: "high" | "medium";
  recommendedAction: string;
};

export type StrikingDistanceOpportunity = {
  page: string;
  query: string;
  position: number;
  impressions: number;
  clicks: number;
  ctr: number;
  recommendedAction: string;
};

export type WorkbenchArticleItem = {
  articleId: string;
  slug: string;
  title: string;
  targetKeyword: string;
  canonicalUrl: string;
  status: ArticleStatus;
  contentHash: string;
  approvedContentHash?: string;
  approvalExpiresAt?: string;
  publishAt?: string;
  timezone?: string;
  automationJobId?: string;
  adapterId?: string;
  publishedUrl?: string;
  updatedAt: string;
  guardrails?: ArticleMeta["guardrails"];
  draftPath: string;
  draftExcerpt?: string;
  uncertainty?: ArticlePublishUncertainty | null;
};

export type WorkbenchSnapshot = {
  schemaVersion: 1;
  generatedAt: string;
  seoDir: SeoDirectoryName;
  settings: SeoSettings;
  siteProfile: SiteProfile | null;
  latestStaticAudit: AuditSummary | null;
  latestRuntimeAudit: AuditSummary | null;
  cwvSnapshots: CwvSnapshotRow[];
  articles: WorkbenchArticleItem[];
  calendar: CalendarIndex | null;
  publishReceipts: PublishReceipt[];
  indexingReceipts: IndexingReceipt[];
  unconfirmedPublishes: Array<{
    articleId: string;
    title: string;
    releaseId?: string;
    idempotencyKey?: string;
    adapterId?: string;
    evidence: string;
    remoteProbeHint: string;
    nextAction: string;
    recordedAt: string;
  }>;
  keywordsSummary: {
    clusterCount: number;
    assignedCount: number;
    plannedCount: number;
    refreshNeededCount: number;
  };
  redirectsSummary: {
    ruleCount: number;
  };
  crawlGraphSummary: {
    generatedAt: string;
    nodeCount: number;
    orphanCount: number;
    brokenCount: number;
    deepPageCount: number;
  } | null;
  rankingSummary: {
    rowCount: number;
    latestPeriodEnd?: string;
    totalClicks: number;
    totalImpressions: number;
  };
  latestReportPath?: string;
};
