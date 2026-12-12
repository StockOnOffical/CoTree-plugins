import { createHash, randomBytes } from "node:crypto";
import type { PluginToolResult, ToolResultPresentation } from "@cotree/plugin-sdk";
import type { ExecutionUncertainty, JsonObject, JsonValue, SeoSettings } from "./types.js";

export const PLUGIN_ID = "cotree.seo" as const;
export const PLUGIN_VERSION = "0.2.0" as const;
export const SCHEMA_VERSION = 1 as const;

export const DEFAULT_SEO_SETTINGS: SeoSettings = {
  seoDir: ".seo",
  defaultLocale: "zh-CN",
  timezone: "Asia/Shanghai",
  maxPostsPerDay: 2,
  maxKeywordDensityPct: 2.5,
  blockerKeywordDensityPct: 4.5,
  similarityBlockerThreshold: 0.7,
  approvalWindowHours: 72,
  dryRunDefault: false
};

export class SeoToolError extends Error {
  readonly code: string;
  readonly recoverable: boolean;
  readonly remedy?: string;
  readonly output?: JsonValue;
  readonly uncertainty?: ExecutionUncertainty;

  constructor(
    code: string,
    message: string,
    options: {
      recoverable?: boolean;
      remedy?: string;
      output?: JsonValue;
      uncertainty?: ExecutionUncertainty;
    } = {}
  ) {
    super(message);
    this.name = "SeoToolError";
    this.code = code;
    this.recoverable = options.recoverable ?? false;
    this.remedy = options.remedy;
    this.output = options.output;
    this.uncertainty = options.uncertainty;
  }
}

export function okResult(
  output: JsonValue,
  summary: string,
  extras: {
    artifacts?: JsonValue;
    content?: PluginToolResult["content"];
    presentation?: ToolResultPresentation;
    uncertainty?: ExecutionUncertainty;
  } = {}
): PluginToolResult {
  return {
    ok: true,
    output,
    summary,
    ...(extras.artifacts !== undefined ? { artifacts: extras.artifacts } : {}),
    ...(extras.content !== undefined ? { content: extras.content } : {}),
    ...(extras.presentation !== undefined ? { presentation: extras.presentation } : {}),
    ...(extras.uncertainty !== undefined ? { uncertainty: extras.uncertainty } : {})
  };
}

export function failResult(
  code: string,
  message: string,
  extras: {
    recoverable?: boolean;
    remedy?: string;
    output?: JsonValue;
    presentation?: ToolResultPresentation;
    uncertainty?: ExecutionUncertainty;
    summary?: string;
  } = {}
): PluginToolResult {
  return {
    ok: false,
    ...(extras.output !== undefined ? { output: extras.output } : {}),
    ...(extras.presentation !== undefined ? { presentation: extras.presentation } : {}),
    ...(extras.uncertainty !== undefined ? { uncertainty: extras.uncertainty } : {}),
    error: {
      code,
      message,
      ...(extras.recoverable !== undefined ? { recoverable: extras.recoverable } : {}),
      ...(extras.remedy ? { remedy: extras.remedy } : {})
    },
    summary: extras.summary ?? message
  };
}

export function buildExecutionUncertainty(
  reason: ExecutionUncertainty["reason"],
  phase: ExecutionUncertainty["phase"],
  evidence: string,
  nextAction: string,
  sourceErrorCode?: string
): ExecutionUncertainty {
  return {
    reason,
    phase,
    evidence,
    nextAction,
    ...(sourceErrorCode ? { sourceErrorCode } : {})
  };
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function monthKey(iso = nowIso()): string {
  return iso.slice(0, 7);
}

export function dayKey(iso = nowIso()): string {
  return iso.slice(0, 10);
}

export function createShortId(prefix: string): string {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = randomBytes(4).toString("hex");
  return `${prefix}_${stamp}_${rand}`;
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function sha256Hex(content: string): string {
  return createHash("sha256").update(normalizeLineEndings(content), "utf8").digest("hex");
}

export function sha256Prefixed(content: string): string {
  return `sha256:${sha256Hex(content)}`;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

export function canonicalHash(value: unknown): string {
  return sha256Prefixed(canonicalJson(value));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function assertSafeId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trimmed) || trimmed.includes("..")) {
    throw new SeoToolError(
      "SEO_INVALID_IDENTIFIER",
      `${label} must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ without path traversal.`,
      { output: { execution: "not_started", executionSettled: true, field: label } }
    );
  }
  return trimmed;
}

export function assertSafeSlug(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trimmed) || trimmed.length > 140) {
    throw new SeoToolError(
      "SEO_INVALID_SLUG",
      "slug must be lowercase ASCII alphanumeric segments separated by single hyphens (max 140 chars).",
      { output: { execution: "not_started", executionSettled: true, slug: value } }
    );
  }
  return trimmed;
}

