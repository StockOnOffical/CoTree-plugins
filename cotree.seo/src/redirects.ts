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
  SeoToolError,
  assertSafeId,
  createShortId,
  isNonProductionHost,
  isRecord,
  nowIso,
  okResult
} from "./shared.js";
import {
  listArticleMetas,
  loadSiteProfile,
  readJsonIfExists,
  resolveEffectiveSettings,
  seoPath,
  writeJsonGuarded
} from "./storage.js";
import type {
  ArticleMeta,
  JsonObject,
  RedirectRule,
  RedirectStatusCode,
  RedirectsStore,
  SeoDirectoryName,
  SiteProfile
} from "./types.js";

export type ExportRedirectFormat = "nextjs" | "nuxt" | "nginx" | "netlify" | "vercel" | "all";

export type RedirectManageInput = {
  action: "list" | "upsert" | "remove" | "validate" | "export";
  id?: string;
  from?: string;
  to?: string;
  statusCode?: RedirectStatusCode;
  reason?: string;
  extraRules?: Array<{
    id?: string;
    from: string;
    to?: string;
    statusCode?: RedirectStatusCode;
    reason?: string;
  }>;
  format?: ExportRedirectFormat;
};

type RedirectValidationIssue = {
  code:
    | "self_redirect"
    | "redirect_loop"
    | "redirect_chain"
    | "duplicate_from"
    | "non_production_host"
    | "gone_410_with_target"
    | "archived_article_missing_redirect";
  severity: "high" | "medium";
  from: string;
  to?: string;
  ruleIds: string[];
  hops?: string[];
  suggestedTo?: string;
  message: string;
  remediation: string;
};

type RedirectValidationReport = {
  valid: boolean;
  totalRules: number;
  highCount: number;
  mediumCount: number;
  issues: RedirectValidationIssue[];
  loops: Array<{ cycle: string[]; ruleIds: string[] }>;
  chains: Array<{ from: string; hops: string[]; suggestedTo: string; ruleIds: string[] }>;
  missingArchiveRedirects: Array<{ articleId: string; from: string; suggestedTo?: string; suggestedStatusCode: 301 | 410 }>;
};

const VALID_STATUS_CODES = new Set<RedirectStatusCode>([301, 302, 307, 308, 410]);
const VALID_EXPORT_FORMATS = new Set<ExportRedirectFormat>(["nextjs", "nuxt", "nginx", "netlify", "vercel", "all"]);

export async function runRedirectManage(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as RedirectManageInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);
  const siteId = siteProfile?.siteId ?? settings.siteId ?? "default-site";

  switch (input.action) {
    case "list":
      return handleListRedirects(context, seoDir);
    case "upsert":
      return handleUpsertRedirect(input, context, seoDir, siteId, siteProfile);
    case "remove":
      return handleRemoveRedirect(input, context, seoDir, siteId);
    case "validate":
      return handleValidateRedirects(input, context, seoDir, siteProfile);
    case "export":
      return handleExportRedirects(input, context, seoDir, siteProfile);
    default:
      throw new SeoToolError(
        "SEO_INVALID_ACTION",
        `Unsupported redirect_manage action: ${String(input.action)}. Expected list|upsert|remove|validate|export.`,
        { output: { execution: "not_started", executionSettled: true } }
      );
  }
}

async function loadRedirectsStore(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string
): Promise<{ path: string; store: RedirectsStore; exists: boolean }> {
  const storePath = seoPath(seoDir, "redirects.json");
  const existing = await readJsonIfExists<RedirectsStore>(context, storePath);
  if (existing && Array.isArray(existing.rules)) {
    return { path: storePath, store: existing, exists: true };
  }
  return {
    path: storePath,
    store: {
      schemaVersion: SCHEMA_VERSION,
      siteId,
      updatedAt: nowIso(),
      rules: []
    },
    exists: false
  };
}

