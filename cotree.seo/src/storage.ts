import type { PluginToolContext } from "@cotree/plugin-sdk";
import type { JsonObject, JsonValue } from "./types.js";
import {
  DEFAULT_SEO_SETTINGS,
  SCHEMA_VERSION,
  SeoToolError,
  assertNoSecrets,
  assertSafeId,
  extractErrorCode,
  isRecord,
  normalizeLineEndings,
  nowIso
} from "./shared.js";
import type {
  ArticleMeta,
  CalendarEntry,
  CalendarIndex,
  IndexingReceipt,
  PublishReceipt,
  SeoDirectoryName,
  SeoSettings,
  SiteProfile
} from "./types.js";

export async function resolveEffectiveSettings(context: PluginToolContext): Promise<SeoSettings> {
  try {
    const snapshot = await context.settings.read("effective");
    const values = isRecord(snapshot.values) ? snapshot.values : {};
    const seoDir: SeoDirectoryName = values.seoDir === "seo" ? "seo" : ".seo";
    return {
      seoDir,
      ...(typeof values.siteId === "string" && values.siteId.trim() ? { siteId: values.siteId.trim() } : {}),
      ...(typeof values.primaryDomain === "string" && values.primaryDomain.trim()
        ? { primaryDomain: values.primaryDomain.trim() }
        : {}),
      defaultLocale:
        typeof values.defaultLocale === "string" && values.defaultLocale.trim()
          ? values.defaultLocale.trim()
          : DEFAULT_SEO_SETTINGS.defaultLocale,
      timezone:
        typeof values.timezone === "string" && values.timezone.trim()
          ? values.timezone.trim()
          : DEFAULT_SEO_SETTINGS.timezone,
      maxPostsPerDay:
        typeof values.maxPostsPerDay === "number" && Number.isInteger(values.maxPostsPerDay) && values.maxPostsPerDay >= 1
          ? values.maxPostsPerDay
          : DEFAULT_SEO_SETTINGS.maxPostsPerDay,
      maxKeywordDensityPct:
        typeof values.maxKeywordDensityPct === "number" && values.maxKeywordDensityPct > 0
          ? values.maxKeywordDensityPct
          : DEFAULT_SEO_SETTINGS.maxKeywordDensityPct,
      blockerKeywordDensityPct:
        typeof values.blockerKeywordDensityPct === "number" && values.blockerKeywordDensityPct > 0
          ? values.blockerKeywordDensityPct
          : DEFAULT_SEO_SETTINGS.blockerKeywordDensityPct,
      similarityBlockerThreshold:
        typeof values.similarityBlockerThreshold === "number" &&
        values.similarityBlockerThreshold > 0 &&
        values.similarityBlockerThreshold <= 1
          ? values.similarityBlockerThreshold
          : DEFAULT_SEO_SETTINGS.similarityBlockerThreshold,
      approvalWindowHours:
        typeof values.approvalWindowHours === "number" &&
        Number.isInteger(values.approvalWindowHours) &&
        values.approvalWindowHours >= 1
          ? values.approvalWindowHours
          : DEFAULT_SEO_SETTINGS.approvalWindowHours,
      dryRunDefault: typeof values.dryRunDefault === "boolean" ? values.dryRunDefault : DEFAULT_SEO_SETTINGS.dryRunDefault
    };
  } catch {
    return { ...DEFAULT_SEO_SETTINGS };
  }
}

export function seoPath(seoDir: SeoDirectoryName, ...segments: string[]): string {
  return [seoDir, ...segments.map((part) => part.replace(/^\/+|\/+$/g, ""))].filter(Boolean).join("/");
}

export async function readTextIfExists(
  context: PluginToolContext,
  relativePath: string,
  maxBytes?: number
): Promise<string | undefined> {
  try {
    const result = await context.files.read(relativePath, maxBytes ? { maxBytes } : {});
    return result.content;
  } catch (error) {
    const code = extractErrorCode(error);
    if (code === "PLUGIN_FILE_NOT_FOUND") return undefined;
    throw error;
  }
}

export async function readTextIfAccessible(
  context: PluginToolContext,
  relativePath: string,
  skippedOutOfScope: Set<string>,
  maxBytes?: number
): Promise<string | undefined> {
  try {
    return await readTextIfExists(context, relativePath, maxBytes);
  } catch (error) {
    const code = extractErrorCode(error);
    if (code === "PLUGIN_FILE_SCOPE_DENIED" || code === "PLUGIN_CAPABILITY_PERMISSION_DENIED") {
      skippedOutOfScope.add(relativePath);
      return undefined;
    }
    throw error;
  }
}

