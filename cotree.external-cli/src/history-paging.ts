import { randomBytes } from "node:crypto";
import {
  PLUGIN_RESOURCE_QUOTAS,
  isCliEngine,
  type CliColdBlockRef,
  type CliColdTurnPageMeta,
  type CliSessionColdHistoryMeta,
  type CliStorageTruncationInfo,
  type CliTranscriptTurn
} from "./shared.js";

export const CHECKPOINT_TURN_PAGE_PREFIX = "tpage:";
export const CHECKPOINT_BLOCK_PAGE_PREFIX = "bpage:";
export const TURNS_PER_COLD_PAGE = 16;

export class ColdHistoryPageMissingError extends Error {
  readonly code = "COLD_HISTORY_PAGE_MISSING" as const;
  readonly pageKey: string;
  readonly turnRange?: { firstTurnIndex: number; lastTurnIndex: number };

  constructor(pageKey: string, turnRange?: { firstTurnIndex: number; lastTurnIndex: number }, causeMessage?: string) {
    const rangeSuffix =
      turnRange && turnRange.firstTurnIndex > 0
        ? ` (turns #${turnRange.firstTurnIndex}-#${turnRange.lastTurnIndex})`
        : "";
    const detail = causeMessage ? `: ${causeMessage}` : "";
    super(
      `COLD_HISTORY_PAGE_MISSING: Cold history page '${pageKey}'${rangeSuffix} could not be read from checkpoint storage${detail}. Inspect storage health before retrying.`
    );
    this.name = "ColdHistoryPageMissingError";
    this.pageKey = pageKey;
    this.turnRange = turnRange;
  }
}

export type ColdTurnPagePayload = {
  version: 1;
  cliSessionId: string;
  pageIndex: number;
  turns: CliTranscriptTurn[];
  fullBlockTexts?: Record<string, string>;
};

export type StrictColdHistoryReachabilityResult =
  | { ok: true; refs: Set<string> }
  | { ok: false; manifestKey: string; reason: string };

/**
 * N19: Strict fail-closed reachability reader for GC, startup orphan reconciliation, and quota
 * reclamation — intentionally separate from display-layer `normalizeColdHistory`.
 * Never coerces malformed `coldPages` (e.g. indexed objects) or `coldBlockIndex` into an empty set:
 * any structural anomaly returns `{ ok: false, manifestKey, reason }` so physical cold pages are preserved.
 */
export function extractStrictColdPageRefsFromRawManifest(
  raw: unknown,
  manifestKey: string
): StrictColdHistoryReachabilityResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, manifestKey, reason: "Session manifest root is not a plain object." };
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.cliSessionId !== "string" || rec.cliSessionId.trim().length === 0) {
    return { ok: false, manifestKey, reason: "Session manifest is missing a valid cliSessionId." };
  }
  if (!isCliEngine(rec.engine)) {
    return { ok: false, manifestKey, reason: "Session manifest is missing a valid engine identifier." };
  }
  if (rec.turns !== undefined && !Array.isArray(rec.turns)) {
    return { ok: false, manifestKey, reason: "Session manifest turns field is not an array." };
  }
  const refs = new Set<string>();
  if (rec.coldHistory === undefined || rec.coldHistory === null) {
    return { ok: true, refs };
  }
  if (typeof rec.coldHistory !== "object" || Array.isArray(rec.coldHistory)) {
    return { ok: false, manifestKey, reason: "Session manifest coldHistory field is not a plain object." };
  }
  const ch = rec.coldHistory as Record<string, unknown>;
  if (ch.coldPages !== undefined) {
    if (!Array.isArray(ch.coldPages)) {
      return { ok: false, manifestKey, reason: "Session manifest coldHistory.coldPages must be an array." };
    }
    for (let i = 0; i < ch.coldPages.length; i += 1) {
      const item = ch.coldPages[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, manifestKey, reason: `Session manifest coldHistory.coldPages[${i}] is not an object.` };
      }
      const key = (item as Record<string, unknown>).key;
      if (typeof key !== "string" || key.trim().length === 0) {
        return { ok: false, manifestKey, reason: `Session manifest coldHistory.coldPages[${i}].key is missing or invalid.` };
      }
      refs.add(key);
    }
  }
  if (ch.coldBlockIndex !== undefined) {
    if (!ch.coldBlockIndex || typeof ch.coldBlockIndex !== "object" || Array.isArray(ch.coldBlockIndex)) {
      return { ok: false, manifestKey, reason: "Session manifest coldHistory.coldBlockIndex must be a plain object." };
    }
    for (const [blockId, val] of Object.entries(ch.coldBlockIndex as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        return { ok: false, manifestKey, reason: `Session manifest coldHistory.coldBlockIndex[${blockId}] is not an object.` };
      }
      const pageKey = (val as Record<string, unknown>).pageKey;
      if (typeof pageKey !== "string" || pageKey.trim().length === 0) {
        return { ok: false, manifestKey, reason: `Session manifest coldHistory.coldBlockIndex[${blockId}].pageKey is missing or invalid.` };
      }
      refs.add(pageKey);
    }
  }
  return { ok: true, refs };
}

