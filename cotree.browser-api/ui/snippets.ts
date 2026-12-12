/**
 * Pure formatting, URL query parsing, and redacted code snippet generators.
 * Zero DOM dependencies so unit tests exercise all edge cases directly.
 */

export type QueryParamRow = {
  key: string;
  value: string;
  sensitive: boolean;
  enabled: boolean;
};

export type SnippetEntry = {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  contentType?: string;
};

export const REDACTED_MARKER = "[REDACTED]";
const SENSITIVE_KEY_RE = /password|passwd|secret|token|authorization|cookie|api[-_]?key|csrf|xsrf|signature|session[-_]?id|credential/i;

export function newRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isSensitiveParamKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

export function parseUrlParts(rawUrl: string): {
  origin: string;
  pathname: string;
  baseUrl: string;
  params: QueryParamRow[];
  valid: boolean;
} {
  try {
    const parsed = new URL(rawUrl);
    const params: QueryParamRow[] = [];
    for (const [key, value] of parsed.searchParams.entries()) {
      params.push({
        key,
        value,
        sensitive: value === REDACTED_MARKER || isSensitiveParamKey(key),
        enabled: true
      });
    }
    return {
      origin: parsed.origin,
      pathname: parsed.pathname,
      baseUrl: `${parsed.origin}${parsed.pathname}`,
      params,
      valid: true
    };
  } catch {
    return {
      origin: "",
      pathname: rawUrl || "",
      baseUrl: rawUrl || "",
      params: [],
      valid: false
    };
  }
}

export function buildUrlWithParams(rawUrl: string, params: readonly QueryParamRow[]): string {
  const parsed = new URL(rawUrl);
  parsed.search = "";
  for (const row of params) {
    if (!row.enabled) continue;
    const key = row.key.trim();
    if (!key) continue;
    parsed.searchParams.append(key, row.value);
  }
  return parsed.toString();
}

/**
 * Extracts ordinary non-sensitive query overrides compared to the saved URL,
 * suitable for `BrowserApi` `action="call"` top-level `query` argument.
 */
export function buildQueryOverrides(
  savedUrl: string,
  currentParams: readonly QueryParamRow[]
): Record<string, string> | undefined {
  const saved = parseUrlParts(savedUrl);
  if (!saved.valid) return undefined;
  const savedMap = new Map<string, string>();
  for (const row of saved.params) {
    if (!row.sensitive) savedMap.set(row.key, row.value);
  }
  const overrides: Record<string, string> = {};
  let changed = false;
  for (const row of currentParams) {
    if (!row.enabled || row.sensitive) continue;
    const key = row.key.trim();
    if (!key || isSensitiveParamKey(key)) continue;
    if (savedMap.get(key) !== row.value) {
      overrides[key] = row.value;
      changed = true;
    }
  }
  return changed ? overrides : undefined;
}

export function extractPathname(rawUrl: string, fallbackName = ""): string {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    const match = /^[A-Z]+\s+(\S+)/.exec(fallbackName.trim());
    return match ? match[1]! : fallbackName;
  }
}

export function methodTone(method: string): "get" | "post" | "put" | "delete" | "other" {
  const upper = (method || "").toUpperCase();
  if (upper === "GET") return "get";
  if (upper === "POST") return "post";
  if (upper === "PUT" || upper === "PATCH") return "put";
  if (upper === "DELETE") return "delete";
  return "other";
}

export function statusTone(status: number | null | undefined): "ok" | "info" | "warn" | "err" | "muted" {
  if (typeof status !== "number" || !Number.isFinite(status)) return "muted";
  if (status >= 200 && status < 300) return "ok";
  if (status >= 300 && status < 400) return "info";
  if (status >= 400 && status < 500) return "warn";
  if (status >= 500) return "err";
  return "muted";
}

export function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDuration(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatRelativeTime(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - time) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function shellEscapeSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Generates a redacted cURL command from public entry metadata.
 * Private headers stay `[REDACTED]` and browser cookies are never exported.
 */
export function generateCurlSnippet(entry: SnippetEntry): string {
  const method = (entry.method || "GET").toUpperCase();
  const lines: string[] = [
    "# 脱敏示例：浏览器 Cookie 不会导出，[REDACTED] 字段请按需替换或交由内置 BrowserApi 携带登录态调用",
    `curl -X ${method} ${shellEscapeSingle(entry.url)} \\`
  ];
  const headers = Object.entries(entry.headers || {});
  for (const [key, value] of headers) {
    lines.push(`  -H ${shellEscapeSingle(`${key}: ${value}`)} \\`);
  }
  const hasBody = !["GET", "HEAD"].includes(method) && entry.body !== undefined;
  if (hasBody) {
    const contentType = entry.contentType || entry.headers?.["content-type"] || "";
    const serialized = contentType.includes("application/x-www-form-urlencoded") && entry.body && typeof entry.body === "object" && !Array.isArray(entry.body)
      ? new URLSearchParams(Object.entries(entry.body as Record<string, string>).map(([k, v]) => [k, String(v)])).toString()
      : JSON.stringify(entry.body);
    lines.push(`  --data-raw ${shellEscapeSingle(serialized)}`);
  } else {
    const last = lines.pop()!;
    lines.push(last.replace(/ \\$/, ""));
  }
  return lines.join("\n");
}

/**
 * Generates a redacted JavaScript fetch snippet for rapid prototyping and testing.
 */
export function generateFetchSnippet(entry: SnippetEntry): string {
  const method = (entry.method || "GET").toUpperCase();
  const hasBody = !["GET", "HEAD"].includes(method) && entry.body !== undefined;
  const contentType = entry.contentType || entry.headers?.["content-type"] || "";
  const init: Record<string, unknown> = {
    method,
    credentials: "include"
  };
  if (entry.headers && Object.keys(entry.headers).length > 0) {
    init.headers = entry.headers;
  }
  const lines: string[] = [
    "// 脱敏示例：登录态 Cookie 与 [REDACTED] 认证头由浏览器或内置 BrowserApi 管理",
    `const response = await fetch(${JSON.stringify(entry.url)}, {`,
    `  method: ${JSON.stringify(method)},`,
    `  credentials: "include",`
  ];
  if (init.headers) {
    lines.push(`  headers: ${JSON.stringify(init.headers, null, 2).replace(/\n/g, "\n  ")},`);
  }
  if (hasBody) {
    if (contentType.includes("application/x-www-form-urlencoded") && entry.body && typeof entry.body === "object" && !Array.isArray(entry.body)) {
      lines.push(`  body: new URLSearchParams(${JSON.stringify(entry.body, null, 2).replace(/\n/g, "\n  ")}),`);
    } else {
      lines.push(`  body: JSON.stringify(${JSON.stringify(entry.body, null, 2).replace(/\n/g, "\n  ")}),`);
    }
  }
  lines.push("});");
  lines.push("const data = await response.json();");
  lines.push("console.log(response.status, data);");
  return lines.join("\n");
}