export async function listEntriesIfExists(
  context: PluginToolContext,
  relativePath: string,
  options: { recursive?: boolean; maxEntries?: number } = {}
): Promise<Array<{ path: string; kind: "file" | "directory" | "symlink" | "other" }>> {
  try {
    const result = await context.files.list(relativePath, options);
    return result.entries;
  } catch (error) {
    const code = extractErrorCode(error);
    if (code === "PLUGIN_FILE_NOT_FOUND" || code === "PLUGIN_CAPABILITY_FAILED") {
      return [];
    }
    // Node fs ENOENT surfaces as PLUGIN_CAPABILITY_FAILED in capability-files listDirectory
    if (error instanceof Error && /ENOENT|no such file/i.test(error.message)) {
      return [];
    }
    throw error;
  }
}

export async function listEntriesIfAccessible(
  context: PluginToolContext,
  relativePath: string,
  skippedOutOfScope: Set<string>,
  options: { recursive?: boolean; maxEntries?: number } = {}
): Promise<Array<{ path: string; kind: "file" | "directory" | "symlink" | "other" }>> {
  try {
    return await listEntriesIfExists(context, relativePath, options);
  } catch (error) {
    const code = extractErrorCode(error);
    if (code === "PLUGIN_FILE_SCOPE_DENIED" || code === "PLUGIN_CAPABILITY_PERMISSION_DENIED") {
      skippedOutOfScope.add(relativePath);
      return [];
    }
    throw error;
  }
}