export function createEmptyColdHistory(
  initialTurns: readonly CliTranscriptTurn[] = []
): CliSessionColdHistoryMeta {
  let maxTurnIndex = 0;
  for (const turn of initialTurns) {
    if (turn.turnIndex > maxTurnIndex) maxTurnIndex = turn.turnIndex;
  }
  return {
    totalTurnCount: initialTurns.length,
    maxTurnIndex,
    nextPageIndex: 0,
    coldPages: [],
    coldBlockIndex: {}
  };
}

export function cloneColdHistory(meta?: CliSessionColdHistoryMeta): CliSessionColdHistoryMeta {
  if (!meta) return createEmptyColdHistory();
  return {
    totalTurnCount: meta.totalTurnCount,
    maxTurnIndex: meta.maxTurnIndex,
    nextPageIndex: meta.nextPageIndex,
    coldPages: meta.coldPages.map((p) => ({ ...p, blockIds: [...p.blockIds] })),
    coldBlockIndex: Object.fromEntries(
      Object.entries(meta.coldBlockIndex).map(([k, v]) => [k, { ...v }])
    ),
    ...(meta.truncation
      ? {
          truncation: {
            ...meta.truncation,
            droppedTurnRanges: meta.truncation.droppedTurnRanges.map((r) => ({ ...r }))
          }
        }
      : {})
  };
}