export function assertSafeRelativePath(value: string, label = "path"): string {
  const normalized = value.trim().replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.includes("\0") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    throw new SeoToolError(
      "SEO_INVALID_PATH",
      `${label} must be a safe workspace-relative path without '..' or drive prefixes.`,
      { output: { execution: "not_started", executionSettled: true, field: label } }
    );
  }
  return normalized.replace(/^\.\//, "");
}

export function normalizeOrigin(urlInput: string): string {
  let parsed: URL;
  try {
    parsed = new URL(urlInput);
  } catch {
    throw new SeoToolError("SEO_INVALID_URL", `Invalid URL: ${urlInput}`, {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new SeoToolError("SEO_INVALID_URL", `URL must use http:// or https://: ${urlInput}`, {
      output: { execution: "not_started", executionSettled: true }
    });
  }
  return parsed.origin;
}

export function isNonProductionHost(hostname: string): { isNonProduction: boolean; reason?: string } {
  const host = hostname.trim().toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    /^10\.\d+\.\d+\.\d+$/.test(host) ||
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
  ) {
    return { isNonProduction: true, reason: "local_or_private_host" };
  }
  if (
    host.endsWith(".vercel.app") ||
    host.endsWith(".netlify.app") ||
    host.endsWith(".pages.dev") ||
    host.endsWith(".preview.app") ||
    host.startsWith("staging.") ||
    host.startsWith("preview.")
  ) {
    return { isNonProduction: true, reason: "preview_or_staging_host" };
  }
  return { isNonProduction: false };
}

export function parseIsoTimestampWithTimezone(value: string, fieldName: string): Date {
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    throw new SeoToolError(
      "SEO_INVALID_TIMESTAMP",
      `${fieldName} must be an ISO-8601 timestamp with explicit timezone offset (e.g. 2026-12-06T09:00:00+08:00 or Z).`,
      { output: { execution: "not_started", executionSettled: true, field: fieldName } }
    );
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new SeoToolError("SEO_INVALID_TIMESTAMP", `${fieldName} is not a valid calendar timestamp.`, {
      output: { execution: "not_started", executionSettled: true, field: fieldName }
    });
  }
  return date;
}

type SecretPatternRule = {
  id: string;
  regex: RegExp;
};