async function handleListRedirects(context: PluginToolContext, seoDir: SeoDirectoryName): Promise<PluginToolResult> {
  const { path: storePath, store, exists } = await loadRedirectsStore(context, seoDir, "default-site");
  const countsByStatusCode = countByStatusCode(store.rules);
  const summary = `Listed ${store.rules.length} redirect/410 rule(s) from ${storePath}.`;

  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: "Redirect Rules Summary",
      items: [
        { label: "Total Rules", value: String(store.rules.length) },
        { label: "301 Permanent", value: String(countsByStatusCode["301"]) },
        { label: "308 Permanent", value: String(countsByStatusCode["308"]) },
        { label: "410 Gone", value: String(countsByStatusCode["410"]) },
        { label: "302 / 307 Temp", value: String(countsByStatusCode["302"] + countsByStatusCode["307"]) }
      ]
    },
    {
      type: "table",
      title: "Configured Rules",
      searchable: true,
      sortable: true,
      columns: [
        { key: "id", label: "Rule ID" },
        { key: "from", label: "From" },
        { key: "to", label: "To" },
        { key: "statusCode", label: "HTTP", align: "right" },
        { key: "reason", label: "Reason" },
        { key: "updatedAt", label: "Updated" }
      ],
      rows: store.rules.slice(0, 200).map((rule) => ({
        id: rule.id,
        from: rule.from,
        to: rule.statusCode === 410 ? "(410 Gone)" : rule.to ?? "-",
        statusCode: rule.statusCode,
        reason: rule.reason,
        updatedAt: rule.updatedAt.slice(0, 10)
      }))
    }
  ];

  const presentation = buildPresentation({
    title: "SEO Redirects & 410 Rules",
    summary,
    badgeLabel: `${store.rules.length} rules`,
    badgeTone: store.rules.length > 0 ? "info" : "neutral",
    sections,
    actions: [
      ...(exists ? [{ kind: "open_file" as const, label: "Open redirects.json", path: storePath }] : []),
      {
        kind: "prefill_prompt",
        label: "Validate Redirect Graph",
        prompt: "Run PluginCoTreeSeoRedirectManage with action='validate' to check for redirect loops, chains, and missing archived-article redirects."
      }
    ]
  });

  return okResult(
    {
      action: "list",
      storePath,
      storeExists: exists,
      totalCount: store.rules.length,
      countsByStatusCode,
      rules: store.rules
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleUpsertRedirect(
  input: RedirectManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  if (typeof input.from !== "string" || !input.from.trim()) {
    throw new SeoToolError("SEO_REDIRECT_INVALID_PATH", "upsert requires a root-relative 'from' path starting with '/'.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const normalizedFrom = normalizeFromPath(input.from);
  const statusCode: RedirectStatusCode = input.statusCode ?? 301;
  if (!VALID_STATUS_CODES.has(statusCode)) {
    throw new SeoToolError(
      "SEO_INVALID_INPUT",
      `Unsupported statusCode '${String(input.statusCode)}'. Expected 301|302|307|308|410.`,
      { output: { execution: "not_started", executionSettled: true } }
    );
  }

  const warnings: string[] = [];
  let normalizedTo: string | undefined;
  if (statusCode === 410) {
    if (typeof input.to === "string" && input.to.trim()) {
      warnings.push("Ignored 'to' destination on HTTP 410 Gone rule because 410 responses do not redirect.");
    }
  } else {
    if (typeof input.to !== "string" || !input.to.trim()) {
      throw new SeoToolError(
        "SEO_REDIRECT_TARGET_REQUIRED",
        `HTTP ${statusCode} redirect requires a 'to' destination (root-relative '/...' or absolute https:// URL).`,
        { output: { execution: "not_started", executionSettled: true } }
      );
    }
    const validatedTarget = normalizeToTarget(input.to);
    normalizedTo = validatedTarget.normalized;
    if (validatedTarget.warning) warnings.push(validatedTarget.warning);

    const resolvedToPath = resolveInternalPath(normalizedTo, siteProfile?.primaryDomain);
    if (resolvedToPath !== undefined && resolvedToPath === normalizedFrom) {
      throw new SeoToolError(
        "SEO_REDIRECT_SELF_LOOP",
        `Refused direct self-redirect: '${normalizedFrom}' redirects to itself ('${normalizedTo}').`,
        {
          recoverable: true,
          remedy: "Set 'to' to a different destination path or remove the redundant redirect.",
          output: { execution: "not_started", executionSettled: true, from: normalizedFrom, to: normalizedTo }
        }
      );
    }
  }

  const reason =
    typeof input.reason === "string" && input.reason.trim()
      ? input.reason.trim()
      : statusCode === 410
        ? "Content permanently removed (410 Gone)"
        : "SEO URL migration";

  const { path: storePath, store } = await loadRedirectsStore(context, seoDir, siteId);
  const now = nowIso();

  let matchIndex = -1;
  if (input.id) {
    const safeId = assertSafeId(input.id, "id");
    matchIndex = store.rules.findIndex((rule) => rule.id === safeId);
  }
  if (matchIndex === -1) {
    matchIndex = store.rules.findIndex((rule) => normalizeFromPathSafe(rule.from) === normalizedFrom);
  }

  const existingRule = matchIndex >= 0 ? store.rules[matchIndex] : undefined;
  const ruleId = input.id ? assertSafeId(input.id, "id") : existingRule?.id ?? createShortId("redir");
  const nextRule: RedirectRule = {
    id: ruleId,
    from: normalizedFrom,
    ...(normalizedTo !== undefined ? { to: normalizedTo } : {}),
    statusCode,
    reason,
    createdAt: existingRule?.createdAt ?? now,
    updatedAt: now
  };

  if (matchIndex >= 0) {
    store.rules[matchIndex] = nextRule;
  } else {
    store.rules.push(nextRule);
  }
  store.siteId = siteId;
  store.updatedAt = now;
  await writeJsonGuarded(context, storePath, store);

  const articles = await listArticleMetas(context, seoDir);
  const validation = analyzeRedirectGraph(store.rules, articles, siteProfile?.primaryDomain);
  for (const issue of validation.issues) {
    if (issue.ruleIds.includes(ruleId) || issue.from === normalizedFrom) {
      warnings.push(`[${issue.severity.toUpperCase()}] ${issue.message}`);
    }
  }

  const created = matchIndex === -1;
  const summary = `${created ? "Created" : "Updated"} ${statusCode} rule '${ruleId}': ${normalizedFrom}${normalizedTo ? ` -> ${normalizedTo}` : " (410 Gone)"}${warnings.length ? ` (${warnings.length} warning(s))` : ""}.`;

  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      items: [
        { label: "Operation", value: created ? "Created" : "Updated" },
        { label: "Status Code", value: String(statusCode) },
        { label: "Total Rules", value: String(store.rules.length) },
        { label: "Graph Issues", value: String(validation.issues.length), deltaTone: validation.highCount > 0 ? "bad" : validation.mediumCount > 0 ? "warn" : "ok" }
      ]
    },
    {
      type: "kv",
      title: "Rule Details",
      items: [
        { label: "Rule ID", value: ruleId, copyable: true },
        { label: "From", value: truncate(normalizedFrom, 480) },
        { label: "To", value: normalizedTo ? truncate(normalizedTo, 480) : "(410 Gone)" },
        { label: "Reason", value: truncate(reason, 480) }
      ]
    },
    ...(warnings.length > 0
      ? [
          {
            type: "callout" as const,
            tone: validation.highCount > 0 ? ("bad" as const) : ("warn" as const),
            title: "Redirect Validation Warnings",
            body: "Immediate graph checks detected potential loop, chain, or host issues.",
            bullets: warnings.slice(0, 12).map((w) => truncate(w, 290))
          }
        ]
      : [])
  ];

  const presentation = buildPresentation({
    title: `${created ? "Created" : "Updated"} Redirect Rule`,
    summary,
    badgeLabel: warnings.length > 0 ? `${warnings.length} warnings` : `${statusCode} Saved`,
    badgeTone: validation.highCount > 0 ? "bad" : warnings.length > 0 ? "warn" : "ok",
    sections,
    actions: [
      { kind: "open_file", label: "Open redirects.json", path: storePath },
      {
        kind: "prefill_prompt",
        label: "Export Config Snippets",
        prompt: "Run PluginCoTreeSeoRedirectManage with action='export' to generate read-only framework redirect configuration snippets."
      }
    ]
  });

  return okResult(
    {
      action: "upsert",
      created,
      rule: nextRule,
      warnings,
      validation,
      totalRules: store.rules.length,
      storePath
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleRemoveRedirect(
  input: RedirectManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string
): Promise<PluginToolResult> {
  const hasId = typeof input.id === "string" && input.id.trim().length > 0;
  const hasFrom = typeof input.from === "string" && input.from.trim().length > 0;
  if (!hasId && !hasFrom) {
    throw new SeoToolError("SEO_INVALID_INPUT", "remove requires either 'id' or 'from'.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }

  const { path: storePath, store, exists } = await loadRedirectsStore(context, seoDir, siteId);
  const safeId = hasId ? assertSafeId(input.id!, "id") : undefined;
  const normalizedFrom = hasFrom ? normalizeFromPath(input.from!) : undefined;

  const idx = store.rules.findIndex(
    (rule) =>
      (safeId !== undefined && rule.id === safeId) ||
      (normalizedFrom !== undefined && normalizeFromPathSafe(rule.from) === normalizedFrom)
  );
  if (!exists || idx === -1) {
    throw new SeoToolError(
      "SEO_REDIRECT_NOT_FOUND",
      `Redirect rule not found (${safeId ? `id=${safeId}` : `from=${normalizedFrom}`}).`,
      {
        recoverable: true,
        remedy: "Call redirect_manage(action='list') to inspect existing redirect rules.",
        output: { execution: "not_started", executionSettled: true }
      }
    );
  }

  const [removed] = store.rules.splice(idx, 1);
  store.updatedAt = nowIso();
  await writeJsonGuarded(context, storePath, store);

  const summary = `Removed redirect rule '${removed!.id}' (${removed!.from}). ${store.rules.length} rule(s) remaining.`;
  const presentation = buildPresentation({
    title: "Removed Redirect Rule",
    summary,
    badgeLabel: "Removed",
    badgeTone: "neutral",
    sections: [
      {
        type: "metrics",
        items: [
          { label: "Removed Rule", value: truncate(removed!.id, 76) },
          { label: "Remaining Rules", value: String(store.rules.length) }
        ]
      },
      {
        type: "kv",
        items: [
          { label: "From", value: truncate(removed!.from, 480) },
          { label: "Previous To", value: removed!.to ? truncate(removed!.to, 480) : "(410 Gone)" },
          { label: "Status Code", value: String(removed!.statusCode) }
        ]
      }
    ],
    actions: [{ kind: "open_file", label: "Open redirects.json", path: storePath }]
  });

  return okResult(
    {
      action: "remove",
      removed: true,
      removedRule: removed!,
      remainingCount: store.rules.length,
      storePath
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleValidateRedirects(
  input: RedirectManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  const { path: storePath, store, exists } = await loadRedirectsStore(context, seoDir, "default-site");
  const combinedRules: RedirectRule[] = [...store.rules];

  if (Array.isArray(input.extraRules)) {
    const now = nowIso();
    for (let i = 0; i < input.extraRules.length; i += 1) {
      const extra = input.extraRules[i]!;
      if (typeof extra?.from !== "string" || !extra.from.trim()) continue;
      const code: RedirectStatusCode =
        extra.statusCode && VALID_STATUS_CODES.has(extra.statusCode) ? extra.statusCode : 301;
      combinedRules.push({
        id: extra.id?.trim() || `extra_${i + 1}`,
        from: normalizeFromPathSafe(extra.from),
        ...(typeof extra.to === "string" && extra.to.trim() ? { to: extra.to.trim() } : {}),
        statusCode: code,
        reason: extra.reason?.trim() || "Supplied candidate rule",
        createdAt: now,
        updatedAt: now
      });
    }
  }

  const articles = await listArticleMetas(context, seoDir);
  const report = analyzeRedirectGraph(combinedRules, articles, siteProfile?.primaryDomain);

  const summary = report.valid
    ? `Validated ${report.totalRules} redirect rule(s): no loops, chains, duplicates, or missing archive redirects detected.`
    : `Redirect validation found ${report.issues.length} issue(s) (high=${report.highCount}, medium=${report.mediumCount}, loops=${report.loops.length}, chains=${report.chains.length}).`;

  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: "Redirect Graph Health",
      items: [
        { label: "Total Rules", value: String(report.totalRules) },
        { label: "High Issues", value: String(report.highCount), deltaTone: report.highCount > 0 ? "bad" : "ok" },
        { label: "Loops", value: String(report.loops.length), deltaTone: report.loops.length > 0 ? "bad" : "ok" },
        { label: "Chains", value: String(report.chains.length), deltaTone: report.chains.length > 0 ? "warn" : "ok" },
        {
          label: "Missing Archive Rules",
          value: String(report.missingArchiveRedirects.length),
          deltaTone: report.missingArchiveRedirects.length > 0 ? "warn" : "ok"
        }
      ]
    },
    {
      type: "callout",
      tone: report.highCount > 0 ? "bad" : report.mediumCount > 0 ? "warn" : "ok",
      title: report.valid ? "Redirect Graph Clean" : "Redirect Defects Detected",
      body: report.valid
        ? "All configured redirects resolve in a single hop without loops, self-redirects, or non-production hosts."
        : "Fix high-severity loops/self-redirects and flatten multi-hop chains before exporting to production config.",
      ...(report.issues.length > 0
        ? { bullets: report.issues.slice(0, 8).map((issue) => truncate(`[${issue.severity.toUpperCase()}] ${issue.message}`, 290)) }
        : {})
    }
  ];

  if (report.issues.length > 0) {
    sections.push({
      type: "table",
      title: "Validation Issues",
      searchable: true,
      sortable: true,
      columns: [
        { key: "severity", label: "Severity" },
        { key: "code", label: "Issue" },
        { key: "from", label: "From" },
        { key: "detail", label: "Detail" },
        { key: "remediation", label: "Remediation" }
      ],
      rows: report.issues.slice(0, 200).map((issue) => ({
        severity: issue.severity.toUpperCase(),
        code: issue.code,
        from: issue.from,
        detail: issue.hops ? issue.hops.join(" -> ") : issue.to ?? "-",
        remediation: issue.remediation
      }))
    });
  }

  const presentation = buildPresentation({
    title: "Redirect Graph Validation",
    summary,
    badgeLabel: report.valid ? "Valid" : `${report.issues.length} issues`,
    badgeTone: report.highCount > 0 ? "bad" : report.mediumCount > 0 ? "warn" : "ok",
    sections,
    actions: [
      ...(exists ? [{ kind: "open_file" as const, label: "Open redirects.json", path: storePath }] : []),
      {
        kind: "prefill_prompt",
        label: "Export Snippets",
        prompt: "Run PluginCoTreeSeoRedirectManage with action='export' after fixing any loops or chains."
      }
    ]
  });

  return okResult(
    {
      action: "validate",
      storePath,
      ...report
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

async function handleExportRedirects(
  input: RedirectManageInput,
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteProfile: SiteProfile | undefined
): Promise<PluginToolResult> {
  const format: ExportRedirectFormat = input.format ?? inferExportFormat(siteProfile?.stack.framework);
  if (!VALID_EXPORT_FORMATS.has(format)) {
    throw new SeoToolError(
      "SEO_INVALID_INPUT",
      `Unsupported export format '${String(input.format)}'. Expected nextjs|nuxt|nginx|netlify|vercel|all.`,
      { output: { execution: "not_started", executionSettled: true } }
    );
  }

  const { path: storePath, store, exists } = await loadRedirectsStore(context, seoDir, "default-site");
  const articles = await listArticleMetas(context, seoDir);
  const validation = analyzeRedirectGraph(store.rules, articles, siteProfile?.primaryDomain);

  const formatsToGenerate: Array<Exclude<ExportRedirectFormat, "all">> =
    format === "all" ? ["nextjs", "nuxt", "nginx", "netlify", "vercel"] : [format];

  const snippets: Record<string, string> = {};
  for (const target of formatsToGenerate) {
    snippets[target] = generateSnippet(target, store.rules);
  }

  const validationWarnings = validation.issues
    .filter((issue) => issue.code === "redirect_loop" || issue.code === "self_redirect" || issue.code === "redirect_chain" || issue.code === "non_production_host")
    .map((issue) => `[${issue.severity.toUpperCase()}] ${issue.message}`);

  const summary = `Generated read-only redirect configuration snippet(s) for ${format} (${store.rules.length} rule(s))${validationWarnings.length ? ` with ${validationWarnings.length} validation warning(s)` : ""}.`;

  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: "Redirect Export Summary",
      items: [
        { label: "Format", value: format },
        { label: "Rules Exported", value: String(store.rules.length) },
        { label: "Write Mode", value: "Read-Only Snippet" },
        { label: "Validation Warnings", value: String(validationWarnings.length), deltaTone: validationWarnings.length > 0 ? "warn" : "ok" }
      ]
    },
    {
      type: "callout",
      tone: validationWarnings.length > 0 ? "warn" : "info",
      title: validationWarnings.length > 0 ? "Review Validation Warnings Before Applying" : "Read-Only Export",
      body:
        "This tool never modifies your application's next.config, nuxt.config, nginx.conf, vercel.json, or _redirects directly. Review the generated snippet and apply it through version control.",
      ...(validationWarnings.length > 0
        ? { bullets: validationWarnings.slice(0, 10).map((w) => truncate(w, 290)) }
        : {})
    }
  ];

  if (store.rules.length > 0) {
    sections.push({
      type: "table",
      title: "Exported Rules",
      searchable: true,
      sortable: true,
      columns: [
        { key: "from", label: "From" },
        { key: "to", label: "To" },
        { key: "statusCode", label: "HTTP", align: "right" },
        { key: "reason", label: "Reason" }
      ],
      rows: store.rules.slice(0, 200).map((rule) => ({
        from: rule.from,
        to: rule.statusCode === 410 ? "(410 Gone)" : rule.to ?? "-",
        statusCode: rule.statusCode,
        reason: rule.reason
      }))
    });
  }

  const actions: UiBlockAction[] = [];
  if (format !== "all") {
    const singleSnippet = snippets[format] ?? "";
    if (singleSnippet.length > 0 && singleSnippet.length <= 32768) {
      actions.push({
        kind: "copy_text",
        label: `Copy ${format} Snippet`,
        text: singleSnippet
      });
    }
  }
  if (exists) {
    actions.push({ kind: "open_file", label: "Open redirects.json", path: storePath });
  }

  const presentation = buildPresentation({
    title: `Redirect Config Export (${format})`,
    summary,
    badgeLabel: validationWarnings.length > 0 ? `${validationWarnings.length} warnings` : "Read-Only",
    badgeTone: validationWarnings.length > 0 ? "warn" : "info",
    sections,
    actions
  });

  return okResult(
    {
      action: "export",
      format,
      readOnly: true,
      ruleCount: store.rules.length,
      snippets,
      validationWarnings,
      hasUnresolvedLoopsOrChains: validation.loops.length > 0 || validation.chains.length > 0,
      notice: "Read-only export: no business configuration files were modified. Review and apply snippets via git."
    } as unknown as JsonObject,
    summary,
    { ...(presentation ? { presentation } : {}) }
  );
}

function analyzeRedirectGraph(
  rules: RedirectRule[],
  articles: ArticleMeta[],
  primaryDomain?: string
): RedirectValidationReport {
  const issues: RedirectValidationIssue[] = [];
  const loops: Array<{ cycle: string[]; ruleIds: string[] }> = [];
  const chains: Array<{ from: string; hops: string[]; suggestedTo: string; ruleIds: string[] }> = [];
  const missingArchiveRedirects: Array<{
    articleId: string;
    from: string;
    suggestedTo?: string;
    suggestedStatusCode: 301 | 410;
  }> = [];

  const rulesByFrom = new Map<string, RedirectRule[]>();
  for (const rule of rules) {
    const normFrom = normalizeFromPathSafe(rule.from);
    const list = rulesByFrom.get(normFrom) ?? [];
    list.push(rule);
    rulesByFrom.set(normFrom, list);
  }

  // 1. Duplicate `from` paths
  for (const [fromPath, matching] of rulesByFrom.entries()) {
    if (matching.length > 1) {
      issues.push({
        code: "duplicate_from",
        severity: "high",
        from: fromPath,
        ruleIds: matching.map((r) => r.id),
        message: `Duplicate redirect rules (${matching.length}) defined for source path '${fromPath}'.`,
        remediation: "Keep a single authoritative rule per source path."
      });
    }
  }

  // Build primary edge map (first rule per normalized `from` for graph traversal)
  const edgeByFrom = new Map<string, { rule: RedirectRule; toRaw: string; toInternalPath?: string }>();
  for (const rule of rules) {
    const normFrom = normalizeFromPathSafe(rule.from);

    // 2. 410 with `to` target
    if (rule.statusCode === 410) {
      if (typeof rule.to === "string" && rule.to.trim()) {
        issues.push({
          code: "gone_410_with_target",
          severity: "medium",
          from: normFrom,
          to: rule.to,
          ruleIds: [rule.id],
          message: `HTTP 410 Gone rule '${rule.id}' for '${normFrom}' still specifies a 'to' target ('${rule.to}').`,
          remediation: "Remove the 'to' property for 410 Gone rules or change statusCode to 301/308 if redirecting."
        });
      }
      continue;
    }

    if (!rule.to) continue;

    // 3. Non-production host check
    if (/^https?:\/\//i.test(rule.to)) {
      try {
        const parsed = new URL(rule.to);
        const hostCheck = isNonProductionHost(parsed.hostname);
        if (hostCheck.isNonProduction) {
          issues.push({
            code: "non_production_host",
            severity: "high",
            from: normFrom,
            to: rule.to,
            ruleIds: [rule.id],
            message: `Redirect '${rule.id}' (${normFrom}) points to non-production host (${hostCheck.reason}): ${rule.to}`,
            remediation: "Replace destination with a root-relative path or the verified production HTTPS origin."
          });
        }
      } catch {
        // invalid URL already surfaced elsewhere
      }
    }

    const toInternalPath = resolveInternalPath(rule.to, primaryDomain);

    // 4. Self-redirect
    if (toInternalPath !== undefined && toInternalPath === normFrom) {
      issues.push({
        code: "self_redirect",
        severity: "high",
        from: normFrom,
        to: rule.to,
        ruleIds: [rule.id],
        message: `Self-redirect loop detected on '${normFrom}' (rule '${rule.id}').`,
        remediation: "Remove this rule or update 'to' to a different destination."
      });
      continue;
    }

    if (!edgeByFrom.has(normFrom)) {
      edgeByFrom.set(normFrom, {
        rule,
        toRaw: rule.to,
        ...(toInternalPath !== undefined ? { toInternalPath } : {})
      });
    }
  }

  // 5. Cycle detection (loops) & chain detection
  const reportedCycleKeys = new Set<string>();
  const nodesInCycles = new Set<string>();

  for (const startPath of edgeByFrom.keys()) {
    const visitedIndex = new Map<string, number>();
    const pathNodes: string[] = [startPath];
    const pathRuleIds: string[] = [];
    visitedIndex.set(startPath, 0);

    let current: string | undefined = startPath;
    let steps = 0;
    const maxSteps = edgeByFrom.size + 2;

    while (current !== undefined && steps < maxSteps) {
      const edge = edgeByFrom.get(current);
      if (!edge) break;
      pathRuleIds.push(edge.rule.id);
      const nextInternal = edge.toInternalPath;
      if (nextInternal === undefined) {
        pathNodes.push(edge.toRaw);
        break;
      }

      if (visitedIndex.has(nextInternal)) {
        const cycleStart = visitedIndex.get(nextInternal)!;
        const cycleNodes = [...pathNodes.slice(cycleStart), nextInternal];
        const cycleRules = pathRuleIds.slice(cycleStart);
        const canonicalKey = canonicalCycleKey(cycleNodes.slice(0, -1));
        for (const node of cycleNodes.slice(0, -1)) nodesInCycles.add(node);
        if (!reportedCycleKeys.has(canonicalKey)) {
          reportedCycleKeys.add(canonicalKey);
          loops.push({ cycle: cycleNodes, ruleIds: cycleRules });
          issues.push({
            code: "redirect_loop",
            severity: "high",
            from: cycleNodes[0]!,
            ruleIds: cycleRules,
            hops: cycleNodes,
            message: `Redirect loop detected: ${cycleNodes.join(" -> ")}`,
            remediation: "Break the cycle so every source resolves directly to a non-redirecting final URL."
          });
        }
        break;
      }

      visitedIndex.set(nextInternal, pathNodes.length);
      pathNodes.push(nextInternal);
      current = nextInternal;
      steps += 1;
    }

    // If not ending in a cycle and traversed >= 2 redirect edges (3+ nodes in chain), report chain
    const endedInCycle =
      pathNodes.length >= 2 &&
      nodesInCycles.has(pathNodes[pathNodes.length - 1]!) &&
      edgeByFrom.has(pathNodes[pathNodes.length - 1]!);

    if (!endedInCycle && pathRuleIds.length >= 2 && !nodesInCycles.has(startPath)) {
      const finalTarget = pathNodes[pathNodes.length - 1]!;
      chains.push({
        from: startPath,
        hops: pathNodes,
        suggestedTo: finalTarget,
        ruleIds: pathRuleIds
      });
      issues.push({
        code: "redirect_chain",
        severity: "medium",
        from: startPath,
        to: finalTarget,
        ruleIds: pathRuleIds,
        hops: pathNodes,
        suggestedTo: finalTarget,
        message: `Redirect chain (${pathRuleIds.length} hops): ${pathNodes.join(" -> ")}.`,
        remediation: `Flatten '${startPath}' to redirect directly to '${finalTarget}'.`
      });
    }
  }

  // 6. Archived articles in .seo/articles/ with archiveRedirectTo or archiveGone410 missing from redirects.json
  for (const article of articles) {
    if (article.status !== "archived") continue;
    const articlePath = resolveInternalPath(article.publish.publishedUrl ?? article.canonicalUrl, primaryDomain) ?? `/blog/${article.slug}`;
    const existingRules = rulesByFrom.get(articlePath);
    if (article.archiveRedirectTo) {
      const hasRedirect = existingRules?.some((r) => r.statusCode !== 410);
      if (!hasRedirect) {
        missingArchiveRedirects.push({
          articleId: article.articleId,
          from: articlePath,
          suggestedTo: article.archiveRedirectTo,
          suggestedStatusCode: 301
        });
        issues.push({
          code: "archived_article_missing_redirect",
          severity: "medium",
          from: articlePath,
          to: article.archiveRedirectTo,
          ruleIds: [],
          suggestedTo: article.archiveRedirectTo,
          message: `Archived article '${article.articleId}' (${articlePath}) specifies archiveRedirectTo '${article.archiveRedirectTo}' which is missing from redirects.json.`,
          remediation: `Add a 301 redirect rule from '${articlePath}' to '${article.archiveRedirectTo}'.`
        });
      }
    } else if (article.archiveGone410) {
      const has410 = existingRules?.some((r) => r.statusCode === 410);
      if (!has410) {
        missingArchiveRedirects.push({
          articleId: article.articleId,
          from: articlePath,
          suggestedStatusCode: 410
        });
        issues.push({
          code: "archived_article_missing_redirect",
          severity: "medium",
          from: articlePath,
          ruleIds: [],
          message: `Archived article '${article.articleId}' (${articlePath}) is marked archiveGone410=true but lacks a 410 rule in redirects.json.`,
          remediation: `Add a 410 Gone rule for '${articlePath}' via redirect_manage(action='upsert', statusCode=410).`
        });
      }
    }
  }

  issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "high" ? -1 : 1));
  const highCount = issues.filter((i) => i.severity === "high").length;
  const mediumCount = issues.filter((i) => i.severity === "medium").length;

  return {
    valid: highCount === 0 && mediumCount === 0,
    totalRules: rules.length,
    highCount,
    mediumCount,
    issues,
    loops,
    chains,
    missingArchiveRedirects
  };
}

function generateSnippet(format: Exclude<ExportRedirectFormat, "all">, rules: RedirectRule[]): string {
  const redirectRules = rules.filter((r) => r.statusCode !== 410 && Boolean(r.to));
  const goneRules = rules.filter((r) => r.statusCode === 410);

  if (format === "nextjs") {
    const entries = redirectRules.map((r) => {
      const permanent = r.statusCode === 301 || r.statusCode === 308;
      return `      { source: ${JSON.stringify(r.from)}, destination: ${JSON.stringify(r.to)}, ${
        r.statusCode === 301 || r.statusCode === 302
          ? `statusCode: ${r.statusCode}`
          : `permanent: ${permanent}`
      } }`;
    });
    const lines = [
      "// next.config.mjs (read-only generated snippet)",
      "export default {",
      "  async redirects() {",
      "    return [",
      entries.join(",\n"),
      "    ];",
      "  }",
      "};"
    ];
    if (goneRules.length > 0) {
      lines.push(
        "",
        "// HTTP 410 Gone paths (handle in Next.js middleware.ts):",
        `const GONE_PATHS = new Set(${JSON.stringify(goneRules.map((r) => r.from))});`
      );
    }
    return `${lines.join("\n")}\n`;
  }

  if (format === "nuxt") {
    const entries = redirectRules.map(
      (r) => `    ${JSON.stringify(r.from)}: { redirect: { to: ${JSON.stringify(r.to)}, statusCode: ${r.statusCode} } }`
    );
    const lines = [
      "// nuxt.config.ts (read-only generated snippet)",
      "export default defineNuxtConfig({",
      "  routeRules: {",
      entries.join(",\n"),
      "  }",
      "});"
    ];
    if (goneRules.length > 0) {
      lines.push(
        "",
        "// HTTP 410 Gone paths (handle via Nitro server middleware):",
        `// ${goneRules.map((r) => r.from).join(", ")}`
      );
    }
    return `${lines.join("\n")}\n`;
  }

  if (format === "nginx") {
    const lines = ["# nginx server block snippet (read-only generated snippet)"];
    for (const r of rules) {
      if (r.statusCode === 410) {
        lines.push(`location = ${r.from} { return 410; }`);
      } else if (r.to) {
        lines.push(`location = ${r.from} { return ${r.statusCode} ${r.to}; }`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  if (format === "netlify") {
    const lines = ["# _redirects (read-only generated snippet)"];
    for (const r of rules) {
      if (r.statusCode === 410) {
        lines.push(`${r.from} /410.html 410!`);
      } else if (r.to) {
        lines.push(`${r.from} ${r.to} ${r.statusCode}!`);
      }
    }
    return `${lines.join("\n")}\n`;
  }

  // vercel
  const vercelRedirects = redirectRules.map((r) => ({
    source: r.from,
    destination: r.to,
    statusCode: r.statusCode
  }));
  const vercelObj: Record<string, unknown> = { redirects: vercelRedirects };
  const body = JSON.stringify(vercelObj, null, 2);
  if (goneRules.length > 0) {
    return `// vercel.json snippet (410 Gone paths require Edge Middleware: ${goneRules.map((r) => r.from).join(", ")})\n${body}\n`;
  }
  return `${body}\n`;
}

function inferExportFormat(framework?: string): ExportRedirectFormat {
  const f = (framework ?? "").toLowerCase();
  if (f.includes("next")) return "nextjs";
  if (f.includes("nuxt")) return "nuxt";
  return "all";
}

function normalizeFromPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || /\s/.test(trimmed)) {
    throw new SeoToolError(
      "SEO_REDIRECT_INVALID_PATH",
      `Redirect 'from' must start with '/' (not '//') and contain no whitespace: ${raw}`,
      { output: { execution: "not_started", executionSettled: true } }
    );
  }
  const withoutHash = trimmed.replace(/#.*$/, "");
  const [pathPart, queryPart] = withoutHash.split("?", 2);
  const collapsed = (pathPart ?? "/").replace(/\/{2,}/g, "/");
  const cleanPath = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : "/";
  return queryPart ? `${cleanPath}?${queryPart}` : cleanPath;
}

function normalizeFromPathSafe(raw: string): string {
  const trimmed = raw.trim();
  const withoutHash = trimmed.replace(/#.*$/, "");
  const [pathPart, queryPart] = withoutHash.split("?", 2);
  const ensured = (pathPart ?? "/").startsWith("/") ? pathPart! : `/${pathPart ?? ""}`;
  const collapsed = ensured.replace(/\/{2,}/g, "/");
  const cleanPath = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : "/";
  return queryPart ? `${cleanPath}?${queryPart}` : cleanPath;
}

function normalizeToTarget(raw: string): { normalized: string; warning?: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    if (/\s/.test(trimmed)) {
      throw new SeoToolError("SEO_REDIRECT_INVALID_TARGET", `Redirect 'to' path must not contain whitespace: ${raw}`, {
        output: { execution: "not_started", executionSettled: true }
      });
    }
    const [beforeHash, hash] = trimmed.split("#", 2);
    const [pathPart, query] = (beforeHash ?? "/").split("?", 2);
    const collapsed = (pathPart ?? "/").replace(/\/{2,}/g, "/");
    const cleanPath = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : "/";
    const normalized = `${cleanPath}${query ? `?${query}` : ""}${hash ? `#${hash}` : ""}`;
    return { normalized };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SeoToolError(
      "SEO_REDIRECT_INVALID_TARGET",
      `Redirect 'to' must be a root-relative path (/...) or a valid http(s):// URL: ${raw}`,
      { output: { execution: "not_started", executionSettled: true } }
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new SeoToolError("SEO_REDIRECT_INVALID_TARGET", `Redirect 'to' URL must use http:// or https://: ${raw}`, {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const hostCheck = isNonProductionHost(parsed.hostname);
  const cleanPath = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, "") : "/";
  const normalized = `${parsed.origin}${cleanPath}${parsed.search}${parsed.hash}`;
  return {
    normalized,
    ...(hostCheck.isNonProduction
      ? {
          warning: `Redirect target points to non-production host (${hostCheck.reason}): ${normalized}.`
        }
      : {})
  };
}

function resolveInternalPath(target: string | undefined, primaryDomain?: string): string | undefined {
  if (!target) return undefined;
  const trimmed = target.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return normalizeFromPathSafe(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    if (primaryDomain) {
      try {
        const primary = new URL(primaryDomain);
        if (parsed.origin.toLowerCase() === primary.origin.toLowerCase()) {
          return normalizeFromPathSafe(`${parsed.pathname}${parsed.search}`);
        }
      } catch {
        // ignore invalid primaryDomain
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function canonicalCycleKey(nodes: string[]): string {
  if (nodes.length === 0) return "";
  let best = nodes.join("->");
  for (let i = 1; i < nodes.length; i += 1) {
    const rotated = [...nodes.slice(i), ...nodes.slice(0, i)].join("->");
    if (rotated < best) best = rotated;
  }
  return best;
}

function countByStatusCode(rules: RedirectRule[]): Record<"301" | "302" | "307" | "308" | "410", number> {
  const counts: Record<"301" | "302" | "307" | "308" | "410", number> = {
    "301": 0,
    "302": 0,
    "307": 0,
    "308": 0,
    "410": 0
  };
  for (const rule of rules) {
    const key = String(rule.statusCode) as keyof typeof counts;
    if (key in counts) counts[key] += 1;
  }
  return counts;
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