export function normalizeColdHistory(
  raw: unknown,
  fallbackTurns: readonly CliTranscriptTurn[] = []
): CliSessionColdHistoryMeta {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyColdHistory(fallbackTurns);
  }
  const rec = raw as Record<string, unknown>;
  const coldPages: CliColdTurnPageMeta[] = Array.isArray(rec.coldPages)
    ? rec.coldPages
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
        .map((item) => ({
          pageIndex: typeof item.pageIndex === "number" && Number.isFinite(item.pageIndex) ? Math.max(0, Math.floor(item.pageIndex)) : 0,
          key: typeof item.key === "string" ? item.key : "",
          firstTurnIndex: typeof item.firstTurnIndex === "number" && Number.isFinite(item.firstTurnIndex) ? Math.max(0, Math.floor(item.firstTurnIndex)) : 0,
          lastTurnIndex: typeof item.lastTurnIndex === "number" && Number.isFinite(item.lastTurnIndex) ? Math.max(0, Math.floor(item.lastTurnIndex)) : 0,
          turnCount: typeof item.turnCount === "number" && Number.isFinite(item.turnCount) ? Math.max(0, Math.floor(item.turnCount)) : 0,
          bytes: typeof item.bytes === "number" && Number.isFinite(item.bytes) ? Math.max(0, Math.floor(item.bytes)) : 0,
          blockIds: Array.isArray(item.blockIds)
            ? item.blockIds.filter((id): id is string => typeof id === "string")
            : []
        }))
        .filter((p) => p.key.length > 0)
        .sort((a, b) => a.firstTurnIndex - b.firstTurnIndex || a.pageIndex - b.pageIndex)
    : [];

  const coldBlockIndex: Record<string, CliColdBlockRef> = {};
  if (rec.coldBlockIndex && typeof rec.coldBlockIndex === "object" && !Array.isArray(rec.coldBlockIndex)) {
    for (const [blockId, val] of Object.entries(rec.coldBlockIndex as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const entry = val as Record<string, unknown>;
      if (typeof entry.pageKey !== "string" || !entry.pageKey) continue;
      coldBlockIndex[blockId] = {
        pageKey: entry.pageKey,
        turnIndex: typeof entry.turnIndex === "number" && Number.isFinite(entry.turnIndex) ? Math.max(0, Math.floor(entry.turnIndex)) : 0,
        totalTextChars: typeof entry.totalTextChars === "number" && Number.isFinite(entry.totalTextChars) ? Math.max(0, Math.floor(entry.totalTextChars)) : 0,
        bytes: typeof entry.bytes === "number" && Number.isFinite(entry.bytes) ? Math.max(0, Math.floor(entry.bytes)) : 0
      };
    }
  }

  let truncation: CliStorageTruncationInfo | undefined;
  if (rec.truncation && typeof rec.truncation === "object" && !Array.isArray(rec.truncation)) {
    const tr = rec.truncation as Record<string, unknown>;
    if (tr.truncated === true) {
      const ranges = Array.isArray(tr.droppedTurnRanges)
        ? tr.droppedTurnRanges
            .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && !Array.isArray(r)))
            .map((r) => ({
              fromTurnIndex: typeof r.fromTurnIndex === "number" ? Math.max(1, Math.floor(r.fromTurnIndex)) : 1,
              toTurnIndex: typeof r.toTurnIndex === "number" ? Math.max(1, Math.floor(r.toTurnIndex)) : 1
            }))
        : [];
      truncation = {
        truncated: true,
        reason: tr.reason === "storage_unavailable" ? "storage_unavailable" : "storage_quota_exceeded",
        droppedTurnRanges: ranges,
        droppedBlockCount: typeof tr.droppedBlockCount === "number" && Number.isFinite(tr.droppedBlockCount) ? Math.max(0, Math.floor(tr.droppedBlockCount)) : 0,
        storageQuotaBytes:
          typeof tr.storageQuotaBytes === "number" && Number.isFinite(tr.storageQuotaBytes)
            ? Math.max(1, Math.floor(tr.storageQuotaBytes))
            : PLUGIN_RESOURCE_QUOTAS.maxStorageBytes,
        diagnosticMessage:
          typeof tr.diagnosticMessage === "string" && tr.diagnosticMessage
            ? tr.diagnosticMessage
            : "External CLI checkpoint storage quota reached; earliest turns were truncated.",
        updatedAt: typeof tr.updatedAt === "string" && tr.updatedAt ? tr.updatedAt : new Date().toISOString()
      };
    }
  }

  let maxTurnIndex = typeof rec.maxTurnIndex === "number" && Number.isFinite(rec.maxTurnIndex)
    ? Math.max(0, Math.floor(rec.maxTurnIndex))
    : 0;
  for (const p of coldPages) {
    if (p.lastTurnIndex > maxTurnIndex) maxTurnIndex = p.lastTurnIndex;
  }
  for (const t of fallbackTurns) {
    if (t.turnIndex > maxTurnIndex) maxTurnIndex = t.turnIndex;
  }

  const coldTurnTotal = coldPages.reduce((sum, p) => sum + p.turnCount, 0);
  const rawTotal = typeof rec.totalTurnCount === "number" && Number.isFinite(rec.totalTurnCount)
    ? Math.max(0, Math.floor(rec.totalTurnCount))
    : 0;
  const totalTurnCount = Math.max(rawTotal, coldTurnTotal + fallbackTurns.length);

  const maxPageIndex = coldPages.reduce((max, p) => Math.max(max, p.pageIndex + 1), 0);
  const nextPageIndex =
    typeof rec.nextPageIndex === "number" && Number.isFinite(rec.nextPageIndex)
      ? Math.max(maxPageIndex, Math.floor(rec.nextPageIndex))
      : maxPageIndex;

  return {
    totalTurnCount,
    maxTurnIndex,
    nextPageIndex,
    coldPages,
    coldBlockIndex,
    ...(truncation ? { truncation } : {})
  };
}