const SECRET_RULES: readonly SecretPatternRule[] = [
  { id: "bearer_token", regex: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/g },
  { id: "openai_or_stripe_sk", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { id: "github_pat", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { id: "google_api_key", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { id: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: "slack_token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { id: "private_key_pem", regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g },
  { id: "baidu_query_token", regex: /data\.zz\.baidu\.com\/urls\?[^"'\s]*\btoken=[A-Za-z0-9_-]{6,}/gi }
];

export type SecretScanFinding = {
  ruleId: string;
  line: number;
};

export function scanForSecrets(text: string): SecretScanFinding[] {
  const findings: SecretScanFinding[] = [];
  const normalized = normalizeLineEndings(text);
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.regex.exec(normalized)) !== null) {
      const line = normalized.slice(0, match.index).split("\n").length;
      findings.push({ ruleId: rule.id, line });
      if (findings.length >= 16) return findings;
    }
  }
  return findings;
}

export function assertNoSecrets(text: string, targetLabel: string): void {
  const findings = scanForSecrets(text);
  if (findings.length > 0) {
    throw new SeoToolError(
      "SEO_SENSITIVE_CONTENT_BLOCKED",
      `Refused to write ${targetLabel}: detected sensitive credential pattern(s) (${findings.map((item) => `${item.ruleId}@L${item.line}`).join(", ")}). Store secrets in CoTree CredentialVault or host environment variables, never in workspace files.`,
      {
        recoverable: true,
        remedy: "Remove raw tokens/keys from the payload and reference logical secret names or environment variables instead.",
        output: {
          execution: "not_started",
          executionSettled: true,
          blockedTarget: targetLabel,
          matchedRules: findings.map((item) => ({ ruleId: item.ruleId, line: item.line }))
        }
      }
    );
  }
}

export function parseFrontmatterDocument(raw: string): { frontmatter: JsonObject; body: string } {
  const text = normalizeLineEndings(raw);
  if (!text.startsWith("---\n")) {
    return { frontmatter: {}, body: text };
  }
  const endIdx = text.indexOf("\n---\n", 4);
  const eofIdx = text.endsWith("\n---") ? text.length - 4 : -1;
  const closingIndex = endIdx !== -1 ? endIdx : eofIdx;
  if (closingIndex === -1) {
    return { frontmatter: {}, body: text };
  }
  const block = text.slice(4, closingIndex);
  const body = endIdx !== -1 ? text.slice(endIdx + 5) : "";
  const frontmatter: JsonObject = {};
  const lines = block.split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim() || line.trim().startsWith("#")) {
      index += 1;
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line);
    if (!kv) {
      index += 1;
      continue;
    }
    const key = kv[1]!;
    const rawValue = (kv[2] ?? "").trim();
    if (rawValue === "") {
      const listItems: JsonValue[] = [];
      let next = index + 1;
      while (next < lines.length) {
        const sub = lines[next] ?? "";
        const itemMatch = /^\s+-\s+(.*)$/.exec(sub);
        if (!itemMatch) break;
        listItems.push(parseYamlScalar(itemMatch[1]!.trim()));
        next += 1;
      }
      frontmatter[key] = listItems.length > 0 ? listItems : "";
      index = next;
      continue;
    }
    frontmatter[key] = parseYamlScalar(rawValue);
    index += 1;
  }
  return { frontmatter, body };
}

function parseYamlScalar(raw: string): JsonValue {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
    try {
      return JSON.parse(raw) as JsonValue;
    } catch {
      return raw;
    }
  }
  if ((raw.startsWith("\"") && raw.endsWith("\"")) || (raw.startsWith("'") && raw.endsWith("'"))) {
    if (raw.startsWith("\"")) {
      try {
        return JSON.parse(raw) as string;
      } catch {
        return raw.slice(1, -1);
      }
    }
    return raw.slice(1, -1);
  }
  return raw;
}

export function serializeFrontmatterDocument(frontmatter: JsonObject, body: string): string {
  const lines: string[] = ["---"];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`);
      } else if (value.every((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean")) {
        lines.push(`${key}:`);
        for (const item of value) {
          lines.push(`  - ${formatYamlScalar(item)}`);
        }
      } else {
        lines.push(`${key}: ${JSON.stringify(value)}`);
      }
    } else if (value !== null && typeof value === "object") {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    } else {
      lines.push(`${key}: ${formatYamlScalar(value)}`);
    }
  }
  lines.push("---", "");
  const cleanBody = normalizeLineEndings(body).replace(/^\n+/, "");
  return `${lines.join("\n")}${cleanBody}${cleanBody.endsWith("\n") ? "" : "\n"}`;
}

function formatYamlScalar(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value !== "string") return JSON.stringify(value);
  if (
    value === "" ||
    /[:#\[\]{}&*!|>'"%@`\n]/.test(value) ||
    /^\s|\s$/.test(value) ||
    ["true", "false", "null"].includes(value.toLowerCase()) ||
    /^-?\d+(?:\.\d+)?$/.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

export function extractErrorCode(error: unknown): string {
  if (error instanceof SeoToolError) return error.code;
  if (isRecord(error) && typeof error.code === "string" && error.code.length > 0) return error.code;
  return "SEO_TOOL_EXECUTION_ERROR";
}

export function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function parseRetryAfterHeader(headers: Record<string, string>): number | undefined {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after");
  if (!entry) return undefined;
  const raw = entry[1].trim();
  if (/^\d+$/.test(raw)) return Math.max(1, Number.parseInt(raw, 10));
  const parsedDate = Date.parse(raw);
  if (!Number.isNaN(parsedDate)) {
    const delta = Math.ceil((parsedDate - Date.now()) / 1000);
    return Math.max(1, delta);
  }
  return undefined;
}