export async function readJsonIfExists<T>(context: PluginToolContext, relativePath: string): Promise<T | undefined> {
  const raw = await readTextIfExists(context, relativePath);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new SeoToolError(
      "SEO_CORRUPT_JSON",
      `Failed to parse JSON at ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
      { output: { execution: "not_started", executionSettled: true, path: relativePath } }
    );
  }
}

export async function writeTextGuarded(
  context: PluginToolContext,
  relativePath: string,
  content: string,
  options: { create?: boolean; overwrite?: boolean } = {}
): Promise<void> {
  assertNoSecrets(content, relativePath);
  await context.files.write(relativePath, normalizeLineEndings(content), {
    create: options.create ?? true,
    overwrite: options.overwrite ?? true
  });
}

export async function writeJsonGuarded(
  context: PluginToolContext,
  relativePath: string,
  data: unknown,
  options: { create?: boolean; overwrite?: boolean } = {}
): Promise<void> {
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  await writeTextGuarded(context, relativePath, serialized, options);
}

export async function readJsonl<T>(context: PluginToolContext, relativePath: string): Promise<T[]> {
  const raw = await readTextIfExists(context, relativePath);
  if (!raw) return [];
  const rows: T[] = [];
  for (const line of normalizeLineEndings(raw).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed) as T);
    } catch {
      // Preserve resilience if a trailing line was truncated; callers inspect counts.
    }
  }
  return rows;
}

export async function appendJsonlGuarded(
  context: PluginToolContext,
  relativePath: string,
  entry: unknown
): Promise<void> {
  const line = JSON.stringify(entry);
  assertNoSecrets(line, relativePath);
  const existing = await readTextIfExists(context, relativePath);
  const prefix = existing && existing.length > 0 ? (existing.endsWith("\n") ? existing : `${existing}\n`) : "";
  await context.files.write(relativePath, `${prefix}${line}\n`, { create: true, overwrite: true });
}

export async function loadSiteProfile(context: PluginToolContext, seoDir: SeoDirectoryName): Promise<SiteProfile | undefined> {
  return readJsonIfExists<SiteProfile>(context, seoPath(seoDir, "site.json"));
}

export async function saveSiteProfile(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  profile: SiteProfile
): Promise<string> {
  const target = seoPath(seoDir, "site.json");
  await writeJsonGuarded(context, target, profile);
  return target;
}

export function articleDirPath(seoDir: SeoDirectoryName, articleId: string): string {
  const safeId = assertSafeId(articleId, "articleId");
  return seoPath(seoDir, "articles", safeId);
}

export function articleDraftPath(seoDir: SeoDirectoryName, articleId: string): string {
  return `${articleDirPath(seoDir, articleId)}/draft.md`;
}

export function articleMetaPath(seoDir: SeoDirectoryName, articleId: string): string {
  return `${articleDirPath(seoDir, articleId)}/meta.json`;
}

export function articleQualityPath(seoDir: SeoDirectoryName, articleId: string): string {
  return `${articleDirPath(seoDir, articleId)}/quality-report.json`;
}

export async function loadArticleMeta(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  articleId: string
): Promise<ArticleMeta | undefined> {
  return readJsonIfExists<ArticleMeta>(context, articleMetaPath(seoDir, articleId));
}

export async function saveArticleMeta(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  meta: ArticleMeta
): Promise<string> {
  const target = articleMetaPath(seoDir, meta.articleId);
  await writeJsonGuarded(context, target, meta);
  return target;
}

export async function listArticleMetas(context: PluginToolContext, seoDir: SeoDirectoryName): Promise<ArticleMeta[]> {
  const entries = await listEntriesIfExists(context, seoPath(seoDir, "articles"), {
    recursive: true,
    maxEntries: 500
  });
  const metas: ArticleMeta[] = [];
  for (const entry of entries) {
    if (entry.kind === "file" && entry.path.endsWith("/meta.json")) {
      const meta = await readJsonIfExists<ArticleMeta>(context, entry.path);
      if (meta && typeof meta.articleId === "string") {
        metas.push(meta);
      }
    }
  }
  metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return metas;
}

export async function rebuildCalendarIndex(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  siteId: string
): Promise<{ path: string; calendar: CalendarIndex }> {
  const metas = await listArticleMetas(context, seoDir);
  const entries: CalendarEntry[] = metas.map((meta) => ({
    articleId: meta.articleId,
    slug: meta.slug,
    title: meta.title,
    status: meta.status,
    ...(meta.schedule?.publishAt ? { publishAt: meta.schedule.publishAt } : {}),
    ...(meta.schedule?.timezone ? { timezone: meta.schedule.timezone } : {}),
    ...(meta.schedule?.automationJobId ? { automationJobId: meta.schedule.automationJobId } : {}),
    ...(meta.schedule?.adapterId ?? meta.publish.adapterId
      ? { adapterId: meta.schedule?.adapterId ?? meta.publish.adapterId }
      : {}),
    contentHash: meta.contentHash,
    ...(meta.reviewApproval?.approvedContentHash ? { approvedContentHash: meta.reviewApproval.approvedContentHash } : {}),
    updatedAt: meta.updatedAt
  }));
  const calendar: CalendarIndex = {
    schemaVersion: SCHEMA_VERSION,
    siteId,
    updatedAt: nowIso(),
    entries
  };
  const target = seoPath(seoDir, "calendar.json");
  await writeJsonGuarded(context, target, calendar);
  return { path: target, calendar };
}

export function publishLedgerPath(seoDir: SeoDirectoryName): string {
  return seoPath(seoDir, "logs", "publish-receipts.jsonl");
}

export function indexingLedgerPath(seoDir: SeoDirectoryName): string {
  return seoPath(seoDir, "logs", "indexing-receipts.jsonl");
}

export async function readPublishReceipts(
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<PublishReceipt[]> {
  return readJsonl<PublishReceipt>(context, publishLedgerPath(seoDir));
}

export async function appendPublishReceipt(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  receipt: PublishReceipt
): Promise<string> {
  const target = publishLedgerPath(seoDir);
  await appendJsonlGuarded(context, target, receipt);
  return target;
}

export async function readIndexingReceipts(
  context: PluginToolContext,
  seoDir: SeoDirectoryName
): Promise<IndexingReceipt[]> {
  return readJsonl<IndexingReceipt>(context, indexingLedgerPath(seoDir));
}

export async function appendIndexingReceipt(
  context: PluginToolContext,
  seoDir: SeoDirectoryName,
  receipt: IndexingReceipt
): Promise<string> {
  const target = indexingLedgerPath(seoDir);
  await appendJsonlGuarded(context, target, receipt);
  return target;
}

export async function readStorageIndex(context: PluginToolContext, key: string): Promise<JsonObject> {
  try {
    const result = await context.storage.get(key);
    if (result.found && isRecord(result.value)) {
      return result.value as JsonObject;
    }
  } catch {
    // Private storage is strictly an index/cache; workspace files remain the source of truth.
  }
  return {};
}

export async function writeStorageIndex(
  context: PluginToolContext,
  key: string,
  value: JsonValue
): Promise<void> {
  try {
    await context.storage.set(key, value);
  } catch {
    // Non-fatal: workspace files already hold authoritative state.
  }
}

export async function createRetainedJsonArtifact(
  context: PluginToolContext,
  data: unknown,
  summary: string
): Promise<JsonObject | undefined> {
  try {
    const created = await context.artifacts.create({
      type: "json",
      content: JSON.stringify(data, null, 2),
      summary
    });
    return created.artifact as unknown as JsonObject;
  } catch {
    return undefined;
  }
}