function coldKeyNonce(): string {
  return randomBytes(4).toString("hex");
}

/**
 * Globally unique, write-once immutable cold page keys.
 * Appending a cryptographic nonce after `<pageIndex>-` guarantees no two writers or generations
 * ever collide on the same physical key name, while keeping `<safeId>` unambiguously recoverable
 * via `lastIndexOf(":")` (safeId <= 80 chars => total key length <= 106 <= 128).
 */
export function makeColdTurnPageKey(cliSessionId: string, pageIndex: number): string {
  const safeId = cliSessionId.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 80);
  return `${CHECKPOINT_TURN_PAGE_PREFIX}${safeId}:${pageIndex}-${coldKeyNonce()}`;
}

export function makeColdBlockPageKey(cliSessionId: string, pageIndex: number): string {
  const safeId = cliSessionId.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 80);
  return `${CHECKPOINT_BLOCK_PAGE_PREFIX}${safeId}:${pageIndex}-${coldKeyNonce()}`;
}

export function isStorageQuotaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "CONTROL_STATE_QUOTA") return true;
  const msg = error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? "");
  return /CONTROL_STATE_QUOTA|storage is full|exceeds its size limit/i.test(msg);
}

export function mergeTurnRanges(
  ranges: readonly { fromTurnIndex: number; toTurnIndex: number }[]
): Array<{ fromTurnIndex: number; toTurnIndex: number }> {
  const valid = ranges
    .filter((r) => r.fromTurnIndex <= r.toTurnIndex && r.fromTurnIndex >= 1)
    .map((r) => ({ fromTurnIndex: r.fromTurnIndex, toTurnIndex: r.toTurnIndex }))
    .sort((a, b) => a.fromTurnIndex - b.fromTurnIndex || a.toTurnIndex - b.toTurnIndex);
  const merged: Array<{ fromTurnIndex: number; toTurnIndex: number }> = [];
  for (const item of valid) {
    const prev = merged[merged.length - 1];
    if (prev && item.fromTurnIndex <= prev.toTurnIndex + 1) {
      prev.toTurnIndex = Math.max(prev.toTurnIndex, item.toTurnIndex);
    } else {
      merged.push(item);
    }
  }
  return merged;
}

export function formatTurnRanges(ranges: readonly { fromTurnIndex: number; toTurnIndex: number }[]): string {
  return ranges
    .map((r) => (r.fromTurnIndex === r.toTurnIndex ? `#${r.fromTurnIndex}` : `#${r.fromTurnIndex}-#${r.toTurnIndex}`))
    .join(", ");
}

