import {
  parseToolResultPresentation,
  type ToolResultPresentation,
  type UiBlockAction,
  type UiBlockComparisonColumn,
  type UiBlockDocument,
  type UiBlockMetricItem,
  type UiBlockSection,
  type UiBlockStepItem,
  type UiBlockTableColumn,
  type UiBlockTone
} from "@cotree/plugin-sdk";

type UiBlockKvItem = Extract<UiBlockSection, { type: "kv" }>["items"][number];
import type { CsrHydrationGap } from "./html.js";
import type {
  ArticleMeta,
  ArticlePublishUncertainty,
  ArticleStatus,
  AuditSummary,
  GuardrailReport,
  IndexingReceipt,
  PublishAdapterConfig,
  PublishAdapterKind,
  ReleaseCheckItem,
  ReleaseVerificationEvidence,
  SiteStackProfile
} from "./types.js";

export function truncate(value: string, max: number): string {
  const cleaned = value.trim();
  if (max <= 0) return "";
  if (cleaned.length <= max) return cleaned;
  if (max <= 3) return cleaned.slice(0, max);
  return `${cleaned.slice(0, max - 1).trimEnd()}…`;
}

function nonEmpty(value: string | undefined | null, fallback: string, max: number): string {
  const trimmed = (value ?? "").trim();
  return truncate(trimmed.length > 0 ? trimmed : fallback, max);
}

