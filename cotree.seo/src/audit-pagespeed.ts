import type { PluginNetworkResponse, PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import type { JsonObject } from "./types.js";
import { buildPagespeedPresentation } from "./presentation.js";
import {
  SCHEMA_VERSION,
  SeoToolError,
  buildExecutionUncertainty,
  extractErrorCode,
  extractErrorMessage,
  isNonProductionHost,
  isRecord,
  monthKey,
  nowIso,
  okResult,
  parseRetryAfterHeader
} from "./shared.js";
import {
  appendJsonlGuarded,
  createRetainedJsonArtifact,
  resolveEffectiveSettings,
  seoPath
} from "./storage.js";

export type AuditPagespeedInput = {
  url: string;
  strategy?: "mobile" | "desktop";
  categories?: Array<"performance" | "seo" | "accessibility" | "best-practices">;
  useApiKeySecret?: boolean;
  saveSnapshot?: boolean;
};

export async function runAuditPagespeed(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as AuditPagespeedInput;
  if (typeof input.url !== "string" || !input.url.trim()) {
    throw new SeoToolError("SEO_INVALID_INPUT", "audit_pagespeed requires a valid public url.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.url.trim());
  } catch {
    throw new SeoToolError("SEO_INVALID_URL", `Invalid URL: ${input.url}`, {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new SeoToolError("SEO_INVALID_URL", "PageSpeed Insights only accepts http:// or https:// URLs.", {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  const hostCheck = isNonProductionHost(parsedUrl.hostname);
  if (hostCheck.isNonProduction && hostCheck.reason === "local_or_private_host") {
    throw new SeoToolError(
      "SEO_PAGESPEED_PUBLIC_URL_REQUIRED",
      `Google PageSpeed Insights cannot reach local/private host (${parsedUrl.hostname}). Use PluginCoTreeSeoAuditRuntime for local/dev URLs.`,
      {
        recoverable: true,
        remedy: "Test a publicly reachable URL with audit_pagespeed, or use audit_runtime on localhost.",
        output: { execution: "not_started", executionSettled: true, hostname: parsedUrl.hostname }
      }
    );
  }

  const strategy = input.strategy ?? "mobile";
  const categories = input.categories?.length ? input.categories : ["performance", "seo", "accessibility", "best-practices"];
  const params = new URLSearchParams();
  params.set("url", parsedUrl.toString());
  params.set("strategy", strategy);
  for (const cat of categories) params.append("category", cat);

  const endpoint = `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${params.toString()}`;
  const notes: string[] = [];
  let response: PluginNetworkResponse;

  try {
    if (input.useApiKeySecret) {
      try {
        response = await context.credentials.fetch({
          url: endpoint,
          method: "GET",
          secret: "SEO_PAGESPEED_API_KEY",
          authorization: { kind: "header", header: "X-Goog-Api-Key" },
          timeoutMs: 35000
        });
      } catch (credError) {
        const credCode = extractErrorCode(credError);
        if (credCode === "PLUGIN_CREDENTIAL_NOT_FOUND" || credCode === "PLUGIN_CREDENTIAL_UNAVAILABLE") {
          notes.push(
            `Credential SEO_PAGESPEED_API_KEY was not configured (${credCode}); fell back to unauthenticated PageSpeed Insights quota.`
          );
          response = await context.network.fetch({ url: endpoint, method: "GET", timeoutMs: 35000 });
        } else {
          throw credError;
        }
      }
    } else {
      response = await context.network.fetch({ url: endpoint, method: "GET", timeoutMs: 35000 });
    }
  } catch (error) {
    const code = extractErrorCode(error);
    const message = extractErrorMessage(error);
    throw new SeoToolError(
      "SEO_PAGESPEED_REQUEST_FAILED",
      `PageSpeed Insights request failed (${code}): ${message}`,
      {
        recoverable: true,
        remedy: "Verify network connectivity to www.googleapis.com or configure SEO_PAGESPEED_API_KEY if rate-limited.",
        uncertainty: buildExecutionUncertainty(
          /timeout/i.test(code) || /timeout/i.test(message) ? "timeout" : "transport_interrupted",
          "observation",
          `PageSpeed Insights fetch to www.googleapis.com failed with ${code}.`,
          "Retry the read-only PageSpeed query after connectivity or quota recovers.",
          code
        )
      }
    );
  }

  if (response.status === 429) {
    const retryAfterSec = parseRetryAfterHeader(response.headers);
    throw new SeoToolError(
      "SEO_PAGESPEED_RATE_LIMITED",
      `Google PageSpeed Insights returned HTTP 429 (rate limited)${retryAfterSec ? `; retry after ${retryAfterSec}s` : ""}.`,
      {
        recoverable: true,
        remedy: "Configure SEO_PAGESPEED_API_KEY in CoTree CredentialVault or wait for Retry-After before retrying.",
        output: { httpStatus: 429, ...(retryAfterSec ? { retryAfterSec } : {}), executionSettled: true }
      }
    );
  }

  if (response.status < 200 || response.status >= 300) {
    throw new SeoToolError(
      "SEO_PAGESPEED_HTTP_ERROR",
      `Google PageSpeed Insights returned HTTP ${response.status}.`,
      {
        recoverable: response.status >= 500,
        output: {
          httpStatus: response.status,
          executionSettled: true,
          bodyPreview: response.body.slice(0, 600)
        }
      }
    );
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(response.body) as unknown;
    if (!isRecord(parsed)) throw new Error("PSI response root is not a JSON object.");
    payload = parsed;
  } catch (error) {
    throw new SeoToolError(
      "SEO_PAGESPEED_INVALID_RESPONSE",
      `Failed to parse PageSpeed Insights JSON: ${extractErrorMessage(error)}`,
      {
        uncertainty: buildExecutionUncertainty(
          "external_result_invalid",
          "observation",
          "Google PageSpeed Insights returned non-JSON body.",
          "Inspect the raw response or retry later.",
          "SEO_PAGESPEED_INVALID_RESPONSE"
        )
      }
    );
  }

  const lighthouse = isRecord(payload.lighthouseResult) ? payload.lighthouseResult : {};
  const cats = isRecord(lighthouse.categories) ? lighthouse.categories : {};
  const audits = isRecord(lighthouse.audits) ? lighthouse.audits : {};
  const loadingExp = isRecord(payload.loadingExperience) ? payload.loadingExperience : {};
  const fieldMetrics = isRecord(loadingExp.metrics) ? loadingExp.metrics : {};

  const scores: Record<string, number | null> = {};
  for (const cat of categories) {
    const entry = cats[cat];
    scores[cat] =
      isRecord(entry) && typeof entry.score === "number" ? Math.round(entry.score * 100) : null;
  }

  const numericAudit = (id: string): number | null => {
    const entry = audits[id];
    return isRecord(entry) && typeof entry.numericValue === "number"
      ? Number(entry.numericValue.toFixed(3))
      : null;
  };
  const fieldPercentile = (metricKey: string): number | null => {
    const entry = fieldMetrics[metricKey];
    return isRecord(entry) && typeof entry.percentile === "number" ? entry.percentile : null;
  };

  const cwv = {
    lcpMs: numericAudit("largest-contentful-paint"),
    inpMs: fieldPercentile("INTERACTION_TO_NEXT_PAINT") ?? numericAudit("interaction-to-next-paint") ?? numericAudit("total-blocking-time"),
    cls: numericAudit("cumulative-layout-shift"),
    fcpMs: numericAudit("first-contentful-paint"),
    ttfbMs: numericAudit("server-response-time")
  };

  const failingAudits: Array<{ id: string; title: string; score: number; displayValue?: string }> = [];
  for (const [id, rawAudit] of Object.entries(audits)) {
    if (!isRecord(rawAudit)) continue;
    if (typeof rawAudit.score === "number" && rawAudit.score < 0.9) {
      failingAudits.push({
        id,
        title: typeof rawAudit.title === "string" ? rawAudit.title : id,
        score: Number(rawAudit.score.toFixed(2)),
        ...(typeof rawAudit.displayValue === "string" ? { displayValue: rawAudit.displayValue } : {})
      });
    }
  }
  failingAudits.sort((a, b) => a.score - b.score);

  const recordedAt = nowIso();
  const snapshotRecord = {
    schemaVersion: SCHEMA_VERSION,
    recordedAt,
    url: parsedUrl.toString(),
    strategy,
    scores,
    cwv,
    failingAuditCount: failingAudits.length
  };

  const settings = await resolveEffectiveSettings(context);
  let snapshotPath: string | undefined;
  if (input.saveSnapshot !== false) {
    snapshotPath = seoPath(settings.seoDir, "snapshots", `cwv-${monthKey(recordedAt)}.jsonl`);
    await appendJsonlGuarded(context, snapshotPath, snapshotRecord);
  }

  const artifactRef = await createRetainedJsonArtifact(
    context,
    { ...snapshotRecord, failingAudits: failingAudits.slice(0, 40), notes },
    `PageSpeed (${strategy}) ${parsedUrl.toString()}: perf=${scores.performance ?? "n/a"}, seo=${scores.seo ?? "n/a"}`
  );

  const topFailingAudits = failingAudits.slice(0, 20);
  const presentation = buildPagespeedPresentation({
    url: parsedUrl.toString(),
    strategy,
    scores,
    cwv,
    failingAudits: topFailingAudits,
    ...(snapshotPath ? { snapshotPath } : {}),
    notes
  });

  return okResult(
    {
      ...snapshotRecord,
      failingAudits: topFailingAudits,
      snapshotWritten: Boolean(snapshotPath),
      ...(snapshotPath ? { snapshotPath } : {}),
      notes,
      ...(artifactRef ? { artifactRef } : {})
    } as unknown as JsonObject,
    `PageSpeed (${strategy}) for ${parsedUrl.toString()}: performance=${scores.performance ?? "n/a"}, seo=${scores.seo ?? "n/a"}, LCP=${cwv.lcpMs ?? "n/a"}ms, CLS=${cwv.cls ?? "n/a"}.`,
    {
      ...(artifactRef ? { artifacts: [artifactRef] } : {}),
      ...(presentation ? { presentation } : {})
    }
  );
}