export function recordColdTruncation(
  coldHistory: CliSessionColdHistoryMeta,
  input: {
    fromTurnIndex?: number;
    toTurnIndex?: number;
    droppedBlockCount: number;
    reason?: "storage_quota_exceeded" | "storage_unavailable";
    storageQuotaBytes?: number;
  }
): CliStorageTruncationInfo {
  const reason = input.reason ?? "storage_quota_exceeded";
  const storageQuotaBytes = input.storageQuotaBytes ?? PLUGIN_RESOURCE_QUOTAS.maxStorageBytes;
  const existingRanges = coldHistory.truncation?.droppedTurnRanges ?? [];
  const nextRanges =
    input.fromTurnIndex !== undefined && input.toTurnIndex !== undefined && input.fromTurnIndex <= input.toTurnIndex
      ? mergeTurnRanges([...existingRanges, { fromTurnIndex: input.fromTurnIndex, toTurnIndex: input.toTurnIndex }])
      : mergeTurnRanges(existingRanges);
  const droppedBlockCount = (coldHistory.truncation?.droppedBlockCount ?? 0) + Math.max(0, input.droppedBlockCount);
  const rangeLabel = nextRanges.length > 0 ? `Turns ${formatTurnRanges(nextRanges)}` : `${droppedBlockCount} block(s)`;
  const quotaMiB = Math.max(1, Math.round(storageQuotaBytes / (1024 * 1024)));
  const diagnosticMessage =
    reason === "storage_unavailable"
      ? `历史分页存储不可用，已截断早期历史（${rangeLabel}，${droppedBlockCount} 块）。`
      : `触及外部 CLI 持久化存储上限（${quotaMiB} MiB），已按最旧优先淘汰并标记截断区间：${rangeLabel}（共 ${droppedBlockCount} 块）；请删除旧会话以释放配额。`;
  const info: CliStorageTruncationInfo = {
    truncated: true,
    reason,
    droppedTurnRanges: nextRanges,
    droppedBlockCount,
    storageQuotaBytes,
    diagnosticMessage,
    updatedAt: new Date().toISOString()
  };
  coldHistory.truncation = info;
  return info;
}

export function estimateJsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
}

export function buildColdTurnPagePayload(
  cliSessionId: string,
  pageIndex: number,
  turns: readonly CliTranscriptTurn[],
  fullBlockTexts: ReadonlyMap<string, string>
): { payload: ColdTurnPagePayload; meta: CliColdTurnPageMeta; blockRefs: Record<string, CliColdBlockRef> } {
  const clonedTurns: CliTranscriptTurn[] = turns.map((turn) => ({
    ...turn,
    ...(turn.attachments ? { attachments: turn.attachments.map((a) => ({ ...a })) } : {}),
    ...(turn.checkpoint ? { checkpoint: { ...turn.checkpoint } } : {}),
    blocks: turn.blocks.map((block) => ({
      ...block,
      ...(block.meta ? { meta: { ...block.meta } } : {})
    }))
  }));
  const embeddedFullTexts: Record<string, string> = {};
  const blockIds: string[] = [];
  const blockRefs: Record<string, CliColdBlockRef> = {};
  const key = makeColdTurnPageKey(cliSessionId, pageIndex);

  for (const turn of clonedTurns) {
    for (const block of turn.blocks) {
      blockIds.push(block.id);
      const full = fullBlockTexts.get(block.id);
      const effectiveText = full !== undefined && full.length >= block.text.length ? full : block.text;
      if (full !== undefined && full.length > block.text.length) {
        embeddedFullTexts[block.id] = full;
      }
      blockRefs[block.id] = {
        pageKey: key,
        turnIndex: turn.turnIndex,
        totalTextChars: effectiveText.length,
        bytes: Buffer.byteLength(effectiveText, "utf8")
      };
    }
  }

  const payload: ColdTurnPagePayload = {
    version: 1,
    cliSessionId,
    pageIndex,
    turns: clonedTurns,
    ...(Object.keys(embeddedFullTexts).length > 0 ? { fullBlockTexts: embeddedFullTexts } : {})
  };
  const bytes = estimateJsonBytes(payload);
  const firstTurnIndex = clonedTurns[0]?.turnIndex ?? 0;
  const lastTurnIndex = clonedTurns[clonedTurns.length - 1]?.turnIndex ?? firstTurnIndex;

  return {
    payload,
    meta: {
      pageIndex,
      key,
      firstTurnIndex,
      lastTurnIndex,
      turnCount: clonedTurns.length,
      bytes,
      blockIds
    },
    blockRefs
  };
}