function safeHttpUrl(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

export function buildValidatedUiBlockPresentation(
  title: string,
  summary: string,
  block: UiBlockDocument
): ToolResultPresentation | undefined {
  const candidate: ToolResultPresentation = {
    kind: "ui_block",
    title: nonEmpty(title, "SEO Tool Result", 160),
    summary: nonEmpty(summary, "SEO operation completed.", 280),
    block
  };
  return parseToolResultPresentation(candidate);
}

function scoreTone(score: number): UiBlockTone {
  if (score >= 90) return "ok";
  if (score >= 70) return "warn";
  return "bad";
}

function articleStatusTone(status: ArticleStatus | string): UiBlockTone {
  switch (status) {
    case "published":
    case "indexing_submitted":
    case "approved":
      return "ok";
    case "pending_review":
    case "scheduled":
    case "drafting":
    case "briefed":
    case "idea":
    case "publishing":
      return "info";
    case "changes_requested":
    case "published_pending_verify":
    case "needs_refresh":
      return "warn";
    case "lint_failed":
    case "publish_unconfirmed":
      return "bad";
    default:
      return "neutral";
  }
}

function cwvLcpRating(ms: number | null | undefined): { label?: string; tone: UiBlockTone } {
  if (ms === null || ms === undefined) return { tone: "neutral" };
  if (ms <= 2500) return { label: "Good", tone: "ok" };
  if (ms <= 4000) return { label: "Needs Work", tone: "warn" };
  return { label: "Poor", tone: "bad" };
}

function cwvInpRating(ms: number | null | undefined): { label?: string; tone: UiBlockTone } {
  if (ms === null || ms === undefined) return { tone: "neutral" };
  if (ms <= 200) return { label: "Good", tone: "ok" };
  if (ms <= 500) return { label: "Needs Work", tone: "warn" };
  return { label: "Poor", tone: "bad" };
}

function cwvClsRating(cls: number | null | undefined): { label?: string; tone: UiBlockTone } {
  if (cls === null || cls === undefined) return { tone: "neutral" };
  if (cls <= 0.1) return { label: "Good", tone: "ok" };
  if (cls <= 0.25) return { label: "Needs Work", tone: "warn" };
  return { label: "Poor", tone: "bad" };
}

function cwvTtfbRating(ms: number | null | undefined): { label?: string; tone: UiBlockTone } {
  if (ms === null || ms === undefined) return { tone: "neutral" };
  if (ms <= 800) return { label: "Good", tone: "ok" };
  if (ms <= 1800) return { label: "Needs Work", tone: "warn" };
  return { label: "Poor", tone: "bad" };
}

function lighthouseTone(score: number | null | undefined): UiBlockTone {
  if (score === null || score === undefined) return "neutral";
  if (score >= 90) return "ok";
  if (score >= 50) return "warn";
  return "bad";
}

function formatReleaseCheckLabel(name: ReleaseCheckItem["name"]): string {
  switch (name) {
    case "merge_or_commit":
      return "Merge / Commit Evidence";
    case "deployment":
      return "Deployment Status";
    case "public_page":
      return "Public Page Availability";
    case "canonical":
      return "Canonical Link Match";
    case "robots_indexable":
      return "Robots Indexability";
    case "sitemap":
      return "Sitemap Inclusion";
  }
}

function mapReleaseCheckStepStatus(status: ReleaseCheckItem["status"]): UiBlockStepItem["status"] {
  switch (status) {
    case "passed":
      return "done";
    case "failed":
      return "error";
    case "stale_cache":
      return "warn";
    case "not_observed":
      return "pending";
  }
}

export function buildDetectSitePresentation(params: {
  status: "detected" | "needs_confirmation";
  siteId: string;
  primaryDomain?: string;
  seoDir: string;
  profilePath?: string;
  stack: SiteStackProfile;
  recommendedAdapters: PublishAdapterConfig[];
  domainWarnings: string[];
  nextAction: string;
}): ToolResultPresentation | undefined {
  const { status, siteId, primaryDomain, seoDir, profilePath, stack, recommendedAdapters, domainWarnings, nextAction } = params;
  const confidencePct = Math.round(stack.confidence * 100);
  const ssrTone: UiBlockTone =
    stack.ssrCapability === "csr_only"
      ? "warn"
      : stack.ssrCapability === "unclassified"
        ? "neutral"
        : "ok";

  const metrics: UiBlockMetricItem[] = [
    {
      label: "Framework",
      value: nonEmpty(stack.framework, "unidentified", 80),
      hint: truncate(`Backend: ${stack.backend}`, 160)
    },
    {
      label: "SSR Capability",
      value: nonEmpty(stack.ssrCapability, "unclassified", 80),
      deltaTone: ssrTone,
      ...(stack.ssrCapability === "csr_only" ? { delta: "CSR Risk" } : {})
    },
    {
      label: "Confidence",
      value: `${confidencePct}%`,
      delta: status === "detected" ? "Confirmed" : "Needs Review",
      deltaTone: stack.confidence >= 0.75 ? "ok" : "warn"
    },
    {
      label: "Existing SEO Files",
      value: String(stack.existingSeoFiles.length),
      hint: truncate(
        stack.existingSeoFiles.length > 0 ? stack.existingSeoFiles.slice(0, 3).join(", ") : "None detected yet",
        160
      )
    }
  ];

  const domainUrl = safeHttpUrl(primaryDomain);
  const kvItems: UiBlockKvItem[] = [
    { label: "Site ID", value: nonEmpty(siteId, "default-site", 500), copyable: true },
    {
      label: "Primary Domain",
      value: nonEmpty(primaryDomain, "(not configured)", 500),
      ...(domainUrl ? { url: domainUrl } : {})
    },
    { label: "Site Root", value: nonEmpty(stack.siteRoot, ".", 500) },
    { label: "Content Dir", value: nonEmpty(stack.contentDir, "(not detected)", 500) },
    { label: "Router Kind", value: nonEmpty(stack.routerKind, "unidentified", 500) },
    {
      label: "Recommended Adapters",
      value: nonEmpty(
        recommendedAdapters.map((a) => `${a.id} (${a.kind})`).join(", "),
        "(none)",
        500
      )
    }
  ];

  if (stack.monorepoCandidates && stack.monorepoCandidates.length > 0) {
    kvItems.push({
      label: "Monorepo Candidates",
      value: truncate(stack.monorepoCandidates.join(", "), 500)
    });
  }

  const sections: UiBlockSection[] = [
    { type: "metrics", title: "Stack Fingerprint", items: metrics },
    { type: "kv", title: "Site Profile", items: kvItems }
  ];

  if (domainWarnings.length > 0 || status === "needs_confirmation") {
    const bullets: string[] = [];
    for (const warning of domainWarnings) {
      bullets.push(truncate(warning, 300));
    }
    if (status === "needs_confirmation" && stack.monorepoCandidates?.length) {
      bullets.push(
        truncate(
          `Candidate sub-apps: ${stack.monorepoCandidates.join(", ")}. Pass siteRoot when re-running detect_site.`,
          300
        )
      );
    }
    sections.push({
      type: "callout",
      tone: "warn",
      title: status === "needs_confirmation" ? "Confirmation Required" : "Domain Configuration Notice",
      body: nonEmpty(
        status === "needs_confirmation" ? nextAction : domainWarnings[0],
        "Review detected stack settings before proceeding.",
        2000
      ),
      ...(bullets.length > 0 ? { bullets: bullets.slice(0, 12) } : {})
    });
  }

  const actions: UiBlockAction[] = [];
  if (profilePath) {
    actions.push({
      kind: "open_file",
      label: `Open ${seoDir}/site.json`,
      path: truncate(profilePath, 1024),
      variant: "secondary"
    });
  }
  actions.push({
    kind: "prefill_prompt",
    label: "Run Static SEO Audit",
    prompt: stack.siteRoot
      ? `Run PluginCoTreeSeoAuditStatic with {"siteRoot":${JSON.stringify(stack.siteRoot)}} to inspect source-level P0-P3 SEO issues.`
      : "Run PluginCoTreeSeoAuditStatic to inspect source-level P0-P3 SEO issues across this workspace.",
    variant: "primary"
  });

  const title = `Site Stack Detection — ${siteId}`;
  const subtitle = `${stack.framework} · ${stack.ssrCapability} · confidence ${confidencePct}%`;
  const summaryText =
    status === "needs_confirmation"
      ? `Detected ${stack.framework} (${confidencePct}% confidence); confirmation needed.`
      : `Detected ${stack.framework} (${stack.routerKind}, ${confidencePct}% confidence).`;

  return buildValidatedUiBlockPresentation(title, summaryText, {
    version: 1,
    title: truncate(title, 160),
    subtitle: truncate(subtitle, 240),
    badge:
      status === "detected"
        ? { label: "Detected", tone: "ok" }
        : { label: "Needs Confirmation", tone: "warn" },
    sections,
    actions: actions.slice(0, 8)
  });
}

export function buildStaticAuditPresentation(params: {
  summary: AuditSummary;
  reportPath?: string;
  siteRoot?: string;
}): ToolResultPresentation | undefined {
  const { summary, reportPath, siteRoot } = params;
  const worstBadge: NonNullable<UiBlockDocument["badge"]> =
    summary.counts.P0 > 0
      ? { label: `P0 Blockers (${summary.counts.P0})`, tone: "bad" }
      : summary.counts.P1 > 0
        ? { label: `P1 Issues (${summary.counts.P1})`, tone: "warn" }
        : summary.counts.P2 > 0 || summary.counts.P3 > 0
          ? { label: `Minor Issues (${summary.counts.P2 + summary.counts.P3})`, tone: "info" }
          : { label: "Clean (100/100)", tone: "ok" };

  const metrics: UiBlockMetricItem[] = [
    {
      label: "SEO Score",
      value: `${summary.score}/100`,
      deltaTone: scoreTone(summary.score)
    },
    {
      label: "P0 Blockers",
      value: String(summary.counts.P0),
      deltaTone: summary.counts.P0 > 0 ? "bad" : "ok"
    },
    {
      label: "P1 High",
      value: String(summary.counts.P1),
      deltaTone: summary.counts.P1 > 0 ? "warn" : "ok"
    },
    {
      label: "P2 Medium",
      value: String(summary.counts.P2),
      deltaTone: summary.counts.P2 > 0 ? "info" : "neutral"
    },
    {
      label: "P3 Low",
      value: String(summary.counts.P3),
      deltaTone: "neutral"
    },
    {
      label: "Scanned Files",
      value: String(summary.scannedFiles ?? 0),
      ...(siteRoot ? { hint: truncate(`siteRoot: ${siteRoot}`, 160) } : {})
    }
  ];

  const sections: UiBlockSection[] = [{ type: "metrics", title: "Static Audit Scoreboard", items: metrics }];

  if (summary.counts.P0 > 0 || summary.counts.P1 > 0) {
    const highPriority = summary.issues.filter((i) => i.severity === "P0" || i.severity === "P1").slice(0, 6);
    sections.push({
      type: "callout",
      tone: summary.counts.P0 > 0 ? "bad" : "warn",
      title:
        summary.counts.P0 > 0
          ? "Critical P0 Indexability or Compliance Issues Detected"
          : "High-Priority P1 SEO Gaps Detected",
      body: truncate(
        `Found ${summary.counts.P0} P0 and ${summary.counts.P1} P1 static SEO findings across ${summary.scannedFiles ?? 0} scanned file(s). Fix P0/P1 findings before publishing or requesting search engine indexing.`,
        2000
      ),
      bullets: highPriority.map((issue) =>
        truncate(
          `[${issue.severity}] ${issue.rule}${issue.file ? ` (${issue.file}${issue.line ? `:${issue.line}` : ""})` : ""}: ${issue.evidence}`,
          300
        )
      )
    });
  }

  if (summary.issues.length > 0) {
    const columns: UiBlockTableColumn[] = [
      { key: "severity", label: "Severity", align: "center" },
      { key: "rule", label: "Rule" },
      { key: "location", label: "Location" },
      { key: "ownerFile", label: "Owner File" },
      { key: "proposedChange", label: "Proposed Change" }
    ];
    const rows = summary.issues.slice(0, 100).map((issue) => ({
      severity: issue.severity,
      rule: issue.rule,
      location: issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ""}` : "(site-wide)",
      ownerFile: issue.ownerFile ?? issue.fileGuess ?? "(n/a)",
      proposedChange: truncate(issue.proposedChange, 260)
    }));
    sections.push({
      type: "table",
      title: `Findings (${summary.issues.length})`,
      columns,
      rows,
      searchable: true,
      sortable: true
    });
  } else {
    sections.push({
      type: "callout",
      tone: "ok",
      title: "Zero Static SEO Issues Found",
      body: `All static SEO rules passed across ${summary.scannedFiles ?? 0} scanned file(s). Run a runtime audit against a live or local preview URL next to verify rendered DOM and HTTP headers.`
    });
  }

  const actions: UiBlockAction[] = [];
  if (reportPath) {
    actions.push({
      kind: "open_file",
      label: "Open report.md",
      path: truncate(reportPath, 1024),
      variant: "secondary"
    });
  }
  const seenFileKeys = new Set<string>();
  for (const issue of summary.issues) {
    if (actions.length >= 4) break;
    if ((issue.severity === "P0" || issue.severity === "P1") && issue.file) {
      const key = `${issue.file}:${issue.line ?? ""}`;
      if (seenFileKeys.has(key)) continue;
      seenFileKeys.add(key);
      actions.push({
        kind: "open_file",
        label: truncate(`Open ${issue.file}${issue.line ? `:${issue.line}` : ""}`, 80),
        path: truncate(issue.file, 1024),
        ...(issue.line && Number.isInteger(issue.line) && issue.line >= 1 ? { line: issue.line } : {}),
        variant: "outline"
      });
    }
  }
  if (summary.counts.P0 + summary.counts.P1 > 0) {
    const topRules = summary.issues
      .filter((i) => i.severity === "P0" || i.severity === "P1")
      .slice(0, 5)
      .map((i) => `${i.severity}:${i.rule}`)
      .join(", ");
    actions.push({
      kind: "prefill_prompt",
      label: "Fix P0/P1 Issues",
      prompt: truncate(
        `Fix the P0/P1 static SEO issues from audit ${summary.auditId} (${topRules}), then re-run PluginCoTreeSeoAuditStatic to confirm zero P0/P1 findings.`,
        4000
      ),
      variant: "primary"
    });
  } else {
    actions.push({
      kind: "prefill_prompt",
      label: "Run Runtime Audit",
      prompt: "Run PluginCoTreeSeoAuditRuntime against the running local or preview server to verify SSR HTML, canonical tags, and response headers.",
      variant: "primary"
    });
  }

  const title = `Static SEO Audit — ${summary.score}/100`;
  const subtitle = `${summary.auditId} · ${summary.scannedFiles ?? 0} files scanned${siteRoot ? ` · siteRoot ${siteRoot}` : ""}`;
  const summaryText = `Static audit ${summary.auditId}: score ${summary.score}/100 (P0:${summary.counts.P0}, P1:${summary.counts.P1}, P2:${summary.counts.P2}, P3:${summary.counts.P3}).`;

  return buildValidatedUiBlockPresentation(title, summaryText, {
    version: 1,
    title: truncate(title, 160),
    subtitle: truncate(subtitle, 240),
    badge: worstBadge,
    sections,
    actions: actions.slice(0, 8)
  });
}

export function buildRuntimeAuditPresentation(params: {
  summary: AuditSummary;
  observationSource: string;
  httpStatus?: number;
  wordCount: number;
  h1Count: number;
  jsonLdResults: Array<{ valid: boolean; types: string[] }>;
  csrHydrationGap?: CsrHydrationGap;
  reportPath?: string;
}): ToolResultPresentation | undefined {
  const { summary, observationSource, httpStatus, wordCount, h1Count, jsonLdResults, csrHydrationGap, reportPath } = params;
  const validJsonLdCount = jsonLdResults.filter((b) => b.valid).length;
  const totalJsonLdCount = jsonLdResults.length;

  const badge: NonNullable<UiBlockDocument["badge"]> = csrHydrationGap?.csrOnlyDetected
    ? { label: "CSR-Only Gap (P0)", tone: "bad" }
    : summary.counts.P0 > 0
      ? { label: `P0 Blockers (${summary.counts.P0})`, tone: "bad" }
      : summary.counts.P1 > 0
        ? { label: `P1 Issues (${summary.counts.P1})`, tone: "warn" }
        : { label: `Runtime ${summary.score}/100`, tone: "ok" };

  const httpTone: UiBlockTone =
    httpStatus === undefined ? "neutral" : httpStatus >= 200 && httpStatus < 300 ? "ok" : httpStatus >= 400 ? "bad" : "warn";

  const csrValue = csrHydrationGap
    ? csrHydrationGap.csrOnlyDetected
      ? "CSR-Only"
      : csrHydrationGap.canonicalInjectedByClient || csrHydrationGap.jsonLdInjectedByClient
        ? "Client Meta"
        : "Aligned"
    : "Not Compared";
  const csrTone: UiBlockTone = csrHydrationGap
    ? csrHydrationGap.csrOnlyDetected
      ? "bad"
      : csrHydrationGap.canonicalInjectedByClient || csrHydrationGap.jsonLdInjectedByClient
        ? "warn"
        : "ok"
    : "neutral";

  const metrics: UiBlockMetricItem[] = [
    {
      label: "Runtime Score",
      value: `${summary.score}/100`,
      deltaTone: scoreTone(summary.score)
    },
    {
      label: "HTTP Status",
      value: httpStatus !== undefined ? String(httpStatus) : "not_observed",
      deltaTone: httpTone
    },
    {
      label: "Word Count",
      value: String(wordCount),
      deltaTone: wordCount >= 100 ? "ok" : "warn"
    },
    {
      label: "H1 Count",
      value: String(h1Count),
      deltaTone: h1Count === 1 ? "ok" : "warn"
    },
    {
      label: "JSON-LD Valid",
      value: `${validJsonLdCount}/${totalJsonLdCount}`,
      deltaTone: totalJsonLdCount > 0 && validJsonLdCount === totalJsonLdCount ? "ok" : "warn"
    },
    {
      label: "CSR Gap",
      value: csrValue,
      deltaTone: csrTone
    }
  ];

  const sections: UiBlockSection[] = [{ type: "metrics", title: "Runtime Observation", items: metrics }];

  if (csrHydrationGap) {
    const columns: UiBlockComparisonColumn[] = [
      {
        title: "Raw HTML (Initial Response)",
        subtitle: "What crawlers see before JS execution",
        badge: csrHydrationGap.csrOnlyDetected ? "CSR-Only Detected" : "Server HTML",
        highlighted: csrHydrationGap.csrOnlyDetected,
        points: [
          {
            label: "Word Count",
            value: String(csrHydrationGap.rawWordCount),
            tone: csrHydrationGap.csrOnlyDetected ? "bad" : "ok"
          },
          {
            label: "H1 Heading",
            value: csrHydrationGap.rawHasH1 ? "Present" : "Missing",
            tone: csrHydrationGap.rawHasH1 ? "ok" : "bad"
          },
          {
            label: "Document Title",
            value: csrHydrationGap.rawHasTitle ? "Present" : "Missing",
            tone: csrHydrationGap.rawHasTitle ? "ok" : "warn"
          },
          {
            label: "Canonical Tag",
            value: csrHydrationGap.rawHasCanonical ? "Present" : "Missing",
            tone: csrHydrationGap.canonicalInjectedByClient ? "warn" : csrHydrationGap.rawHasCanonical ? "ok" : "neutral"
          },
          {
            label: "JSON-LD Blocks",
            value: String(csrHydrationGap.rawJsonLdCount),
            tone: csrHydrationGap.jsonLdInjectedByClient ? "warn" : "neutral"
          }
        ]
      },
      {
        title: "Rendered DOM (Post-Hydration)",
        subtitle: `Raw/Rendered ratio: ${csrHydrationGap.rawToRenderedWordRatio}`,
        badge: csrHydrationGap.csrOnlyDetected ? "JS-Dependent" : "Aligned",
        highlighted: !csrHydrationGap.csrOnlyDetected,
        points: [
          {
            label: "Word Count",
            value: `${csrHydrationGap.renderedWordCount} (+${csrHydrationGap.wordCountDelta})`,
            tone: csrHydrationGap.csrOnlyDetected ? "warn" : "ok"
          },
          {
            label: "H1 Heading",
            value: csrHydrationGap.renderedHasH1
              ? csrHydrationGap.h1InjectedByClient
                ? "Present (Client-Injected)"
                : "Present"
              : "Missing",
            tone: csrHydrationGap.h1InjectedByClient ? "warn" : csrHydrationGap.renderedHasH1 ? "ok" : "bad"
          },
          {
            label: "Document Title",
            value: csrHydrationGap.renderedHasTitle
              ? csrHydrationGap.titleChangedByClient
                ? "Present (Mutated by JS)"
                : "Present"
              : "Missing",
            tone: csrHydrationGap.titleChangedByClient ? "warn" : "ok"
          },
          {
            label: "Canonical Tag",
            value: csrHydrationGap.renderedHasCanonical
              ? csrHydrationGap.canonicalInjectedByClient
                ? "Present (Client-Injected)"
                : "Present"
              : "Missing",
            tone: csrHydrationGap.canonicalInjectedByClient ? "warn" : csrHydrationGap.renderedHasCanonical ? "ok" : "neutral"
          },
          {
            label: "JSON-LD Blocks",
            value: csrHydrationGap.jsonLdInjectedByClient
              ? `${csrHydrationGap.renderedJsonLdCount} (Client-Injected)`
              : String(csrHydrationGap.renderedJsonLdCount),
            tone: csrHydrationGap.jsonLdInjectedByClient ? "warn" : "neutral"
          }
        ]
      }
    ];
    sections.push({
      type: "comparison",
      title: "Raw HTML vs Rendered DOM",
      columns
    });
    if (csrHydrationGap.csrOnlyDetected) {
      sections.push({
        type: "callout",
        tone: "bad",
        title: "CSR-Only Hydration Gap Detected",
        body: nonEmpty(csrHydrationGap.diagnosis, "Primary content is missing from raw HTML and appears only after JS execution.", 2000)
      });
    }
  }

  if (summary.issues.length > 0) {
    const columns: UiBlockTableColumn[] = [
      { key: "severity", label: "Severity", align: "center" },
      { key: "rule", label: "Rule" },
      { key: "category", label: "Category" },
      { key: "evidence", label: "Evidence" },
      { key: "proposedChange", label: "Proposed Change" }
    ];
    const rows = summary.issues.slice(0, 100).map((issue) => ({
      severity: issue.severity,
      rule: issue.rule,
      category: issue.category,
      evidence: truncate(issue.evidence, 240),
      proposedChange: truncate(issue.proposedChange, 240)
    }));
    sections.push({
      type: "table",
      title: `Runtime Findings (${summary.issues.length})`,
      columns,
      rows,
      searchable: true,
      sortable: true
    });
  } else {
    sections.push({
      type: "callout",
      tone: "ok",
      title: "Runtime SEO Checks Passed",
      body: "No runtime indexability, metadata, or structured data issues were found in the observed response."
    });
  }

  const actions: UiBlockAction[] = [];
  if (reportPath) {
    actions.push({
      kind: "open_file",
      label: "Open runtime-report.md",
      path: truncate(reportPath, 1024),
      variant: "secondary"
    });
  }
  const targetUrl = safeHttpUrl(summary.finalUrl ?? summary.url);
  if (targetUrl) {
    actions.push({
      kind: "open_url",
      label: "Open Audited URL",
      url: targetUrl,
      variant: "outline"
    });
  }
  actions.push({
    kind: "prefill_prompt",
    label: summary.issues.length > 0 ? "Fix Runtime Gaps" : "Run PageSpeed Check",
    prompt:
      summary.issues.length > 0
        ? truncate(
            `Resolve the runtime SEO issues from ${summary.auditId} (${summary.issues
              .slice(0, 5)
              .map((i) => `${i.severity}:${i.rule}`)
              .join(", ")}), then re-run PluginCoTreeSeoAuditRuntime.`,
            4000
          )
        : targetUrl
          ? `Run PluginCoTreeSeoAuditPagespeed for ${targetUrl} to measure Core Web Vitals and Lighthouse scores.`
          : "Run PluginCoTreeSeoAuditPagespeed on the public production URL to inspect Core Web Vitals.",
    variant: "primary"
  });

  const title = `Runtime SEO Audit — ${summary.score}/100`;
  const subtitle = `${observationSource} · ${summary.finalUrl ?? summary.url ?? summary.auditId}`;
  const summaryText = `Runtime audit (${observationSource}): score ${summary.score}/100, P0:${summary.counts.P0}, P1:${summary.counts.P1}${csrHydrationGap?.csrOnlyDetected ? ", CSR-only detected" : ""}.`;

  return buildValidatedUiBlockPresentation(title, summaryText, {
    version: 1,
    title: truncate(title, 160),
    subtitle: truncate(subtitle, 240),
    badge,
    sections,
    actions: actions.slice(0, 8)
  });
}

export function buildPagespeedPresentation(params: {
  url: string;
  strategy: "mobile" | "desktop";
  scores: Record<string, number | null>;
  cwv: {
    lcpMs: number | null;
    inpMs: number | null;
    cls: number | null;
    fcpMs: number | null;
    ttfbMs: number | null;
  };
  failingAudits: Array<{ id: string; title: string; score: number; displayValue?: string }>;
  snapshotPath?: string;
  notes: string[];
}): ToolResultPresentation | undefined {
  const { url, strategy, scores, cwv, failingAudits, snapshotPath, notes } = params;
  const lcp = cwvLcpRating(cwv.lcpMs);
  const inp = cwvInpRating(cwv.inpMs);
  const cls = cwvClsRating(cwv.cls);
  const ttfb = cwvTtfbRating(cwv.ttfbMs);

  const metrics: UiBlockMetricItem[] = [
    {
      label: "Performance",
      value: scores.performance !== null && scores.performance !== undefined ? `${scores.performance}/100` : "n/a",
      deltaTone: lighthouseTone(scores.performance)
    },
    {
      label: "SEO",
      value: scores.seo !== null && scores.seo !== undefined ? `${scores.seo}/100` : "n/a",
      deltaTone: lighthouseTone(scores.seo)
    },
    {
      label: "Accessibility",
      value: scores.accessibility !== null && scores.accessibility !== undefined ? `${scores.accessibility}/100` : "n/a",
      deltaTone: lighthouseTone(scores.accessibility)
    },
    {
      label: "Best Practices",
      value:
        scores["best-practices"] !== null && scores["best-practices"] !== undefined
          ? `${scores["best-practices"]}/100`
          : "n/a",
      deltaTone: lighthouseTone(scores["best-practices"])
    },
    {
      label: "LCP",
      value: cwv.lcpMs !== null ? `${Math.round(cwv.lcpMs)} ms` : "n/a",
      ...(lcp.label ? { delta: lcp.label } : {}),
      deltaTone: lcp.tone,
      hint: "Target <= 2500 ms"
    },
    {
      label: "INP",
      value: cwv.inpMs !== null ? `${Math.round(cwv.inpMs)} ms` : "n/a",
      ...(inp.label ? { delta: inp.label } : {}),
      deltaTone: inp.tone,
      hint: "Target <= 200 ms"
    },
    {
      label: "CLS",
      value: cwv.cls !== null ? String(cwv.cls) : "n/a",
      ...(cls.label ? { delta: cls.label } : {}),
      deltaTone: cls.tone,
      hint: "Target <= 0.1"
    },
    {
      label: "TTFB",
      value: cwv.ttfbMs !== null ? `${Math.round(cwv.ttfbMs)} ms` : "n/a",
      ...(ttfb.label ? { delta: ttfb.label } : {}),
      deltaTone: ttfb.tone,
      hint: "Target <= 800 ms"
    }
  ];

  const sections: UiBlockSection[] = [
    { type: "metrics", title: `Core Web Vitals & Lighthouse (${strategy})`, items: metrics }
  ];

  const chartLabels: Array<{ key: string; label: string }> = [
    { key: "performance", label: "Performance" },
    { key: "seo", label: "SEO" },
    { key: "accessibility", label: "Accessibility" },
    { key: "best-practices", label: "Best Practices" }
  ];
  const chartData = chartLabels
    .filter((entry) => scores[entry.key] !== null && scores[entry.key] !== undefined)
    .map((entry) => ({
      category: entry.label,
      score: scores[entry.key] ?? 0
    }));

  if (chartData.length > 0) {
    sections.push({
      type: "chart",
      title: "Lighthouse Category Scores",
      description: `PageSpeed Insights v5 (${strategy}) scores on 0–100 scale.`,
      chartType: "bar",
      xKey: "category",
      series: [{ key: "score", label: "Score", color: "accent" }],
      data: chartData,
      unit: "/100",
      height: 220,
      showLegend: false
    });
  }

  if (failingAudits.length > 0) {
    const columns: UiBlockTableColumn[] = [
      { key: "id", label: "Audit ID" },
      { key: "title", label: "Opportunity / Audit" },
      { key: "score", label: "Score", align: "right" },
      { key: "displayValue", label: "Measured Value" }
    ];
    const rows = failingAudits.slice(0, 20).map((item) => ({
      id: item.id,
      title: truncate(item.title, 200),
      score: Math.round(item.score * 100),
      displayValue: item.displayValue ? truncate(item.displayValue, 120) : null
    }));
    sections.push({
      type: "table",
      title: `Top Failing Audits (${failingAudits.length})`,
      columns,
      rows,
      searchable: true,
      sortable: true
    });
  }

  if (notes.length > 0) {
    sections.push({
      type: "callout",
      tone: "info",
      title: "Measurement Notes",
      body: truncate(notes[0]!, 2000),
      ...(notes.length > 1 ? { bullets: notes.slice(1, 13).map((n) => truncate(n, 300)) } : {})
    });
  }

  const actions: UiBlockAction[] = [];
  if (snapshotPath) {
    actions.push({
      kind: "open_file",
      label: "Open CWV Snapshot",
      path: truncate(snapshotPath, 1024),
      variant: "secondary"
    });
  }
  const safeUrl = safeHttpUrl(url);
  if (safeUrl) {
    actions.push({
      kind: "open_url",
      label: "Open Tested URL",
      url: safeUrl,
      variant: "outline"
    });
  }
  const topBottlenecks = failingAudits
    .slice(0, 3)
    .map((a) => a.id)
    .join(", ");
  actions.push({
    kind: "prefill_prompt",
    label: "Optimize CWV Bottlenecks",
    prompt: truncate(
      topBottlenecks
        ? `Optimize the top PageSpeed (${strategy}) bottlenecks for ${url}: ${topBottlenecks} (LCP=${cwv.lcpMs ?? "n/a"}ms, INP=${cwv.inpMs ?? "n/a"}ms, CLS=${cwv.cls ?? "n/a"}).`
        : `Review Core Web Vitals results for ${url} (${strategy}) and identify further LCP/INP/CLS optimizations.`,
      4000
    ),
    variant: "primary"
  });

  const perfVal = scores.performance ?? null;
  const title = `PageSpeed Insights (${strategy}) — ${perfVal !== null ? `${perfVal}/100` : "Measured"}`;
  const summaryText = `PageSpeed (${strategy}) ${url}: perf=${scores.performance ?? "n/a"}, seo=${scores.seo ?? "n/a"}, LCP=${cwv.lcpMs ?? "n/a"}ms, CLS=${cwv.cls ?? "n/a"}.`;

  return buildValidatedUiBlockPresentation(title, summaryText, {
    version: 1,
    title: truncate(title, 160),
    subtitle: truncate(url, 240),
    badge: {
      label: perfVal !== null ? `Perf ${perfVal}/100` : strategy,
      tone: lighthouseTone(perfVal)
    },
    sections,
    actions: actions.slice(0, 8)
  });
}

export function buildArticleManagePresentation(
  params:
    | {
        action: "list";
        articles: Array<{
          articleId: string;
          slug: string;
          title: string;
          targetKeyword: string;
          status: ArticleStatus;
          publishAt: string | null;
          updatedAt: string;
        }>;
        statusFilter?: string;
      }
    | {
        action: "create" | "update" | "get" | "lint" | "submit_review" | "request_changes" | "archive";
        meta: ArticleMeta;
        contentHash: string;
        draftPath: string;
        qualityReportPath?: string;
        guardrails?: GuardrailReport;
        approvalInvalidated?: boolean;
        hashDriftedFromApproval?: boolean;
      }
): ToolResultPresentation | undefined {
  if (params.action === "list") {
    const { articles, statusFilter } = params;
    const pendingCount = articles.filter((a) => a.status === "pending_review").length;
    const readyCount = articles.filter((a) => a.status === "approved" || a.status === "scheduled").length;
    const liveCount = articles.filter((a) => a.status === "published" || a.status === "indexing_submitted").length;

    const metrics: UiBlockMetricItem[] = [
      { label: "Total Articles", value: String(articles.length) },
      { label: "Pending Review", value: String(pendingCount), deltaTone: pendingCount > 0 ? "info" : "neutral" },
      { label: "Approved / Scheduled", value: String(readyCount), deltaTone: readyCount > 0 ? "ok" : "neutral" },
      { label: "Published / Indexed", value: String(liveCount), deltaTone: liveCount > 0 ? "ok" : "neutral" }
    ];

    const sections: UiBlockSection[] = [{ type: "metrics", title: "Content Pipeline Overview", items: metrics }];

    if (articles.length > 0) {
      sections.push({
        type: "table",
        title: statusFilter ? `Articles (status=${statusFilter})` : `Articles (${articles.length})`,
        columns: [
          { key: "articleId", label: "Article ID" },
          { key: "title", label: "Title" },
          { key: "targetKeyword", label: "Target Keyword" },
          { key: "status", label: "Status" },
          { key: "publishAt", label: "Publish At" },
          { key: "updatedAt", label: "Updated" }
        ],
        rows: articles.slice(0, 100).map((a) => ({
          articleId: a.articleId,
          title: truncate(a.title, 120),
          targetKeyword: truncate(a.targetKeyword, 80),
          status: a.status,
          publishAt: a.publishAt ?? "—",
          updatedAt: a.updatedAt.slice(0, 16)
        })),
        searchable: true,
        sortable: true
      });
    } else {
      sections.push({
        type: "callout",
        tone: "info",
        title: "No Articles Found",
        body: statusFilter
          ? `No SEO articles match statusFilter="${statusFilter}".`
          : "No SEO articles have been created yet. Create your first brief and draft to start the review-gated publishing pipeline."
      });
    }

    const actions: UiBlockAction[] = [
      {
        kind: "prefill_prompt",
        label: "Create New Article",
        prompt: "Create a new SEO article brief and draft using PluginCoTreeSeoArticleManage (action='create').",
        variant: "primary"
      }
    ];
    const firstPending = articles.find((a) => a.status === "pending_review");
    if (firstPending) {
      actions.push({
        kind: "prefill_prompt",
        label: "Review Pending Article",
        prompt: `Inspect article "${firstPending.articleId}" with PluginCoTreeSeoArticleManage(action='get') and prepare for human approval.`,
        variant: "secondary"
      });
    }

    return buildValidatedUiBlockPresentation(
      `SEO Articles (${articles.length})`,
      `Listed ${articles.length} SEO article(s).`,
      {
        version: 1,
        title: `SEO Articles (${articles.length})`,
        subtitle: statusFilter ? `Filtered by status: ${statusFilter}` : "Managed content pipeline",
        badge: { label: `${articles.length} Total`, tone: "info" },
        sections,
        actions
      }
    );
  }

  const { action, meta, contentHash, draftPath, qualityReportPath, guardrails, approvalInvalidated, hashDriftedFromApproval } =
    params;

  const metrics: UiBlockMetricItem[] = guardrails
    ? [
        { label: "Status", value: meta.status, deltaTone: articleStatusTone(meta.status) },
        { label: "Word Count", value: String(guardrails.metrics.wordCount) },
        {
          label: "Keyword Density",
          value: `${guardrails.metrics.keywordDensityPct}%`,
          deltaTone: guardrails.metrics.keywordDensityPct > 4.5 ? "bad" : guardrails.metrics.keywordDensityPct > 2.5 ? "warn" : "ok"
        },
        {
          label: "Max Similarity",
          value: `${Math.round(guardrails.metrics.maxSimilarityScore * 100)}%`,
          deltaTone: guardrails.metrics.maxSimilarityScore >= 0.7 ? "bad" : guardrails.metrics.maxSimilarityScore >= 0.5 ? "warn" : "ok"
        },
        {
          label: "Blockers",
          value: String(guardrails.blockerCount),
          deltaTone: guardrails.blockerCount > 0 ? "bad" : "ok"
        },
        {
          label: "Warnings",
          value: String(guardrails.warningCount),
          deltaTone: guardrails.warningCount > 0 ? "warn" : "ok"
        }
      ]
    : [
        { label: "Status", value: meta.status, deltaTone: articleStatusTone(meta.status) },
        { label: "Publish Epoch", value: String(meta.publish.publishEpoch) },
        {
          label: "Blockers",
          value: String(meta.guardrails?.blockerCount ?? 0),
          deltaTone: (meta.guardrails?.blockerCount ?? 0) > 0 ? "bad" : "ok"
        },
        {
          label: "Warnings",
          value: String(meta.guardrails?.warningCount ?? 0),
          deltaTone: (meta.guardrails?.warningCount ?? 0) > 0 ? "warn" : "ok"
        }
      ];

  const canonicalHref = safeHttpUrl(meta.canonicalUrl);
  const kvItems: UiBlockKvItem[] = [
    { label: "Article ID", value: nonEmpty(meta.articleId, "article", 500), copyable: true },
    { label: "Slug", value: nonEmpty(meta.slug, "slug", 500) },
    { label: "Target Keyword", value: nonEmpty(meta.targetKeyword, "(none)", 500) },
    { label: "Content Hash", value: nonEmpty(contentHash, "(not computed)", 500), copyable: true },
    {
      label: "Canonical URL",
      value: nonEmpty(meta.canonicalUrl, "(not set)", 500),
      ...(canonicalHref ? { url: canonicalHref } : {})
    },
    { label: "Draft File", value: truncate(draftPath, 500), filePath: truncate(draftPath, 1024) }
  ];

  const sections: UiBlockSection[] = [
    { type: "metrics", title: `Article (${action})`, items: metrics },
    { type: "kv", title: "Article Metadata", items: kvItems }
  ];

  if (guardrails && (guardrails.blockerCount > 0 || guardrails.warningCount > 0)) {
    const bullets = [
      ...guardrails.blockers.map((b) => truncate(`[BLOCKER] ${b.code}: ${b.message} (${b.remediation})`, 300)),
      ...guardrails.warnings.map((w) => truncate(`[WARN] ${w.code}: ${w.message}`, 300))
    ].slice(0, 12);
    sections.push({
      type: "callout",
      tone: guardrails.blockerCount > 0 ? "bad" : "warn",
      title:
        guardrails.blockerCount > 0
          ? `Guardrail Blockers (${guardrails.blockerCount})`
          : `Guardrail Warnings (${guardrails.warningCount})`,
      body:
        guardrails.blockerCount > 0
          ? "Resolve all blocker violations in draft.md before submitting for human review."
          : "No blockers found; consider addressing warnings to strengthen search quality.",
      bullets
    });
  } else if (approvalInvalidated || hashDriftedFromApproval) {
    sections.push({
      type: "callout",
      tone: "warn",
      title: "Approval Invalidated by Content Edit",
      body: "Draft bytes changed relative to the approved contentHash. Re-run submit_review and obtain fresh human approval before scheduling or publishing."
    });
  }

  const actions: UiBlockAction[] = [
    {
      kind: "open_file",
      label: "Open draft.md",
      path: truncate(draftPath, 1024),
      variant: "secondary"
    }
  ];
  if (qualityReportPath) {
    actions.push({
      kind: "open_file",
      label: "Open quality-report.json",
      path: truncate(qualityReportPath, 1024),
      variant: "outline"
    });
  }
  if (meta.status === "pending_review") {
    actions.push({
      kind: "prefill_prompt",
      label: "Approve Article",
      prompt: `Approve article "${meta.articleId}" via PluginCoTreeSeoApproveArticle with expectedContentHash="${contentHash}" after confirming draft.md.`,
      variant: "primary"
    });
  } else if (
    meta.status === "briefed" ||
    meta.status === "drafting" ||
    meta.status === "changes_requested" ||
    meta.status === "lint_failed"
  ) {
    actions.push({
      kind: "prefill_prompt",
      label: "Submit for Review",
      prompt: `Run PluginCoTreeSeoArticleManage with {"action":"submit_review","articleId":${JSON.stringify(meta.articleId)}} to run guardrails and freeze contentHash for human review.`,
      variant: "primary"
    });
  } else if (meta.status === "approved") {
    actions.push({
      kind: "prefill_prompt",
      label: "Schedule Publish",
      prompt: `Schedule article "${meta.articleId}" for publication via PluginCoTreeSeoSchedulePublish.`,
      variant: "primary"
    });
  }

  const title = `SEO Article — ${meta.title}`;
  const summaryText = `Article ${meta.articleId} (${action}): status=${meta.status}.`;

  return buildValidatedUiBlockPresentation(title, summaryText, {
    version: 1,
    title: truncate(title, 160),
    subtitle: truncate(`${meta.articleId} · ${meta.slug}`, 240),
    badge: { label: truncate(meta.status, 48), tone: articleStatusTone(meta.status) },
    sections,
    actions: actions.slice(0, 8)
  });
}

export function buildApproveArticlePresentation(params: {
  articleId: string;
  title: string;
  mode: "local_approval" | "github_pr";
  approvedContentHash: string;
  approvedAt: string;
  approvalExpiresAt: string;
  approvalReceiptId: string;
  draftPath: string;
  headSha?: string;
  reviewers?: string[];
}): ToolResultPresentation | undefined {
  const {
    articleId,
    title,
    mode,
    approvedContentHash,
    approvalExpiresAt,
    approvalReceiptId,
    draftPath,
    headSha,
    reviewers
  } = params;

  const kvItems: UiBlockKvItem[] = [
    { label: "Article ID", value: nonEmpty(articleId, "article", 500), copyable: true },
    { label: "Approval Mode", value: mode },
    { label: "Approved Content Hash", value: nonEmpty(approvedContentHash, "(none)", 500), copyable: true },
    { label: "Approval Expires At", value: nonEmpty(approvalExpiresAt, "(none)", 500) },
    { label: "Approval Receipt ID", value: nonEmpty(approvalReceiptId, "(none)", 500), copyable: true }
  ];
  if (headSha) {
    kvItems.push({ label: "PR Head SHA", value: truncate(headSha, 500), copyable: true });
  }
  if (reviewers && reviewers.length > 0) {
    kvItems.push({ label: "Reviewers", value: truncate(reviewers.join(", "), 500) });
  }

  const steps: UiBlockStepItem[] = [
    { title: "Review & Guardrails", detail: "Draft passed content guardrails and entered pending_review.", status: "done" },
    {
      title: "Human Approval Recorded",
      detail: truncate(`Approved via ${mode} (receipt ${approvalReceiptId}).`, 400),
      status: "done"
    },
    {
      title: "Schedule or Execute Publish",
      detail: truncate(`Ready to schedule or publish exact contentHash before ${approvalExpiresAt}.`, 400),
      status: "active"
    },
    {
      title: "Verify Live Release & Submit Indexing",
      detail: "Confirm live HTML, canonical, robots, and sitemap after publish.",
      status: "pending"
    }
  ];

  const actions: UiBlockAction[] = [
    {
      kind: "prefill_prompt",
      label: "Schedule Publish",
      prompt: `Schedule approved article "${articleId}" via PluginCoTreeSeoSchedulePublish (action='schedule_article').`,
      variant: "primary"
    },
    {
      kind: "prefill_prompt",
      label: "Publish Execute Now",
      prompt: `Publish article "${articleId}" via PluginCoTreeSeoPublishExecute with {"action":"execute","articleId":${JSON.stringify(articleId)},"expectedContentHash":${JSON.stringify(approvedContentHash)}}.`,
      variant: "secondary"
    },
    {
      kind: "open_file",
      label: "Open draft.md",
      path: truncate(draftPath, 1024),
      variant: "outline"
    }
  ];

  const blockTitle = `Article Approved — ${title}`;
  return buildValidatedUiBlockPresentation(
    blockTitle,
    `Approved ${articleId} (${mode}, expires ${approvalExpiresAt}).`,
    {
      version: 1,
      title: truncate(blockTitle, 160),
      subtitle: truncate(`${articleId} · ${mode}`, 240),
      badge: { label: "Approved", tone: "ok" },
      sections: [
        { type: "kv", title: "Approval Record", items: kvItems },
        { type: "steps", title: "Release Pipeline", items: steps }
      ],
      actions
    }
  );
}

export function buildSchedulePublishPresentation(
  params:
    | {
        action: "schedule_article" | "reschedule_article" | "cancel_article";
        articleId: string;
        publishAt?: string;
        timezone?: string;
        adapterId?: string;
        automationJobId: string;
        status: string;
        executionHostAvailable?: boolean;
        calendarPath: string;
      }
    | {
        action: "schedule_maintenance";
        siteId: string;
        automationJobId: string;
        cronExpression: string;
        timezone: string;
        executionHostAvailable?: boolean;
        calendarPath: string;
      }
    | {
        action: "list";
        timezone: string;
        executionHostAvailable?: boolean;
        totalWorkspaceJobs: number;
        seoJobs: Array<{
          jobId: string;
          name: string | null;
          enabled: boolean;
          nextRunAt: string | null;
          lastRunAt: string | null;
        }>;
        calendarPath: string;
      }
    | {
        action: "run_now";
        automationJobId: string;
      }
): ToolResultPresentation | undefined {
  if (params.action === "list") {
    const sections: UiBlockSection[] = [
      {
        type: "metrics",
        title: "Host Automation Schedules",
        items: [
          { label: "SEO Jobs", value: String(params.seoJobs.length), deltaTone: params.seoJobs.length > 0 ? "ok" : "neutral" },
          { label: "Workspace Jobs", value: String(params.totalWorkspaceJobs) },
          {
            label: "Execution Host",
            value: params.executionHostAvailable ? "Online" : "Offline",
            deltaTone: params.executionHostAvailable ? "ok" : "warn"
          },
          { label: "Timezone", value: nonEmpty(params.timezone, "UTC", 80) }
        ]
      }
    ];
    if (params.seoJobs.length > 0) {
      sections.push({
        type: "table",
        title: `SEO Automation Jobs (${params.seoJobs.length})`,
        columns: [
          { key: "jobId", label: "Job ID" },
          { key: "name", label: "Name" },
          { key: "enabled", label: "Enabled", align: "center" },
          { key: "nextRunAt", label: "Next Run" },
          { key: "lastRunAt", label: "Last Run" }
        ],
        rows: params.seoJobs.slice(0, 100).map((j) => ({
          jobId: j.jobId,
          name: j.name ? truncate(j.name, 120) : "(unnamed)",
          enabled: j.enabled,
          nextRunAt: j.nextRunAt ?? "—",
          lastRunAt: j.lastRunAt ?? "—"
        })),
        searchable: true,
        sortable: true
      });
    } else {
      sections.push({
        type: "callout",
        tone: "info",
        title: "No SEO Automation Jobs Scheduled",
        body: "Use schedule_publish(action='schedule_article') after approving an article to register a host Automation job."
      });
    }
    return buildValidatedUiBlockPresentation(
      `SEO Schedules (${params.seoJobs.length})`,
      `Found ${params.seoJobs.length} SEO Automation job(s).`,
      {
        version: 1,
        title: `SEO Schedules (${params.seoJobs.length})`,
        subtitle: `Host timezone: ${params.timezone}`,
        badge: {
          label: params.executionHostAvailable ? "Host Online" : "Host Offline",
          tone: params.executionHostAvailable ? "ok" : "warn"
        },
        sections,
        actions: [
          { kind: "open_file", label: "Open calendar.json", path: truncate(params.calendarPath, 1024), variant: "secondary" }
        ]
      }
    );
  }

  if (params.action === "run_now") {
    return buildValidatedUiBlockPresentation(
      `Automation Run Triggered — ${params.automationJobId}`,
      `Submitted run_now admission for Automation job ${params.automationJobId}.`,
      {
        version: 1,
        title: truncate(`Automation Run Triggered — ${params.automationJobId}`, 160),
        badge: { label: "Admission Sent", tone: "info" },
        sections: [
          {
            type: "kv",
            title: "Trigger Receipt",
            items: [
              { label: "Automation Job ID", value: params.automationJobId, copyable: true },
              { label: "Status", value: "admission_submitted" }
            ]
          },
          {
            type: "callout",
            tone: "info",
            title: "Asynchronous Host Execution",
            body: "run_now returns an admission receipt only. Observe the target task_session or .seo/logs/publish-receipts.jsonl to confirm completion, then run verify_release."
          }
        ],
        actions: [
          {
            kind: "prefill_prompt",
            label: "Check Schedule Status",
            prompt: "Run PluginCoTreeSeoSchedulePublish with {\"action\":\"list\"} and inspect recent publish receipts.",
            variant: "primary"
          }
        ]
      }
    );
  }

  if (params.action === "schedule_maintenance") {
    return buildValidatedUiBlockPresentation(
      `Periodic SEO Publisher Scheduled — ${params.siteId}`,
      `Created periodic SEO maintenance job ${params.automationJobId} (${params.cronExpression}).`,
      {
        version: 1,
        title: truncate(`Periodic SEO Publisher — ${params.siteId}`, 160),
        subtitle: `${params.cronExpression} (${params.timezone})`,
        badge: {
          label: params.executionHostAvailable ? "Scheduled" : "Host Offline",
          tone: params.executionHostAvailable ? "ok" : "warn"
        },
        sections: [
          {
            type: "kv",
            title: "Maintenance Job",
            items: [
              { label: "Site ID", value: nonEmpty(params.siteId, "default-site", 500) },
              { label: "Automation Job ID", value: nonEmpty(params.automationJobId, "(none)", 500), copyable: true },
              { label: "Cron Expression", value: nonEmpty(params.cronExpression, "*/15 * * * *", 500) },
              { label: "Timezone", value: nonEmpty(params.timezone, "UTC", 500) },
              { label: "Host Online", value: params.executionHostAvailable ? "Yes" : "No" }
            ]
          },
          {
            type: "callout",
            tone: params.executionHostAvailable ? "info" : "warn",
            title: "Host Automation Handoff",
            body: "This cron job runs in CoTree Desktop or Serve (task_session) and only dispatches already-approved due articles. Attach prerunScriptRecipe via CLI or Desktop Automation settings for zero-model skip when no articles are due."
          }
        ],
        actions: [
          { kind: "open_file", label: "Open calendar.json", path: truncate(params.calendarPath, 1024), variant: "secondary" },
          {
            kind: "prefill_prompt",
            label: "Run Maintenance Now",
            prompt: `Run PluginCoTreeSeoSchedulePublish with {"action":"run_now","jobId":${JSON.stringify(params.automationJobId)}}.`,
            variant: "primary"
          }
        ]
      }
    );
  }

  const { action, articleId, publishAt, timezone, adapterId, automationJobId, status, executionHostAvailable, calendarPath } =
    params;
  const kvItems: UiBlockKvItem[] = [
    { label: "Article ID", value: nonEmpty(articleId, "article", 500), copyable: true },
    { label: "Publish At", value: nonEmpty(publishAt, "(cancelled)", 500) },
    { label: "Timezone", value: nonEmpty(timezone, "(default)", 500) },
    { label: "Adapter ID", value: nonEmpty(adapterId, "(default)", 500) },
    { label: "Automation Job ID", value: nonEmpty(automationJobId, "(none)", 500), copyable: true },
    { label: "Status", value: nonEmpty(status, "scheduled", 500) }
  ];

  const isCancelled = action === "cancel_article";
  const sections: UiBlockSection[] = [
    { type: "kv", title: "Schedule Details", items: kvItems },
    {
      type: "callout",
      tone: isCancelled ? "info" : executionHostAvailable === false ? "warn" : "info",
      title: isCancelled ? "Schedule Cancelled" : "Host Automation Handoff",
      body: isCancelled
        ? `Automation job ${automationJobId} has been removed. Article returned to status "${status}".`
        : `Registered with CoTree host Automation (task_session) and has NOT published yet. Execution requires CoTree Desktop or Serve to stay online; if offline at publishAt, the host catches up once on restart.`
    }
  ];

  const actions: UiBlockAction[] = [
    { kind: "open_file", label: "Open calendar.json", path: truncate(calendarPath, 1024), variant: "secondary" },
    {
      kind: "prefill_prompt",
      label: isCancelled ? "Reschedule Article" : "Run Scheduled Job Now",
      prompt: isCancelled
        ? `Schedule article "${articleId}" via PluginCoTreeSeoSchedulePublish.`
        : `Trigger Automation job "${automationJobId}" now via PluginCoTreeSeoSchedulePublish({"action":"run_now","jobId":${JSON.stringify(automationJobId)}}), or check status with {"action":"list"}.`,
      variant: "primary"
    }
  ];

  const title = isCancelled ? `Schedule Cancelled — ${articleId}` : `Publish Scheduled — ${articleId}`;
  return buildValidatedUiBlockPresentation(
    title,
    isCancelled
      ? `Cancelled scheduled job ${automationJobId} for ${articleId}.`
      : `Scheduled ${articleId} for ${publishAt ?? "future run"} (job ${automationJobId}).`,
    {
      version: 1,
      title: truncate(title, 160),
      subtitle: truncate(publishAt ? `${publishAt} (${timezone ?? "local"})` : `Status: ${status}`, 240),
      badge: isCancelled
        ? { label: "Cancelled", tone: "neutral" }
        : { label: executionHostAvailable === false ? "Host Offline" : "Scheduled", tone: executionHostAvailable === false ? "warn" : "ok" },
      sections,
      actions
    }
  );
}

export function buildPublishExecutePresentation(
  params:
    | {
        mode: "batch_due";
        checkedAt: string;
        dueCount: number;
        processed: Array<{ articleId: string; ok: boolean; errorCode?: string; errorMessage?: string }>;
        ledgerPath: string;
      }
    | {
        mode: "single";
        articleId: string;
        status:
          | "published_pending_verify"
          | "handoff_ready"
          | "publish_unconfirmed"
          | "published"
          | "dry_run_ok"
          | "publish_failed"
          | "reconciled_to_approved"
          | ArticleStatus;
        releaseId: string;
        adapterId?: string;
        adapterKind?: PublishAdapterKind | string;
        idempotencyKey?: string;
        publishedUrl?: string;
        receiptId?: string;
        executionSettled: boolean;
        idempotentReplay?: boolean;
        mergeSha?: string;
        handoffPlanPath?: string;
        handoffSteps?: string[];
        ledgerPath: string;
        uncertainty?: ArticlePublishUncertainty;
        nextAction?: string;
      }
): ToolResultPresentation | undefined {
  if (params.mode === "batch_due") {
    const succeeded = params.processed.filter((p) => p.ok).length;
    const failed = params.processed.length - succeeded;
    const sections: UiBlockSection[] = [
      {
        type: "metrics",
        title: "Scheduled Batch Execution",
        items: [
          { label: "Due Articles", value: String(params.dueCount) },
          { label: "Succeeded", value: String(succeeded), deltaTone: succeeded > 0 ? "ok" : "neutral" },
          { label: "Failed / Blocked", value: String(failed), deltaTone: failed > 0 ? "bad" : "ok" }
        ]
      }
    ];
    if (params.processed.length > 0) {
      sections.push({
        type: "table",
        title: "Batch Results",
        columns: [
          { key: "articleId", label: "Article ID" },
          { key: "ok", label: "OK", align: "center" },
          { key: "detail", label: "Detail" }
        ],
        rows: params.processed.slice(0, 100).map((p) => ({
          articleId: p.articleId,
          ok: p.ok,
          detail: p.ok ? "Dispatched" : truncate(`${p.errorCode ?? "ERROR"}: ${p.errorMessage ?? ""}`, 200)
        })),
        searchable: true,
        sortable: true
      });
    } else {
      sections.push({
        type: "callout",
        tone: "info",
        title: "No Due Articles",
        body: `Checked at ${params.checkedAt}; no scheduled articles were due for publishing.`
      });
    }
    return buildValidatedUiBlockPresentation(
      `Batch Publish — ${params.dueCount} Due`,
      `Processed ${params.dueCount} due scheduled article(s) (${succeeded} ok, ${failed} failed).`,
      {
        version: 1,
        title: `Batch Publish — ${params.dueCount} Due`,
        subtitle: `Checked at ${params.checkedAt}`,
        badge: { label: failed > 0 ? `${failed} Failed` : `${succeeded} Processed`, tone: failed > 0 ? "warn" : "ok" },
        sections,
        actions: [
          { kind: "open_file", label: "Open Publish Ledger", path: truncate(params.ledgerPath, 1024), variant: "secondary" },
          {
            kind: "prefill_prompt",
            label: "Verify Dispatched Releases",
            prompt: "Run PluginCoTreeSeoVerifyRelease for each dispatched article to confirm live HTML, canonical, and sitemap.",
            variant: "primary"
          }
        ]
      }
    );
  }

  const {
    articleId,
    status,
    releaseId,
    adapterId,
    adapterKind,
    idempotencyKey,
    publishedUrl,
    receiptId,
    executionSettled,
    idempotentReplay,
    mergeSha,
    handoffPlanPath,
    handoffSteps,
    ledgerPath,
    uncertainty,
    nextAction
  } = params;

  const badgeMap: Record<string, { label: string; tone: UiBlockTone }> = {
    published: { label: "Published", tone: "ok" },
    published_pending_verify: { label: "Pending Verify", tone: "warn" },
    handoff_ready: { label: "Handoff Ready", tone: "info" },
    publish_unconfirmed: { label: "Publish Unconfirmed", tone: "bad" },
    dry_run_ok: { label: "Dry Run OK", tone: "info" },
    publish_failed: { label: "Publish Failed", tone: "bad" },
    reconciled_to_approved: { label: "Reconciled", tone: "ok" }
  };
  const badge = badgeMap[status] ?? { label: truncate(status, 48), tone: "info" as UiBlockTone };

  const metrics: UiBlockMetricItem[] = [
    { label: "Status", value: nonEmpty(status, "dispatched", 80), deltaTone: badge.tone },
    { label: "Adapter", value: nonEmpty(adapterKind ?? adapterId, "git_static", 80) },
    {
      label: "Execution Settled",
      value: executionSettled ? "Yes" : "No (Unconfirmed)",
      deltaTone: executionSettled ? "ok" : "bad"
    }
  ];
  if (idempotentReplay) {
    metrics.push({ label: "Idempotency", value: "Replayed Receipt", deltaTone: "info" });
  }

  const publishedHref = safeHttpUrl(publishedUrl);
  const kvItems: UiBlockKvItem[] = [
    { label: "Release ID", value: nonEmpty(releaseId, "(none)", 500), copyable: true },
    { label: "Adapter Kind", value: nonEmpty(adapterKind ?? adapterId, "git_static", 500) },
    { label: "Idempotency Key", value: nonEmpty(idempotencyKey, "(none)", 500), copyable: true },
    {
      label: "Published URL",
      value: nonEmpty(publishedUrl, "(not set)", 500),
      ...(publishedHref ? { url: publishedHref } : {})
    },
    { label: "Execution Settled", value: executionSettled ? "true" : "false" }
  ];
  if (receiptId) kvItems.push({ label: "Receipt ID", value: receiptId, copyable: true });
  if (mergeSha) kvItems.push({ label: "Merge SHA", value: mergeSha, copyable: true });

  const sections: UiBlockSection[] = [
    { type: "metrics", title: "Publish Dispatch Summary", items: metrics },
    { type: "kv", title: "Release Ledger Fields", items: kvItems }
  ];

  if (status === "publish_unconfirmed") {
    const bullets: string[] = [];
    if (uncertainty?.remoteProbeHint) {
      bullets.push(truncate(`Remote Probe Hint: ${uncertainty.remoteProbeHint}`, 300));
    }
    if (uncertainty?.nextAction) {
      bullets.push(truncate(`Next Action: ${uncertainty.nextAction}`, 300));
    }
    sections.push({
      type: "callout",
      tone: "bad",
      title: "Publish Unconfirmed — Do NOT Blindly Retry",
      body: nonEmpty(
        uncertainty?.evidence,
        "Remote publish outcome could not be confirmed after dispatch. Probe remote state read-only and call publish_execute(action='reconcile_unconfirmed').",
        2000
      ),
      ...(bullets.length > 0 ? { bullets } : {})
    });
  } else if (status === "handoff_ready") {
    sections.push({
      type: "callout",
      tone: "info",
      title: "Plane C Handoff Staged",
      body: "Publish payload and rendered document are staged under publish-queue. Complete the host execution steps below and then record the handoff receipt.",
      ...(handoffSteps && handoffSteps.length > 0
        ? { bullets: handoffSteps.slice(0, 12).map((s) => truncate(s, 300)) }
        : {})
    });
  } else if (status === "published_pending_verify") {
    sections.push({
      type: "callout",
      tone: "warn",
      title: "Verification Required Before Marking Published",
      body: nonEmpty(
        nextAction,
        "Dispatch completed, which does NOT prove deployment or public visibility. Run PluginCoTreeSeoVerifyRelease to confirm live HTML, canonical, robots, and sitemap.",
        2000
      )
    });
  }

  const actions: UiBlockAction[] = [];
  if (handoffPlanPath) {
    actions.push({
      kind: "open_file",
      label: "Open handoff-plan.json",
      path: truncate(handoffPlanPath, 1024),
      variant: "secondary"
    });
  }
  actions.push({
    kind: "open_file",
    label: "Open Publish Ledger",
    path: truncate(ledgerPath, 1024),
    variant: handoffPlanPath ? "outline" : "secondary"
  });

  if (status === "publish_unconfirmed") {
    actions.push({
      kind: "prefill_prompt",
      label: "Reconcile Unconfirmed Publish",
      prompt: truncate(
        `Probe the remote publish target read-only (${uncertainty?.remoteProbeHint ?? "check git/PR/CMS"}), then run PluginCoTreeSeoPublishExecute with {"action":"reconcile_unconfirmed","articleId":${JSON.stringify(articleId)}}.`,
        4000
      ),
      variant: "primary"
    });
  } else if (status === "published_pending_verify") {
    actions.push({
      kind: "prefill_prompt",
      label: "Verify Live Release",
      prompt: `Run PluginCoTreeSeoVerifyRelease with {"articleId":${JSON.stringify(articleId)},"releaseId":${JSON.stringify(releaseId)}} to verify live HTML, canonical, robots, and sitemap.`,
      variant: "primary"
    });
  } else if (status === "handoff_ready") {
    actions.push({
      kind: "prefill_prompt",
      label: "Record Handoff Receipt",
      prompt: `After completing the Plane C publish handoff for "${articleId}", call PluginCoTreeSeoPublishExecute with {"action":"record_handoff_receipt","articleId":${JSON.stringify(articleId)}}.`,
      variant: "primary"
    });
  } else if (status === "published") {
    actions.push({
      kind: "prefill_prompt",
      label: "Submit Indexing",
      prompt: `Run PluginCoTreeSeoSubmitIndexing for verified article "${articleId}" (e.g. channel='indexnow' or 'gsc_sitemap').`,
      variant: "primary"
    });
  }

  const title = `Publish Execute — ${articleId}`;
  return buildValidatedUiBlockPresentation(
    title,
    `Publish ${articleId}: status=${status}, releaseId=${releaseId}, settled=${executionSettled}.`,
    {
      version: 1,
      title: truncate(title, 160),
      subtitle: truncate(`${releaseId} · ${adapterKind ?? adapterId ?? "adapter"}`, 240),
      badge,
      sections,
      actions: actions.slice(0, 8)
    }
  );
}

export function buildVerifyReleasePresentation(params: {
  articleId: string;
  releaseId: string;
  publicUrl: string;
  sitemapUrl?: string;
  status: string;
  verification: ReleaseVerificationEvidence;
  ledgerPath: string;
}): ToolResultPresentation | undefined {
  const { articleId, releaseId, publicUrl, sitemapUrl, status, verification, ledgerPath } = params;
  const requiredChecks = verification.checks.filter((c) => c.required);
  const requiredPassed = requiredChecks.filter((c) => c.status === "passed").length;
  const totalPassed = verification.checks.filter((c) => c.status === "passed").length;

  const metrics: UiBlockMetricItem[] = [
    {
      label: "Required Passed",
      value: `${requiredPassed}/${requiredChecks.length}`,
      deltaTone: verification.allRequiredPassed ? "ok" : "warn"
    },
    {
      label: "All Passed",
      value: verification.allRequiredPassed ? "Yes" : "No",
      deltaTone: verification.allRequiredPassed ? "ok" : "warn"
    },
    {
      label: "Total Checks",
      value: `${totalPassed}/${verification.checks.length}`
    },
    {
      label: "Release Status",
      value: nonEmpty(status, "published_pending_verify", 80),
      deltaTone: verification.allRequiredPassed ? "ok" : "warn"
    }
  ];

  const steps: UiBlockStepItem[] = verification.checks.slice(0, 16).map((check) => ({
    title: truncate(`${formatReleaseCheckLabel(check.name)}${check.required ? "" : " (Optional)"}`, 120),
    detail: truncate(
      `${check.status}: ${check.evidence}${check.nextAction ? ` — ${check.nextAction}` : ""}`,
      400
    ),
    status: mapReleaseCheckStepStatus(check.status)
  }));

  const publicHref = safeHttpUrl(publicUrl);
  const sitemapHref = safeHttpUrl(sitemapUrl);
  const kvItems: UiBlockKvItem[] = [
    { label: "Article ID", value: nonEmpty(articleId, "article", 500), copyable: true },
    { label: "Release ID", value: nonEmpty(releaseId, "(none)", 500), copyable: true },
    {
      label: "Public URL",
      value: nonEmpty(publicUrl, "(not set)", 500),
      ...(publicHref ? { url: publicHref } : {})
    },
    {
      label: "Sitemap URL",
      value: nonEmpty(sitemapUrl, "(not configured)", 500),
      ...(sitemapHref ? { url: sitemapHref } : {})
    }
  ];

  const actions: UiBlockAction[] = [];
  if (verification.allRequiredPassed) {
    actions.push({
      kind: "prefill_prompt",
      label: "Submit Indexing",
      prompt: `Submit verified article "${articleId}" for search engine discovery using PluginCoTreeSeoSubmitIndexing (channel='indexnow' or 'gsc_sitemap').`,
      variant: "primary"
    });
  } else {
    actions.push({
      kind: "prefill_prompt",
      label: "Fix & Re-verify Release",
      prompt: truncate(
        `Resolve the unsatisfied release checks for "${articleId}" (${verification.unsatisfiedChecks.join(", ")}), then re-run PluginCoTreeSeoVerifyRelease with releaseId="${releaseId}".`,
        4000
      ),
      variant: "primary"
    });
  }
  if (publicHref) {
    actions.push({
      kind: "open_url",
      label: "Open Public URL",
      url: publicHref,
      variant: "outline"
    });
  }
  actions.push({
    kind: "open_file",
    label: "Open Publish Ledger",
    path: truncate(ledgerPath, 1024),
    variant: "secondary"
  });

  const title = `Release Verification — ${articleId}`;
  return buildValidatedUiBlockPresentation(
    title,
    verification.allRequiredPassed
      ? `Release ${releaseId} passed all ${requiredChecks.length} required checks.`
      : `Release ${releaseId} pending verification (${verification.unsatisfiedChecks.join(", ")}).`,
    {
      version: 1,
      title: truncate(title, 160),
      subtitle: truncate(`${releaseId} · ${publicUrl}`, 240),
      badge: verification.allRequiredPassed
        ? { label: "Verified Published", tone: "ok" }
        : { label: "Pending Verify", tone: "warn" },
      sections: [
        { type: "metrics", title: "Verification Summary", items: metrics },
        { type: "steps", title: "Release Checks", items: steps },
        { type: "kv", title: "Release Target", items: kvItems }
      ],
      actions: actions.slice(0, 8)
    }
  );
}

export function buildSubmitIndexingPresentation(params: {
  channel: IndexingReceipt["channel"] | string;
  status: IndexingReceipt["status"] | string;
  urls: string[];
  httpStatus?: number;
  receiptId?: string;
  warnings?: string[];
  nextAction?: string;
  ledgerPath: string;
  urlsFilePath?: string;
}): ToolResultPresentation | undefined {
  const { channel, status, urls, httpStatus, receiptId, warnings = [], nextAction, ledgerPath, urlsFilePath } = params;

  const badgeTone: UiBlockTone =
    status === "accepted"
      ? "ok"
      : status === "accepted_pending_verification" || status === "handoff_ready" || status === "dry_run"
        ? "info"
        : status === "rejected"
          ? "bad"
          : "warn";

  const metrics: UiBlockMetricItem[] = [
    { label: "Channel", value: nonEmpty(channel, "indexnow", 80) },
    { label: "Status", value: nonEmpty(status, "accepted", 80), deltaTone: badgeTone },
    { label: "URL Count", value: String(urls.length) },
    {
      label: "HTTP Status",
      value: httpStatus !== undefined ? String(httpStatus) : "n/a",
      deltaTone: httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300 ? "ok" : "neutral"
    }
  ];

  const bullets: string[] = warnings.map((w) => truncate(w, 300));
  if (nextAction) bullets.push(truncate(nextAction, 300));

  const sections: UiBlockSection[] = [
    { type: "metrics", title: "Indexing Submission", items: metrics },
    {
      type: "callout",
      tone: warnings.length > 0 ? "warn" : "info",
      title: "Submission Receipt != Indexed != Ranked",
      body: "An indexing API receipt confirms notification delivery only. It does NOT guarantee crawling, search index inclusion, or organic ranking. Verify actual coverage later via Google Search Console URL Inspection.",
      ...(bullets.length > 0 ? { bullets: bullets.slice(0, 12) } : {})
    }
  ];

  const kvItems: UiBlockKvItem[] = [
    { label: "Channel", value: nonEmpty(channel, "indexnow", 500) },
    { label: "Receipt ID", value: nonEmpty(receiptId, "(dry_run)", 500), copyable: Boolean(receiptId) }
  ];
  if (urlsFilePath) {
    kvItems.push({ label: "URL Batch File", value: truncate(urlsFilePath, 500), filePath: truncate(urlsFilePath, 1024) });
  }
  if (urls.length === 1) {
    const singleHref = safeHttpUrl(urls[0]);
    kvItems.push({
      label: "Submitted URL",
      value: truncate(urls[0]!, 500),
      ...(singleHref ? { url: singleHref } : {})
    });
  }
  sections.push({ type: "kv", title: "Submission Details", items: kvItems });

  if (urls.length > 1) {
    sections.push({
      type: "table",
      title: `Submitted URLs (${urls.length})`,
      columns: [
        { key: "index", label: "#", align: "right" },
        { key: "url", label: "URL" }
      ],
      rows: urls.slice(0, 200).map((url, idx) => ({
        index: idx + 1,
        url: truncate(url, 500)
      })),
      searchable: true,
      sortable: false
    });
  }

  const actions: UiBlockAction[] = [
    {
      kind: "open_file",
      label: "Open Indexing Ledger",
      path: truncate(ledgerPath, 1024),
      variant: "secondary"
    }
  ];
  if (urlsFilePath) {
    actions.push({
      kind: "open_file",
      label: "Open URL Batch File",
      path: truncate(urlsFilePath, 1024),
      variant: "outline"
    });
  }
  if (channel === "baidu_handoff") {
    actions.push({
      kind: "prefill_prompt",
      label: "Record Baidu Receipt",
      prompt: "After running the Plane C Baidu push command, record the response via PluginCoTreeSeoSubmitIndexing(channel='baidu_record_receipt').",
      variant: "primary"
    });
  } else if (urls[0]) {
    actions.push({
      kind: "prefill_prompt",
      label: "Inspect GSC Index Status",
      prompt: `Run PluginCoTreeSeoSubmitIndexing with {"channel":"gsc_inspect","urls":[${JSON.stringify(urls[0])}]} to inspect Google's recorded indexation state.`,
      variant: "primary"
    });
  }

  const title = `Indexing Submission — ${channel}`;
  return buildValidatedUiBlockPresentation(
    title,
    `Indexing (${channel}): ${status}, ${urls.length} URL(s)${httpStatus !== undefined ? `, HTTP ${httpStatus}` : ""}.`,
    {
      version: 1,
      title: truncate(title, 160),
      subtitle: truncate(`${urls.length} URL(s) · receipt ${receiptId ?? "dry_run"}`, 240),
      badge: { label: truncate(status, 48), tone: badgeTone },
      sections,
      actions: actions.slice(0, 8)
    }
  );
}
