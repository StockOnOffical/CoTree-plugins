import path from "node:path";
import { randomUUID } from "node:crypto";
import { defineService, type PluginCheckpointBatchOp, type PluginCheckpointGuard, type PluginServiceContext } from "@cotree/plugin-sdk/service";
import { createPluginSubscriptionWaitRef, type PluginJsonValue, type PluginUiJsonObject } from "@cotree/plugin-sdk";
import {
  ALL_CLI_ENGINES,
  DEFAULT_EXTERNAL_CLI_SETTINGS,
  DEFAULT_PEER_ROOM_GUARDS,
  ENGINE_CAPABILITIES,
  OPTIONAL_CUSTOM_CLI_EXECUTABLES,
  PLUGIN_ID,
  PLUGIN_RESOURCE_QUOTAS,
  PLUGIN_SLASH_COMMANDS,
  PLUGIN_VERSION,
  SERVICE_ID,
  TRANSIENT_READ_RETRY_BACKOFF_MS,
  describeNativePeerMcpSupport,
  estimateModelContextWindow,
  evaluateUnsupportedRequestOptions,
  isAcpEngine,
  isCliEngine,
  isCliInteractionMode,
  isCliPermissionMode,
  isCliReasoningEffort,
  isCliServiceTier,
  isCliSessionStatus,
  isDiagnosticTracingStderrLine,
  isFatalProcessReadError,
  isTerminalCliStatus,
  listUnsupportedCapabilities,
  mapApprovalPolicyToPermissionMode,
  mapPermissionModeToClaudeMode,
  normalizeRelativeCwd,
  parseExternalCliSettings,
  resolveAcpCommandExecutable,
  sanitizeExtraArgs,
  sanitizeProcessEnvOverrides,
  stripAnsi,
  truncateText,
  waitForRetryBackoff,
  type CliApprovalDecision,
  type CliAttachmentRef,
  type CliAuthPreflight,
  type CliContextUsage,
  type CliEngine,
  type CliEngineModelCatalog,
  type CliEnginePreference,
  type ExternalCliRuntimeSettings,
  type CliInteractionMode,
  type CliModelOption,
  type CliNativeSessionEntry,
  type CliPendingIntervention,
  type CliPermissionMode,
  type CliPersistedSessionRecord,
  type CliQueuedMessage,
  type CliRailSessionSummary,
  type CliRunMode,
  type CliServiceTier,
  type CliSessionColdHistoryMeta,
  type CliSessionStatus,
  type CliSessionSummary,
  type CliSessionTranscript,
  type CliSlashCommandInfo,
  type CliSteerStrategy,
  type CliStopMode,
  type CliStorageTruncationInfo,
  type CliTimelineEvent,
  type CliTimelineEventType,
  type CliTranscriptBlock,
  type CliTranscriptBlockKind,
  type CliTranscriptDelta,
  type CliTranscriptTurn,
  type CliWorkspaceIsolation,
  type PeerMemberTransportMode,
  type PeerMessage,
  type PeerMessageKind,
  type PeerPersistedRoomRecord,
  type PeerReviewVerdict,
  type PeerRoomGuards,
  type PeerRoomMemberSummary,
  type PeerRoomMode,
  type PeerRoomPreset,
  type PeerRoomStatus,
  type PeerRoomSummary,
  type PeerTransport,
  type PeerWorkflowRule
} from "./shared.js";
import {
  ROOM_CREATE_EXAMPLE,
  ROOM_LEAVE_EXAMPLE,
  ROOM_SEND_EXAMPLE,
  START_TOOL_EXAMPLE,
  buildAcpPeerMcpServerSpec,
  buildClaudePeerMcpConfigJson,
  buildCodexPeerMcpArgs,
  buildForwardedPeerPrompt,
  buildPeerMemberSystemBrief,
  buildPeerMessageDedupeKey,
  buildPresetWorkflowRules,
  detectAskDeadlock,
  expandRoomMembersInput,
  isPeerMessageKind,
  isPeerReviewVerdict,
  isPeerRoomMode,
  isPeerRoomPreset,
  isPeerWorkflowTrigger,
  mergeAdvancedFields,
  normalizePeerRoomGuards,
  parsePeerEnvelopes,
  resolveRoomTaskKickoffAlias,
  validateRoomWriteGuard
} from "./peer-hub.js";
import {
  CHECKPOINT_BLOCK_PAGE_PREFIX,
  CHECKPOINT_TURN_PAGE_PREFIX,
  ColdHistoryPageMissingError,
  TURNS_PER_COLD_PAGE,
  buildColdTurnPagePayload,
  cloneColdHistory,
  createEmptyColdHistory,
  estimateJsonBytes,
  extractStrictColdPageRefsFromRawManifest,
  isStorageQuotaError,
  makeColdBlockPageKey,
  normalizeColdHistory,
  recordColdTruncation,
  type ColdTurnPagePayload
} from "./history-paging.js";
import {
  buildAntigravitySpawnArgs,
  buildAntigravityUserFrame,
  buildClaudeSpawnArgs,
  buildCodexInterventionResponse,
  buildCodexRpcNotification,
  buildCodexRpcRequest,
  buildCodexSpawnArgs,
  buildGeminiSpawnArgs,
  buildOpencodeRunSpawnArgs,
  buildQwenSpawnArgs,
  getCuratedClaudeModelOptions,
  getCuratedGeminiModelOptions,
  getCuratedQwenModelOptions,
  parseAntigravityModelsOutput,
  parseAntigravityStdoutLine,
  parseClaudeStdoutLine,
  parseCodexModelListResult,
  parseCodexStdoutLine,
  parseGeminiStdoutLine,
  parseOpencodeModelsOutput,
  parseOpencodeRunStdoutLine,
  parseQwenStdoutLine,
  type ParsedProtocolAction
} from "./protocols.js";
import { CodexSharedHost, CodexSharedHostPool } from "./adapters/codex-host.js";
import { ClaudeSdkSession } from "./adapters/claude-sdk.js";
import { UniversalAcpSession } from "./adapters/acp.js";
import { buildPortableHandoff } from "./handoff.js";
import {
  captureHiddenGitCheckpoint,
  computeGitWorkingTreeFingerprint,
  createManagedGitWorktree,
  diffHiddenGitCheckpoints,
  listWorkspaceGitFiles,
  removeManagedGitWorktree,
  restoreHiddenGitCheckpoint
} from "./git-checkpoints.js";

const CHECKPOINT_INDEX_KEY = "index";
const CHECKPOINT_PREFS_KEY = "prefs";
const CHECKPOINT_ROOMS_KEY = "rooms";
const CHECKPOINT_PROVIDER_CACHE_KEY = "provider-cache";
const CHECKPOINT_SESSION_PREFIX = "session:";
const MODEL_CATALOG_TTL_MS = 5 * 60_000;
const MAX_TIMELINE_EVENTS = 500;
const MAX_RECENT_DELTAS = 200;
const MAX_RECENT_DELTA_BYTES_PER_SESSION = 512 * 1024;
const MAX_RAW_TAIL_CHARS = 24_576;
const MAX_ASSISTANT_CHARS = 64_000;
const MAX_BLOCK_TEXT_CHARS = 24_000;
const MAX_FULL_BLOCK_TEXT_CHARS = 262_144;
const MAX_FULL_TEXT_BYTES_PER_SESSION = 4 * 1024 * 1024;
const MAX_GLOBAL_FULL_TEXT_BYTES = 48 * 1024 * 1024;
const WIRE_BLOCK_OMIT_THRESHOLD = 8_192;
const HEAVY_OMIT_UPSERT_INTERVAL_MS = 500;
const MAX_WIRE_EVENT_BYTES = 256 * 1024;
const MAX_SESSION_WAKE_BYTES = 48 * 1024;
const MAX_WIRE_META_JSON_BYTES = 16 * 1024;
const MAX_WIRE_EVENT_DATA_BYTES = 16 * 1024;
const AGENT_INLINE_BLOCK_CAP_MS = 30_000;
const MAX_PERSISTED_SESSIONS = 48;
const MAX_PERSISTED_TURNS = 64;
const MAX_PERSISTED_BLOCKS_PER_TURN = 60;
const MAX_PERSISTED_BLOCK_CHARS = 12_000;
const MAX_COLD_PAGE_BYTES = 128 * 1024;
const MAX_INLINE_MANIFEST_BYTES = 512 * 1024;
const DEFAULT_MAX_LINE_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_QUOTA_RECLAIM_ROUNDS = 24;
const DEFAULT_TRANSCRIPT_TURN_WINDOW = 24;
const ROLLING_LOG_WINDOW_BYTES = 16 * 1024 * 1024;
const READ_PAGE_MAX_BYTES = 1_048_576;
const NO_COLOR_ENV: Record<string, string> = { NO_COLOR: "1", CLICOLOR: "0", MISE_OFFLINE: "1" };
const SSE_COALESCE_MS = 45;
const PERSIST_DEBOUNCE_MS = 400;

function effectiveMaxLineBufferBytes(): number {
  const raw = process.env.COTREE_EXTERNAL_CLI_MAX_LINE_BUFFER_BYTES;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(1_024, Math.min(32 * 1024 * 1024, Math.floor(parsed)));
    }
  }
  return DEFAULT_MAX_LINE_BUFFER_BYTES;
}

type SessionRecord = {
  cliSessionId: string;
  engine: CliEngine;
  mode: CliRunMode;
  status: CliSessionStatus;
  label?: string;
  processId: string;
  executionWorkspace: string;
  cwdRelative: string;
  isWorktree: boolean;
  ownerSessionId?: string;
  ownerRunId?: string;
  ownerAgentId?: string;
  externalSessionId?: string;
  activeTurnId?: string;
  model?: string;
  reasoningEffort?: string;
  approvalPolicy?: string;
  permissionMode: CliPermissionMode;
  interactionMode: CliInteractionMode;
  serviceTier: CliServiceTier;
  sandbox?: string;
  customExecutableId?: string;
  customEnv?: Record<string, string>;
  extraArgs: string[];
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
  exitCode?: number;
  signal?: string;
  executionSettled: boolean;
  truncatedLog: boolean;
  nextSeq: number;
  completedTurns: number;
  events: CliTimelineEvent[];
  turns: CliTranscriptTurn[];
  coldHistory: CliSessionColdHistoryMeta;
  blockIndex: Map<string, CliTranscriptBlock>;
  blockFullText: Map<string, string>;
  blockFullTextBytes: number;
  blockOmitEmitAt: Map<string, number>;
  pendingInterventions: CliPendingIntervention[];
  queue: CliQueuedMessage[];
  queuePaused: boolean;
  currentTurnAssistantText: string;
  lastAssistantText: string;
  lastActivitySummary: string;
  totalUsage?: Record<string, unknown>;
  contextUsage?: CliContextUsage;
  totalCostUsd?: number;
  lastError?: string;
  forkedFromSessionId?: string;
  handoffFromEngine?: CliEngine;
  pendingHandoffPrefix?: string;
  rawStdoutTail: string;
  rawStderrTail: string;
  stdoutLineBuffer: string;
  stderrLineBuffer: string;
  stdoutLineOverflowed?: boolean;
  stderrLineOverflowed?: boolean;
  writeChain: Promise<void>;
  waiters: Set<() => void>;
  readerActive: boolean;
  emitTimer?: ReturnType<typeof setTimeout>;
  pendingEmitEvent?: CliTimelineEvent;
  interactiveIdleTimer?: ReturnType<typeof setTimeout>;
  interactiveIdleGeneration: number;
  deltaSeq: number;
  pendingDeltas: CliTranscriptDelta[];
  recentDeltas: Array<{ seq: number; delta: CliTranscriptDelta; bytes: number }>;
  recentDeltasBytes: number;
  lastRailFingerprint: string;
  gitEnabled?: boolean;
  codexHost?: CodexSharedHost;
  claudeSession?: ClaudeSdkSession;
  acpSession?: UniversalAcpSession;
  antigravitySpawnFlags?: {
    model?: string;
    permissionMode: CliPermissionMode;
    interactionMode: CliInteractionMode;
  };
  isolation?: CliWorkspaceIsolation;
  managedWorktreePath?: string;
  worktreeBaseCommit?: string;
  keepWorktreeOnStop?: boolean;
  roomId?: string;
  roomAlias?: string;
  roomRole?: string;
  peerTransport?: PeerMemberTransportMode;
  peerMcpRuntime?: {
    tokenId?: string;
    token?: string;
    bridgeUrl?: string;
    shimPath?: string;
    nodeExecPath?: string;
    inProcessClaude?: boolean;
  };
  drainingQueue: boolean;
};

type CallerMetadata = {
  runId?: string;
  agentId?: string;
  workspace: string;
  sessionId?: string;
  toolCallId?: string;
};

type WaitUntilMode = "turn_or_intervention" | "change" | "settled";

type WaitSubscription = {
  subscriptionId: string;
  cliSessionId: string;
  until: WaitUntilMode;
  afterSeq: number;
  runId?: string;
  sessionId?: string;
  toolCallId?: string;
  eventLimit: number;
  createdAt: string;
  auto?: boolean;
};

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function appendTail(current: string, chunk: string, limit = MAX_RAW_TAIL_CHARS): string {
  if (!chunk) return current;
  const combined = current + chunk;
  return combined.length <= limit ? combined : combined.slice(combined.length - limit);
}

function appendBounded(current: string, chunk: string, limit: number): string {
  if (!chunk) return current;
  const combined = current + chunk;
  return combined.length <= limit ? combined : combined.slice(combined.length - limit);
}

function sameWorkspace(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function parseAttachments(raw: unknown): CliAttachmentRef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: CliAttachmentRef[] = [];
  for (const item of raw.slice(0, 12)) {
    const rec = asObject(item);
    const filePath = asNonEmptyString(rec.path);
    if (!filePath) continue;
    const fileName = asNonEmptyString(rec.fileName) ?? (path.basename(filePath) || "attachment");
    const attachmentId = asNonEmptyString(rec.attachmentId) ?? `att_${randomUUID().slice(0, 8)}`;
    const mimeType = asNonEmptyString(rec.mimeType) ?? "application/octet-stream";
    const bytes = asNumber(rec.bytes) ?? 0;
    out.push({ attachmentId, path: filePath, fileName, mimeType, bytes });
  }
  return out.length > 0 ? out : undefined;
}

const sessionMutationTails = new Map<string, Promise<void>>();

function withSessionMutationGate<T>(cliSessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = (sessionMutationTails.get(cliSessionId) ?? Promise.resolve()).catch(() => undefined);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const nextTail = prev.then(() => gate);
  sessionMutationTails.set(cliSessionId, nextTail);
  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
      if (sessionMutationTails.get(cliSessionId) === nextTail) {
        sessionMutationTails.delete(cliSessionId);
      }
    }
  });
}

async function drainActiveSessionMutationGates(maxWaitMs = 5_000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (sessionMutationTails.size > 0 && Date.now() < deadline) {
    const remainingMs = Math.max(10, deadline - Date.now());
    const pending = [...sessionMutationTails.values()];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remainingMs);
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

function formatCliOperationError(engine: CliEngine, rawMessage: string): string {
  const clean = stripAnsi(rawMessage).trim();
  if (/already has an active writer/i.test(clean)) {
    return `${ENGINE_CAPABILITIES[engine].displayName} 会话线程正被另一个进程占用（active writer 冲突），请先终止占用该线程的会话后重试。（${clean}）`;
  }
  const timeoutMatch = /^(?:Codex|ACP) RPC '([^']+)' timed out after (\d+)ms\.?$/i.exec(clean);
  if (timeoutMatch) {
    return `${ENGINE_CAPABILITIES[engine].displayName} RPC '${timeoutMatch[1]}' 响应超时（${timeoutMatch[2]}ms），请重试。`;
  }
  if (/TLS handshake timeout|i\/o timeout|context deadline exceeded|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|ECONNRESET/i.test(clean)) {
    return `${ENGINE_CAPABILITIES[engine].displayName} 上游网络/TLS 连接超时（请检查网络或代理设置后重试/续聊）：${clean}`;
  }
  return clean || `${ENGINE_CAPABILITIES[engine].displayName} 操作失败。`;
}

function sanitizePersistedTurns(turns: CliTranscriptTurn[]): CliTranscriptTurn[] {
  return turns.map((turn) => ({
    ...turn,
    blocks: (Array.isArray(turn.blocks) ? turn.blocks : []).map((block) => {
      const cleanedText = stripAnsi(typeof block.text === "string" ? block.text : "");
      const cleanedTitle = stripAnsi(typeof block.title === "string" ? block.title : "");
      if (block.kind === "stderr") {
        const lines = cleanedText.split(/\r?\n/).filter((l) => l.trim().length > 0);
        const allDiag = lines.length > 0 && lines.every((l) => isDiagnosticTracingStderrLine(l));
        return {
          ...block,
          status: block.status === "streaming" ? "completed" : block.status,
          title: allDiag ? "运行诊断日志 (stderr)" : cleanedTitle || "标准错误输出 (stderr)",
          text: cleanedText,
          meta: {
            ...(block.meta ?? {}),
            diagnostic: block.meta?.diagnostic === false ? false : allDiag,
            lineCount: lines.length || (typeof block.meta?.lineCount === "number" ? block.meta.lineCount : 1)
          }
        };
      }
      return {
        ...block,
        title: cleanedTitle,
        text: cleanedText
      };
    })
  }));
}

class ExternalCliPreDispatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExternalCliPreDispatchError";
  }
}

function makeToolError(
  code: string,
  message: string,
  recoverable = true,
  output?: PluginUiJsonObject
): PluginUiJsonObject {
  return {
    ok: false,
    ...(output ? { output } : {}),
    error: {
      code,
      message,
      recoverable
    }
  };
}

function toStrictJsonValue(value: unknown): PluginJsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toStrictJsonValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, PluginJsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = toStrictJsonValue(v);
      }
    }
    return out;
  }
  return null;
}

// ============================================================================
// Service state
// ============================================================================

let lifecycleContext: PluginServiceContext | undefined;
const codexPool = new CodexSharedHostPool(() => lifecycleContext);
let focusedCliSessionId: string | undefined;
let lastExplicitFocusAt = 0;
const sessions = new Map<string, SessionRecord>();
const waitSubscriptions = new Map<string, WaitSubscription>();
const historyRecords = new Map<string, CliPersistedSessionRecord>();
const modelCatalogCache = new Map<CliEngine, { expiresAt: number; catalog: CliEngineModelCatalog }>();
const observedEngineModels = new Map<CliEngine, Set<string>>();
const providerSlashCommands = new Map<CliEngine, CliSlashCommandInfo[]>();
let enginePreferences: Partial<Record<CliEngine, CliEnginePreference>> = {};

let cachedEngineSnapshot: Record<string, Record<string, unknown>> = {};
let cachedEngineProbedAt = 0;
let cachedEngineHydratedFromDisk = false;
let inFlightEngineProbe: Promise<Record<string, unknown>> | undefined;
const inFlightTargetEngineProbes = new Map<string, Promise<Record<string, unknown>>>();

const checkpointRevisions = new Map<string, number>();
const quarantinedCorruptSessions = new Set<string>();
let persistChain: Promise<void> = Promise.resolve();
let prefsMutationChain: Promise<void> = Promise.resolve();
let persistTimer: ReturnType<typeof setTimeout> | undefined;
const dirtySessionIds = new Set<string>();
let dirtyIndex = false;
let dirtyPrefs = false;
let dirtyRooms = false;
let dirtyProviderCache = false;
const deletedSessionIds = new Set<string>();
const globalFullTextOrder = new Map<string, { session: SessionRecord; blockId: string; bytes: number }>();
let globalFullTextBytes = 0;

function fullTextKey(cliSessionId: string, blockId: string): string {
  return `${cliSessionId}\0${blockId}`;
}

function deleteBlockFullTextEntry(session: SessionRecord, blockId: string): void {
  const existing = session.blockFullText.get(blockId);
  if (existing !== undefined) {
    const prevBytes = Buffer.byteLength(existing, "utf8");
    session.blockFullText.delete(blockId);
    session.blockFullTextBytes = Math.max(0, session.blockFullTextBytes - prevBytes);
  }
  const key = fullTextKey(session.cliSessionId, blockId);
  const globalEntry = globalFullTextOrder.get(key);
  if (globalEntry) {
    globalFullTextOrder.delete(key);
    globalFullTextBytes = Math.max(0, globalFullTextBytes - globalEntry.bytes);
  }
}

function clearSessionFullText(session: SessionRecord): void {
  for (const blockId of [...session.blockFullText.keys()]) {
    deleteBlockFullTextEntry(session, blockId);
  }
  session.blockFullText.clear();
  session.blockFullTextBytes = 0;
  session.blockOmitEmitAt.clear();
}

function setBlockFullText(session: SessionRecord, blockId: string, text: string): void {
  deleteBlockFullTextEntry(session, blockId);
  const bytes = Buffer.byteLength(text, "utf8");
  session.blockFullText.set(blockId, text);
  session.blockFullTextBytes += bytes;
  const key = fullTextKey(session.cliSessionId, blockId);
  globalFullTextOrder.set(key, { session, blockId, bytes });
  globalFullTextBytes += bytes;

  while (session.blockFullTextBytes > MAX_FULL_TEXT_BYTES_PER_SESSION && session.blockFullText.size > 1) {
    const oldestBlockId = session.blockFullText.keys().next().value;
    if (!oldestBlockId) break;
    deleteBlockFullTextEntry(session, oldestBlockId);
  }
  while (globalFullTextBytes > MAX_GLOBAL_FULL_TEXT_BYTES && globalFullTextOrder.size > 1) {
    const oldest = globalFullTextOrder.values().next().value;
    if (!oldest) break;
    deleteBlockFullTextEntry(oldest.session, oldest.blockId);
  }
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
}

function compactRecordForWire(
  input: Record<string, unknown> | undefined,
  maxBytes: number
): Record<string, unknown> | undefined {
  if (!input) return undefined;
  if (jsonByteLength(input) <= maxBytes) return input;
  const compacted: Record<string, unknown> = {};
  let used = 2;
  for (const [key, val] of Object.entries(input)) {
    let nextVal: unknown = val;
    if (typeof val === "string" && val.length > 512) {
      nextVal = truncateText(val, 512);
    } else if (val && typeof val === "object" && jsonByteLength(val) > 2_048) {
      nextVal = truncateText(JSON.stringify(val), 512);
    }
    const entryBytes = jsonByteLength(key) + jsonByteLength(nextVal) + 4;
    if (used + entryBytes > maxBytes) {
      compacted._wireTruncated = true;
      break;
    }
    compacted[key] = nextVal;
    used += entryBytes;
  }
  return compacted;
}

function compactTimelineEventForWire(event: CliTimelineEvent | undefined): CliTimelineEvent | undefined {
  if (!event) return undefined;
  const summary = event.summary.length > 2_000 ? truncateText(event.summary, 2_000) : event.summary;
  const data = compactRecordForWire(event.data, MAX_WIRE_EVENT_DATA_BYTES);
  if (summary === event.summary && data === event.data) return event;
  return {
    ...event,
    summary,
    ...(data ? { data } : {})
  };
}

function effectiveEmitCoalesceMs(): number {
  let active = 0;
  for (const session of sessions.values()) {
    if (!session.executionSettled && (session.status === "running" || session.status === "starting")) {
      active += 1;
    }
  }
  if (active > 8) return 140;
  if (active >= 4) return 80;
  return SSE_COALESCE_MS;
}

function effectivePersistDebounceMs(): number {
  return dirtySessionIds.size >= 4 ? 1_000 : PERSIST_DEBOUNCE_MS;
}

function shrinkPayloadToWireBudget(topic: string, strict: PluginJsonValue): PluginJsonValue {
  if (jsonByteLength(strict) <= MAX_WIRE_EVENT_BYTES) return strict;
  if (!strict || typeof strict !== "object" || Array.isArray(strict)) {
    return typeof strict === "string" ? truncateText(strict, 32_000) : strict;
  }
  const rec = strict as Record<string, PluginJsonValue>;
  if (topic === "engines.updated" && rec.engines && typeof rec.engines === "object" && !Array.isArray(rec.engines)) {
    const slimEngines: Record<string, unknown> = {};
    for (const [eng, rawVal] of Object.entries(rec.engines as Record<string, unknown>)) {
      const engObj = asObject(rawVal);
      const catalog = asObject(engObj.modelCatalog);
      const models = Array.isArray(catalog.models)
        ? catalog.models.slice(0, 40).map((m) => {
            const mo = asObject(m);
            return {
              id: mo.id,
              displayName: mo.displayName,
              ...(mo.isDefault ? { isDefault: true } : {}),
              ...(mo.group ? { group: mo.group } : {}),
              ...(Array.isArray(mo.supportedReasoningEfforts)
                ? { supportedReasoningEfforts: mo.supportedReasoningEfforts }
                : {})
            };
          })
        : undefined;
      slimEngines[eng] = {
        ...engObj,
        ...(models ? { modelCatalog: { ...catalog, models, slashCommands: undefined } } : {})
      };
    }
    const candidate = toStrictJsonValue({ engines: slimEngines });
    if (jsonByteLength(candidate) <= MAX_WIRE_EVENT_BYTES) return candidate;
  }
  if (topic === "rail.updated" && rec.summary && typeof rec.summary === "object" && !Array.isArray(rec.summary)) {
    const summary = rec.summary as Record<string, unknown>;
    const candidate = toStrictJsonValue({
      summary: {
        ...summary,
        pendingInterventions: Array.isArray(summary.pendingInterventions)
          ? (summary.pendingInterventions as Array<Record<string, unknown>>).slice(0, 8).map((item) => ({
              id: item.id,
              requestId: item.requestId,
              kind: item.kind,
              method: item.method,
              title: typeof item.title === "string" ? truncateText(item.title, 200) : "",
              details: {},
              createdAt: item.createdAt
            }))
          : [],
        ...(typeof summary.lastAssistantPreview === "string"
          ? { lastAssistantPreview: truncateText(summary.lastAssistantPreview, 240) }
          : {}),
        ...(typeof summary.lastError === "string" ? { lastError: truncateText(summary.lastError, 500) } : {})
      }
    });
    if (jsonByteLength(candidate) <= MAX_WIRE_EVENT_BYTES) return candidate;
  }
  return toStrictJsonValue({
    truncated: true,
    topic,
    ...(typeof rec.cliSessionId === "string" ? { cliSessionId: rec.cliSessionId } : {}),
    ...(typeof rec.latestSeq === "number" ? { latestSeq: rec.latestSeq } : {})
  });
}

function safeEmitEvent(ctx: PluginServiceContext | undefined, topic: string, payload: unknown): Promise<void> {
  if (!ctx || ctx.signal.aborted) return Promise.resolve();
  const strict = shrinkPayloadToWireBudget(topic, toStrictJsonValue(payload));
  if (jsonByteLength(strict) > MAX_WIRE_EVENT_BYTES) {
    return Promise.resolve();
  }
  return ctx.events.emit(topic, strict).catch(() => undefined);
}
let runtimeSettings: ExternalCliRuntimeSettings = {
  ...DEFAULT_EXTERNAL_CLI_SETTINGS,
  historyLimits: { ...DEFAULT_EXTERNAL_CLI_SETTINGS.historyLimits }
};

async function refreshRuntimeSettings(ctx?: PluginServiceContext): Promise<ExternalCliRuntimeSettings> {
  const reader = ctx?.settings ?? lifecycleContext?.settings;
  if (!reader) return runtimeSettings;
  try {
    const raw = await reader.read();
    runtimeSettings = parseExternalCliSettings(raw);
  } catch {
    // Keep current validated defaults/settings if settings read fails.
  }
  return runtimeSettings;
}

function recordObservedModel(engine: CliEngine, model?: string): void {
  if (!model) return;
  let set = observedEngineModels.get(engine);
  if (!set) {
    set = new Set();
    observedEngineModels.set(engine, set);
  }
  if (!set.has(model)) {
    set.add(model);
    // Update cached catalog IN-PLACE instead of deleting cache and triggering redundant probes.
    const cached = modelCatalogCache.get(engine);
    if (cached && !cached.catalog.models.some((m) => m.id === model)) {
      const extra: CliModelOption = {
        id: model,
        displayName: model,
        group: "本机已观测模型",
        ...(engine === "claude" ? { supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] } : {})
      };
      cached.catalog = {
        ...cached.catalog,
        models: [extra, ...cached.catalog.models]
      };
      const snap = cachedEngineSnapshot[engine];
      if (snap) {
        snap.modelCatalog = cached.catalog;
      }
    }
  }
}

function computeContextUsage(
  session: SessionRecord,
  usage: Record<string, unknown>,
  explicitWindow?: number,
  costUsd?: number
): CliContextUsage {
  const inputTokens =
    asNumber(usage.input_tokens) ??
    asNumber(usage.inputTokens) ??
    asNumber(usage.prompt_tokens) ??
    asNumber(asObject(usage.last).inputTokens);
  const outputTokens =
    asNumber(usage.output_tokens) ??
    asNumber(usage.outputTokens) ??
    asNumber(usage.completion_tokens) ??
    asNumber(asObject(usage.last).outputTokens);
  const cacheReadTokens =
    asNumber(usage.cache_read_input_tokens) ??
    asNumber(usage.cached_input_tokens) ??
    asNumber(usage.cacheReadTokens) ??
    asNumber(asObject(usage.last).cachedInputTokens);
  const reportedTotal =
    asNumber(usage.total_tokens) ??
    asNumber(usage.totalTokens) ??
    asNumber(asObject(usage.last).totalTokens);
  const totalTokens =
    reportedTotal ??
    ((inputTokens ?? 0) + (outputTokens ?? 0) + (cacheReadTokens ?? 0) || undefined);
  const estimated = estimateModelContextWindow(session.engine, session.model);
  const contextWindow = explicitWindow ?? session.contextUsage?.contextWindow ?? estimated.contextWindow;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    contextWindow,
    ...(estimated.autoCompactAt ? { autoCompactAt: estimated.autoCompactAt } : {}),
    ...(costUsd !== undefined
      ? { costUsd }
      : session.totalCostUsd !== undefined
        ? { costUsd: session.totalCostUsd }
        : {})
  };
}

function toSummary(session: SessionRecord): CliSessionSummary {
  const coldTurnCount = session.coldHistory.coldPages.reduce((sum, p) => sum + p.turnCount, 0);
  const turnCount = Math.max(session.coldHistory.totalTurnCount, coldTurnCount + session.turns.length);
  return {
    cliSessionId: session.cliSessionId,
    engine: session.engine,
    mode: session.mode,
    origin: "live",
    status: session.status,
    ...(session.label ? { label: session.label } : {}),
    processId: session.processId,
    executionWorkspace: session.executionWorkspace,
    cwdRelative: session.cwdRelative,
    isWorktree: session.isWorktree,
    ...(session.ownerSessionId ? { ownerSessionId: session.ownerSessionId } : {}),
    ...(session.ownerRunId ? { ownerRunId: session.ownerRunId } : {}),
    ...(session.ownerAgentId ? { ownerAgentId: session.ownerAgentId } : {}),
    ...(session.externalSessionId ? { externalSessionId: session.externalSessionId } : {}),
    ...(session.activeTurnId ? { activeTurnId: session.activeTurnId } : {}),
    ...(session.model ? { model: session.model } : {}),
    ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
    permissionMode: session.permissionMode,
    interactionMode: session.interactionMode,
    serviceTier: session.serviceTier,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.endedAt ? { endedAt: session.endedAt } : {}),
    ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
    ...(session.signal ? { signal: session.signal } : {}),
    executionSettled: session.executionSettled,
    truncatedLog: session.truncatedLog,
    latestSeq: session.nextSeq - 1,
    turnCount,
    queuedCount: session.queue.length,
    queuePaused: session.queuePaused,
    pendingInterventions: session.pendingInterventions.map((item) => ({ ...item })),
    lastAssistantText: session.lastAssistantText || session.currentTurnAssistantText,
    lastActivitySummary: session.lastActivitySummary,
    ...(session.totalUsage ? { totalUsage: session.totalUsage } : {}),
    ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
    ...(session.totalCostUsd !== undefined ? { totalCostUsd: session.totalCostUsd } : {}),
    ...(session.lastError ? { lastError: session.lastError } : {}),
    ...(session.forkedFromSessionId ? { forkedFromSessionId: session.forkedFromSessionId } : {}),
    ...(session.handoffFromEngine ? { handoffFromEngine: session.handoffFromEngine } : {}),
    ...(session.coldHistory.truncation ? { historyTruncation: session.coldHistory.truncation } : {}),
    ...(session.isolation ? { isolation: session.isolation } : {}),
    ...(session.managedWorktreePath ? { managedWorktreePath: session.managedWorktreePath } : {}),
    ...(session.worktreeBaseCommit ? { worktreeBaseCommit: session.worktreeBaseCommit } : {}),
    ...(session.keepWorktreeOnStop !== undefined ? { keepWorktreeOnStop: session.keepWorktreeOnStop } : {}),
    ...(session.roomId ? { roomId: session.roomId } : {}),
    ...(session.roomAlias ? { roomAlias: session.roomAlias } : {}),
    ...(session.roomRole ? { roomRole: session.roomRole } : {}),
    ...(session.peerTransport ? { peerTransport: session.peerTransport } : {})
  };
}

function toRailSummary(session: SessionRecord): CliRailSessionSummary {
  const full = toSummary(session);
  const { lastAssistantText, ...rest } = full;
  return {
    ...rest,
    lastAssistantPreview: truncateText(lastAssistantText.replace(/\s+/g, " ").trim(), 240)
  };
}

function computeRailFingerprint(rail: CliRailSessionSummary): string {
  return JSON.stringify([
    rail.status,
    rail.label,
    rail.turnCount,
    rail.queuedCount,
    rail.queuePaused,
    rail.pendingInterventions.length,
    rail.model,
    rail.reasoningEffort,
    rail.permissionMode,
    rail.interactionMode,
    rail.serviceTier,
    rail.externalSessionId,
    rail.lastAssistantPreview,
    rail.lastActivitySummary,
    rail.lastError,
    rail.contextUsage?.totalTokens,
    rail.roomId,
    rail.roomAlias,
    rail.peerTransport
  ]);
}

function isUnsettledRecoverablePersistedRecord(record: CliPersistedSessionRecord): boolean {
  if (record.executionSettled === false) return true;
  if (record.status === "needs_intervention" && (record.pendingInterventions?.length ?? 0) > 0) return true;
  return false;
}

function historyToSummary(record: CliPersistedSessionRecord): CliSessionSummary {
  const recoverable = isUnsettledRecoverablePersistedRecord(record);
  const status: CliSessionStatus = recoverable
    ? record.status
    : isTerminalCliStatus(record.status)
      ? record.status
      : "exited";
  const coldTurnCount = record.coldHistory?.coldPages.reduce((sum, p) => sum + p.turnCount, 0) ?? 0;
  const turnCount = Math.max(record.coldHistory?.totalTurnCount ?? 0, coldTurnCount + record.turns.length);
  return {
    cliSessionId: record.cliSessionId,
    engine: record.engine,
    mode: record.mode,
    origin: "history",
    status,
    ...(record.label ? { label: record.label } : {}),
    processId: recoverable ? (record.processId ?? "") : "settled-history",
    executionWorkspace: record.executionWorkspace,
    cwdRelative: record.cwdRelative,
    isWorktree: record.isWorktree,
    ...(record.ownerSessionId ? { ownerSessionId: record.ownerSessionId } : {}),
    ...(record.ownerRunId ? { ownerRunId: record.ownerRunId } : {}),
    ...(record.ownerAgentId ? { ownerAgentId: record.ownerAgentId } : {}),
    ...(record.externalSessionId ? { externalSessionId: record.externalSessionId } : {}),
    ...(recoverable && record.activeTurnId ? { activeTurnId: record.activeTurnId } : {}),
    ...(record.model ? { model: record.model } : {}),
    ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
    permissionMode: record.permissionMode ?? mapApprovalPolicyToPermissionMode(record.approvalPolicy),
    interactionMode: record.interactionMode ?? "default",
    serviceTier: record.serviceTier ?? "default",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.endedAt ? { endedAt: record.endedAt } : {}),
    ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
    ...(record.signal ? { signal: record.signal } : {}),
    executionSettled: !recoverable,
    truncatedLog: false,
    latestSeq: 0,
    turnCount,
    queuedCount: 0,
    queuePaused: false,
    pendingInterventions: recoverable ? (record.pendingInterventions ?? []).map((item) => ({ ...item })) : [],
    lastAssistantText: record.lastAssistantText,
    lastActivitySummary: record.lastActivitySummary || "历史托管会话",
    ...(record.totalUsage ? { totalUsage: record.totalUsage } : {}),
    ...(record.contextUsage ? { contextUsage: record.contextUsage } : {}),
    ...(record.totalCostUsd !== undefined ? { totalCostUsd: record.totalCostUsd } : {}),
    ...(record.lastError ? { lastError: record.lastError } : {}),
    ...(record.forkedFromSessionId ? { forkedFromSessionId: record.forkedFromSessionId } : {}),
    ...(record.handoffFromEngine ? { handoffFromEngine: record.handoffFromEngine } : {}),
    ...(record.coldHistory?.truncation ? { historyTruncation: record.coldHistory.truncation } : {}),
    ...(record.isolation ? { isolation: record.isolation } : {}),
    ...(record.managedWorktreePath ? { managedWorktreePath: record.managedWorktreePath } : {}),
    ...(record.worktreeBaseCommit ? { worktreeBaseCommit: record.worktreeBaseCommit } : {}),
    ...(record.keepWorktreeOnStop !== undefined ? { keepWorktreeOnStop: record.keepWorktreeOnStop } : {}),
    ...(record.roomId ? { roomId: record.roomId } : {}),
    ...(record.roomAlias ? { roomAlias: record.roomAlias } : {}),
    ...(record.roomRole ? { roomRole: record.roomRole } : {}),
    ...(record.peerTransport ? { peerTransport: record.peerTransport } : {})
  };
}

function projectBlockForWire(
  session: SessionRecord | undefined,
  block: CliTranscriptBlock,
  maxTextChars = WIRE_BLOCK_OMIT_THRESHOLD
): CliTranscriptBlock {
  const coldLen = session?.coldHistory.coldBlockIndex[block.id]?.totalTextChars ?? 0;
  const fullLen = Math.max(
    session?.blockFullText.get(block.id)?.length ?? 0,
    block.totalTextChars ?? 0,
    coldLen,
    block.text.length
  );
  const heavyKind = block.kind === "command" || block.kind === "file_change" || block.kind === "tool";
  const wireMeta = compactRecordForWire(block.meta, MAX_WIRE_META_JSON_BYTES);
  const clonedMeta = wireMeta ? { ...wireMeta } : undefined;
  const needsTrunc =
    (heavyKind && block.text.length > maxTextChars) ||
    block.text.length > Math.max(maxTextChars, MAX_BLOCK_TEXT_CHARS);
  if (needsTrunc) {
    return {
      ...block,
      ...(clonedMeta ? { meta: clonedMeta } : {}),
      text: `${block.text.slice(0, maxTextChars)}\n...[已省略剩余输出，点击展开完整内容]`,
      outputOmitted: true,
      totalTextChars: fullLen
    };
  }
  return {
    ...block,
    ...(clonedMeta ? { meta: clonedMeta } : {}),
    ...(fullLen > block.text.length ? { outputOmitted: true, totalTextChars: fullLen } : {})
  };
}

function projectTurnForWire(session: SessionRecord | undefined, turn: CliTranscriptTurn): CliTranscriptTurn {
  return {
    ...turn,
    blocks: turn.blocks.map((block) => projectBlockForWire(session, block))
  };
}

function cloneTurnsDeep(turns: readonly CliTranscriptTurn[]): CliTranscriptTurn[] {
  return turns.map((turn) => ({
    ...turn,
    ...(turn.attachments ? { attachments: turn.attachments.map((a) => ({ ...a })) } : {}),
    ...(turn.checkpoint ? { checkpoint: { ...turn.checkpoint } } : {}),
    blocks: turn.blocks.map((block) => ({
      ...block,
      ...(block.meta ? { meta: { ...block.meta } } : {})
    }))
  }));
}

function toPersisted(session: SessionRecord): CliPersistedSessionRecord {
  const coldHistory = cloneColdHistory(session.coldHistory);
  const coldTurnCount = coldHistory.coldPages.reduce((sum, p) => sum + p.turnCount, 0);
  coldHistory.totalTurnCount = Math.max(coldHistory.totalTurnCount, coldTurnCount + session.turns.length);
  for (const turn of session.turns) {
    if (turn.turnIndex > coldHistory.maxTurnIndex) coldHistory.maxTurnIndex = turn.turnIndex;
  }
  const hasUnsettledState =
    !session.executionSettled ||
    (session.status === "needs_intervention" && session.pendingInterventions.length > 0);
  return {
    cliSessionId: session.cliSessionId,
    engine: session.engine,
    mode: session.mode,
    status: session.status,
    ...(session.label ? { label: session.label } : {}),
    executionWorkspace: session.executionWorkspace,
    cwdRelative: session.cwdRelative,
    isWorktree: session.isWorktree,
    ...(session.ownerSessionId ? { ownerSessionId: session.ownerSessionId } : {}),
    ...(session.ownerRunId ? { ownerRunId: session.ownerRunId } : {}),
    ...(session.ownerAgentId ? { ownerAgentId: session.ownerAgentId } : {}),
    ...(session.externalSessionId ? { externalSessionId: session.externalSessionId } : {}),
    ...(session.model ? { model: session.model } : {}),
    ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
    ...(session.approvalPolicy ? { approvalPolicy: session.approvalPolicy } : {}),
    permissionMode: session.permissionMode,
    interactionMode: session.interactionMode,
    serviceTier: session.serviceTier,
    ...(session.sandbox ? { sandbox: session.sandbox } : {}),
    ...(session.extraArgs.length ? { extraArgs: [...session.extraArgs] } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(session.endedAt ? { endedAt: session.endedAt } : {}),
    ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
    ...(session.signal ? { signal: session.signal } : {}),
    executionSettled: session.executionSettled,
    ...(hasUnsettledState && session.processId ? { processId: session.processId } : {}),
    ...(hasUnsettledState && session.activeTurnId ? { activeTurnId: session.activeTurnId } : {}),
    ...(session.pendingInterventions.length > 0
      ? { pendingInterventions: session.pendingInterventions.map((item) => ({ ...item })) }
      : {}),
    lastAssistantText: truncateText(session.lastAssistantText || session.currentTurnAssistantText, 4000),
    lastActivitySummary: truncateText(session.lastActivitySummary, 300),
    ...(session.lastError ? { lastError: truncateText(session.lastError, 1000) } : {}),
    ...(session.totalUsage ? { totalUsage: session.totalUsage } : {}),
    ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
    ...(session.totalCostUsd !== undefined ? { totalCostUsd: session.totalCostUsd } : {}),
    ...(session.forkedFromSessionId ? { forkedFromSessionId: session.forkedFromSessionId } : {}),
    ...(session.handoffFromEngine ? { handoffFromEngine: session.handoffFromEngine } : {}),
    ...(session.isolation ? { isolation: session.isolation } : {}),
    ...(session.managedWorktreePath ? { managedWorktreePath: session.managedWorktreePath } : {}),
    ...(session.worktreeBaseCommit ? { worktreeBaseCommit: session.worktreeBaseCommit } : {}),
    ...(session.keepWorktreeOnStop !== undefined ? { keepWorktreeOnStop: session.keepWorktreeOnStop } : {}),
    ...(session.roomId ? { roomId: session.roomId } : {}),
    ...(session.roomAlias ? { roomAlias: session.roomAlias } : {}),
    ...(session.roomRole ? { roomRole: session.roomRole } : {}),
    ...(session.peerTransport ? { peerTransport: session.peerTransport } : {}),
    turns: cloneTurnsDeep(session.turns),
    turnsColdOnDisk: session.turns.length === 0 && coldHistory.coldPages.length > 0,
    coldHistory
  };
}

// ============================================================================
// Atomic Multi-Key Checkpoints Persistence + Lossless Cold Paging (OPT-04)
// ============================================================================

type ColdBlockPagePayload = {
  version: 1;
  cliSessionId: string;
  blockId: string;
  turnIndex: number;
  text: string;
};

type SessionCommitPlan = {
  persistedRecord: CliPersistedSessionRecord;
  newPages: Map<string, PluginJsonValue>;
  obsoletePageKeys: string[];
  nextHotTurns: CliTranscriptTurn[];
  nextColdHistory: CliSessionColdHistoryMeta;
  newColdTurnPageKeys: string[];
};

function isControlStateConflictError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "CONTROL_STATE_CONFLICT") return true;
  const msg = error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? "");
  return /CONTROL_STATE_CONFLICT|revision conflict|concurrently modified/i.test(msg);
}

function makeConflictError(message: string): Error & { code: "CONTROL_STATE_CONFLICT" } {
  return Object.assign(new Error(`CONTROL_STATE_CONFLICT: ${message}`), {
    code: "CONTROL_STATE_CONFLICT" as const
  });
}

function makeCorruptManifestError(cliSessionId: string, reason: string): Error & { code: "EXTERNAL_CLI_MANIFEST_CORRUPT" } {
  return Object.assign(
    new Error(
      `EXTERNAL_CLI_MANIFEST_CORRUPT: Persisted manifest for session '${cliSessionId}' failed strict validation (${reason}). Quarantined to protect cold history pages.`
    ),
    { code: "EXTERNAL_CLI_MANIFEST_CORRUPT" as const }
  );
}

async function executeCheckpointBatch(
  ctx: PluginServiceContext,
  ops: readonly PluginCheckpointBatchOp[],
  guards?: readonly PluginCheckpointGuard[]
): Promise<{ revisions: Record<string, number>; deleted: Record<string, boolean> }> {
  const cp = ctx.checkpoints;
  if (!cp || ops.length === 0) {
    return { revisions: {}, deleted: {} };
  }

  if (typeof cp.batch === "function") {
    const revisions: Record<string, number> = {};
    const deleted: Record<string, boolean> = {};
    if (ops.length <= 64) {
      const res = await cp.batch(ops, guards && guards.length > 0 ? { guards } : undefined);
      for (const [k, rev] of Object.entries(res.revisions)) {
        revisions[k] = rev;
        checkpointRevisions.set(k, rev);
      }
      for (const [k, del] of Object.entries(res.deleted)) {
        deleted[k] = del;
        if (del) checkpointRevisions.delete(k);
      }
      return { revisions, deleted };
    }

    // Large batch (> 64 ops): stage cold-page writes first in <=48-op atomic chunks, commit manifest +
    // index + primary deletes atomically, then finish any overflow obsolete/evicted deletes.
    const pageSets: PluginCheckpointBatchOp[] = [];
    const primaryOps: PluginCheckpointBatchOp[] = [];
    const deleteOps: PluginCheckpointBatchOp[] = [];
    for (const op of ops) {
      if (
        op.op === "set" &&
        (op.key.startsWith(CHECKPOINT_TURN_PAGE_PREFIX) || op.key.startsWith(CHECKPOINT_BLOCK_PAGE_PREFIX))
      ) {
        pageSets.push(op);
      } else if (op.op === "delete") {
        deleteOps.push(op);
      } else {
        primaryOps.push(op);
      }
    }

    for (let i = 0; i < pageSets.length; i += 48) {
      const chunk = pageSets.slice(i, i + 48);
      const res = await cp.batch(chunk);
      for (const [k, rev] of Object.entries(res.revisions)) {
        revisions[k] = rev;
        checkpointRevisions.set(k, rev);
      }
    }

    const inlineDeleteBudget = Math.max(0, 64 - primaryOps.length);
    const commitChunk = [...deleteOps.slice(0, inlineDeleteBudget), ...primaryOps];
    if (commitChunk.length > 0) {
      const res = await cp.batch(commitChunk, guards && guards.length > 0 ? { guards } : undefined);
      for (const [k, rev] of Object.entries(res.revisions)) {
        revisions[k] = rev;
        checkpointRevisions.set(k, rev);
      }
      for (const [k, del] of Object.entries(res.deleted)) {
        deleted[k] = del;
        if (del) checkpointRevisions.delete(k);
      }
    }

    const overflowDeletes = deleteOps.slice(inlineDeleteBudget);
    for (let i = 0; i < overflowDeletes.length; i += 64) {
      const chunk = overflowDeletes.slice(i, i + 64);
      const res = await cp.batch(chunk);
      for (const [k, del] of Object.entries(res.deleted)) {
        deleted[k] = del;
        if (del) checkpointRevisions.delete(k);
      }
    }
    return { revisions, deleted };
  }

  // Fallback for lightweight test mocks that omit `.batch()`: write cold pages before manifests/index,
  // and only delete obsolete keys after manifests/index succeed.
  const revisions: Record<string, number> = {};
  const deleted: Record<string, boolean> = {};
  const orderedSets = [
    ...ops.filter(
      (op): op is Extract<PluginCheckpointBatchOp, { op: "set" }> =>
        op.op === "set" &&
        (op.key.startsWith(CHECKPOINT_TURN_PAGE_PREFIX) || op.key.startsWith(CHECKPOINT_BLOCK_PAGE_PREFIX))
    ),
    ...ops.filter(
      (op): op is Extract<PluginCheckpointBatchOp, { op: "set" }> =>
        op.op === "set" &&
        !op.key.startsWith(CHECKPOINT_TURN_PAGE_PREFIX) &&
        !op.key.startsWith(CHECKPOINT_BLOCK_PAGE_PREFIX) &&
        op.key !== CHECKPOINT_INDEX_KEY
    ),
    ...ops.filter(
      (op): op is Extract<PluginCheckpointBatchOp, { op: "set" }> =>
        op.op === "set" && op.key === CHECKPOINT_INDEX_KEY
    )
  ];
  const deleteOps = ops.filter((op): op is Extract<PluginCheckpointBatchOp, { op: "delete" }> => op.op === "delete");

  for (const op of orderedSets) {
    const rev = await cp.set(
      op.value,
      op.expectedRevision ?? 0,
      op.key,
      guards && guards.length > 0 ? { guards } : undefined
    );
    revisions[op.key] = rev;
    checkpointRevisions.set(op.key, rev);
  }
  for (const op of deleteOps) {
    const del =
      typeof cp.delete === "function"
        ? await cp.delete(op.key, op.expectedRevision, guards && guards.length > 0 ? { guards } : undefined)
        : false;
    deleted[op.key] = del;
    if (del) checkpointRevisions.delete(op.key);
  }
  return { revisions, deleted };
}

async function readColdTurnPageStrict(
  ctx: PluginServiceContext | undefined,
  pageKey: string,
  turnRange?: { firstTurnIndex: number; lastTurnIndex: number }
): Promise<{ turns: CliTranscriptTurn[]; fullBlockTexts: Record<string, string> }> {
  const cp = ctx?.checkpoints ?? lifecycleContext?.checkpoints;
  if (!cp) {
    throw new ColdHistoryPageMissingError(pageKey, turnRange, "checkpoint storage unavailable");
  }
  let entry: { revision: number; value: PluginJsonValue } | null;
  try {
    entry = await cp.get(pageKey);
  } catch (err) {
    throw new ColdHistoryPageMissingError(
      pageKey,
      turnRange,
      err instanceof Error ? err.message : String(err)
    );
  }
  if (!entry || !entry.value || typeof entry.value !== "object" || Array.isArray(entry.value)) {
    throw new ColdHistoryPageMissingError(pageKey, turnRange, "missing or malformed page payload");
  }
  const obj = entry.value as Record<string, unknown>;
  if (!Array.isArray(obj.turns)) {
    throw new ColdHistoryPageMissingError(pageKey, turnRange, "page payload missing turns array");
  }
  const turns = sanitizePersistedTurns(obj.turns as CliTranscriptTurn[]);
  const fullBlockTexts: Record<string, string> = {};
  if (obj.fullBlockTexts && typeof obj.fullBlockTexts === "object" && !Array.isArray(obj.fullBlockTexts)) {
    for (const [blockId, val] of Object.entries(obj.fullBlockTexts as Record<string, unknown>)) {
      if (typeof val === "string") {
        fullBlockTexts[blockId] = val;
      }
    }
  }
  return { turns, fullBlockTexts };
}

async function readColdBlockPageStrict(
  ctx: PluginServiceContext | undefined,
  pageKey: string
): Promise<string> {
  const cp = ctx?.checkpoints ?? lifecycleContext?.checkpoints;
  if (!cp) {
    throw new ColdHistoryPageMissingError(pageKey, undefined, "checkpoint storage unavailable");
  }
  let entry: { revision: number; value: PluginJsonValue } | null;
  try {
    entry = await cp.get(pageKey);
  } catch (err) {
    throw new ColdHistoryPageMissingError(
      pageKey,
      undefined,
      err instanceof Error ? err.message : String(err)
    );
  }
  if (!entry || !entry.value || typeof entry.value !== "object" || Array.isArray(entry.value)) {
    throw new ColdHistoryPageMissingError(pageKey, undefined, "missing or malformed block page");
  }
  const obj = entry.value as Record<string, unknown>;
  if (typeof obj.text !== "string") {
    throw new ColdHistoryPageMissingError(pageKey, undefined, "block page missing text");
  }
  return obj.text;
}

async function loadSessionHistoryBundle(
  ctx: PluginServiceContext | undefined,
  cliSessionId: string,
  options: { includeHotBlockPages?: boolean; minTurnIndex?: number; maxTurnIndex?: number } = {}
): Promise<{
  turns: CliTranscriptTurn[];
  fullBlockTexts: Map<string, string>;
  coldHistory: CliSessionColdHistoryMeta;
  live?: SessionRecord;
  historical?: CliPersistedSessionRecord;
}> {
  const live = sessions.get(cliSessionId);
  const historical = historyRecords.get(cliSessionId);
  if (!live && !historical) {
    throw new Error(`Managed CLI session not found: ${cliSessionId}`);
  }
  const hotTurns = live ? live.turns : historical!.turns;
  const coldHistory = cloneColdHistory(live ? live.coldHistory : historical!.coldHistory ?? createEmptyColdHistory(hotTurns));
  const fullBlockTexts = new Map<string, string>();
  const byTurnIndex = new Map<number, CliTranscriptTurn>();

  for (const pageMeta of coldHistory.coldPages) {
    if (options.minTurnIndex !== undefined && pageMeta.lastTurnIndex < options.minTurnIndex) continue;
    if (options.maxTurnIndex !== undefined && pageMeta.firstTurnIndex > options.maxTurnIndex) continue;
    const loaded = await readColdTurnPageStrict(ctx, pageMeta.key, {
      firstTurnIndex: pageMeta.firstTurnIndex,
      lastTurnIndex: pageMeta.lastTurnIndex
    });
    for (const turn of loaded.turns) {
      if (options.minTurnIndex !== undefined && turn.turnIndex < options.minTurnIndex) continue;
      if (options.maxTurnIndex !== undefined && turn.turnIndex > options.maxTurnIndex) continue;
      byTurnIndex.set(turn.turnIndex, turn);
    }
    for (const [blockId, text] of Object.entries(loaded.fullBlockTexts)) {
      fullBlockTexts.set(blockId, text);
    }
  }

  for (const turn of hotTurns) {
    if (options.minTurnIndex !== undefined && turn.turnIndex < options.minTurnIndex) continue;
    if (options.maxTurnIndex !== undefined && turn.turnIndex > options.maxTurnIndex) continue;
    byTurnIndex.set(turn.turnIndex, cloneTurnsDeep([turn])[0]!);
  }

  if (live) {
    for (const [blockId, text] of live.blockFullText.entries()) {
      fullBlockTexts.set(blockId, text);
    }
  }

  if (options.includeHotBlockPages) {
    for (const turn of byTurnIndex.values()) {
      for (const block of turn.blocks) {
        if (fullBlockTexts.has(block.id)) continue;
        const ref = coldHistory.coldBlockIndex[block.id];
        if (ref && ref.pageKey.startsWith(CHECKPOINT_BLOCK_PAGE_PREFIX)) {
          const text = await readColdBlockPageStrict(ctx, ref.pageKey);
          fullBlockTexts.set(block.id, text);
        }
      }
    }
  }

  const turns = [...byTurnIndex.values()].sort((a, b) => a.turnIndex - b.turnIndex);
  return { turns, fullBlockTexts, coldHistory, live, historical };
}

function isTurnSpillable(turn: CliTranscriptTurn): boolean {
  return turn.status !== "running" && turn.status !== "needs_intervention";
}

function chunkTurnsForColdPages(
  turns: readonly CliTranscriptTurn[],
  fullBlockTexts: ReadonlyMap<string, string>
): CliTranscriptTurn[][] {
  const chunks: CliTranscriptTurn[][] = [];
  let current: CliTranscriptTurn[] = [];
  let currentBytes = 128;
  for (const turn of turns) {
    let turnBytes = estimateJsonBytes(turn);
    for (const block of turn.blocks) {
      const full = fullBlockTexts.get(block.id);
      if (full && full.length > block.text.length) {
        turnBytes += Buffer.byteLength(full, "utf8");
      }
    }
    if (
      current.length > 0 &&
      (current.length >= TURNS_PER_COLD_PAGE || currentBytes + turnBytes > MAX_COLD_PAGE_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 128;
    }
    current.push(turn);
    currentBytes += turnBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function hydrateExistingBlockPagesForTurns(
  ctx: PluginServiceContext,
  turns: readonly CliTranscriptTurn[],
  coldHistory: CliSessionColdHistoryMeta,
  fullBlockTexts: Map<string, string>
): Promise<void> {
  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (fullBlockTexts.has(block.id)) continue;
      const ref = coldHistory.coldBlockIndex[block.id];
      if (ref && ref.pageKey.startsWith(CHECKPOINT_BLOCK_PAGE_PREFIX)) {
        const text = await readColdBlockPageStrict(ctx, ref.pageKey);
        fullBlockTexts.set(block.id, text);
      }
    }
  }
}

async function prepareSessionCommitPlan(
  ctx: PluginServiceContext,
  record: CliPersistedSessionRecord,
  fullBlockTexts: ReadonlyMap<string, string>,
  previousDiskRefs: ReadonlySet<string>,
  options: {
    dehydrateAllTurns?: boolean;
    targetMaxHotBytes?: number;
    hotWindowTurns?: number;
  } = {}
): Promise<SessionCommitPlan> {
  const cliSessionId = record.cliSessionId;
  const coldHistory = cloneColdHistory(record.coldHistory ?? createEmptyColdHistory(record.turns));
  const defaultHotWindow = Math.min(
    runtimeSettings.historyLimits.hotWindowTurns,
    runtimeSettings.historyLimits.maxTurnsPerSession
  );
  const hotWindowTurns = Math.max(1, options.hotWindowTurns ?? defaultHotWindow);
  const targetMaxHotBytes = Math.max(
    4_096,
    options.targetMaxHotBytes ?? Math.min(runtimeSettings.historyLimits.maxHotHistoryBytes, MAX_INLINE_MANIFEST_BYTES)
  );

  const effectiveFullTexts = new Map<string, string>(fullBlockTexts);
  const workingHotTurns = cloneTurnsDeep(record.turns);
  const newPages = new Map<string, PluginJsonValue>();
  const newColdTurnPageKeys: string[] = [];

  // 1. Determine which completed hot turns should spill to immutable `tpage:` cold storage.
  const toSpill: CliTranscriptTurn[] = [];
  if (options.dehydrateAllTurns) {
    while (workingHotTurns.length > 0 && isTurnSpillable(workingHotTurns[0]!)) {
      toSpill.push(workingHotTurns.shift()!);
    }
  } else {
    while (workingHotTurns.length > hotWindowTurns && isTurnSpillable(workingHotTurns[0]!)) {
      toSpill.push(workingHotTurns.shift()!);
    }
    while (workingHotTurns.length > 0 && isTurnSpillable(workingHotTurns[0]!)) {
      const approxBytes = estimateJsonBytes(workingHotTurns);
      if (approxBytes <= targetMaxHotBytes) break;
      if (workingHotTurns.length === 1 && approxBytes <= MAX_INLINE_MANIFEST_BYTES && targetMaxHotBytes >= runtimeSettings.historyLimits.maxHotHistoryBytes) {
        break;
      }
      toSpill.push(workingHotTurns.shift()!);
    }
  }

  if (toSpill.length > 0) {
    await hydrateExistingBlockPagesForTurns(ctx, toSpill, coldHistory, effectiveFullTexts);
    const chunks = chunkTurnsForColdPages(toSpill, effectiveFullTexts);
    for (const chunk of chunks) {
      const pageIndex = coldHistory.nextPageIndex++;
      const built = buildColdTurnPagePayload(cliSessionId, pageIndex, chunk, effectiveFullTexts);
      newPages.set(built.meta.key, toStrictJsonValue(built.payload));
      newColdTurnPageKeys.push(built.meta.key);
      coldHistory.coldPages.push(built.meta);
      Object.assign(coldHistory.coldBlockIndex, built.blockRefs);
    }
    coldHistory.coldPages.sort((a, b) => a.firstTurnIndex - b.firstTurnIndex || a.pageIndex - b.pageIndex);
  }

  // 2. For remaining hot turns, preserve >12 KiB or fullBlockText entries losslessly in `bpage:`
  // while keeping bounded previews in the manifest (never slicing >60 blocks, prompts, or titles).
  const nextHotTurns: CliTranscriptTurn[] = workingHotTurns.map((turn) => ({
    ...turn,
    blocks: turn.blocks.map((block) => {
      const explicitFull = effectiveFullTexts.get(block.id);
      const effectiveFull =
        explicitFull !== undefined && explicitFull.length >= block.text.length ? explicitFull : block.text;
      const existingRef = coldHistory.coldBlockIndex[block.id];
      const existingBpageReusable =
        Boolean(existingRef) &&
        existingRef!.pageKey.startsWith(CHECKPOINT_BLOCK_PAGE_PREFIX) &&
        previousDiskRefs.has(existingRef!.pageKey);

      const needsBlockPage =
        effectiveFull.length > MAX_PERSISTED_BLOCK_CHARS ||
        (explicitFull !== undefined && explicitFull.length > block.text.length);

      if (needsBlockPage) {
        const totalBytes = Buffer.byteLength(effectiveFull, "utf8");
        if (
          existingBpageReusable &&
          existingRef!.totalTextChars === effectiveFull.length &&
          existingRef!.bytes === totalBytes
        ) {
          return {
            ...block,
            text:
              block.text.length > MAX_PERSISTED_BLOCK_CHARS
                ? truncateText(block.text, MAX_PERSISTED_BLOCK_CHARS)
                : block.text,
            outputOmitted: true,
            totalTextChars: effectiveFull.length
          };
        }
        const bpageKey = makeColdBlockPageKey(cliSessionId, coldHistory.nextPageIndex++);
        const bpayload: ColdBlockPagePayload = {
          version: 1,
          cliSessionId,
          blockId: block.id,
          turnIndex: turn.turnIndex,
          text: effectiveFull
        };
        newPages.set(bpageKey, toStrictJsonValue(bpayload));
        coldHistory.coldBlockIndex[block.id] = {
          pageKey: bpageKey,
          turnIndex: turn.turnIndex,
          totalTextChars: effectiveFull.length,
          bytes: totalBytes
        };
        return {
          ...block,
          text:
            block.text.length > MAX_PERSISTED_BLOCK_CHARS
              ? truncateText(block.text, MAX_PERSISTED_BLOCK_CHARS)
              : block.text,
          outputOmitted: true,
          totalTextChars: effectiveFull.length
        };
      }

      if (existingBpageReusable && block.outputOmitted) {
        return {
          ...block,
          outputOmitted: true,
          totalTextChars: existingRef!.totalTextChars
        };
      }
      return block;
    })
  }));

  // 3. Recompute active cold references and exact coldHistory counters.
  const activeRefs = new Set<string>();
  const validBlockIds = new Set<string>();
  let coldTurnTotal = 0;
  let maxTurnIndex = 0;
  for (const page of coldHistory.coldPages) {
    activeRefs.add(page.key);
    coldTurnTotal += page.turnCount;
    if (page.lastTurnIndex > maxTurnIndex) maxTurnIndex = page.lastTurnIndex;
    for (const id of page.blockIds) validBlockIds.add(id);
  }
  for (const turn of nextHotTurns) {
    if (turn.turnIndex > maxTurnIndex) maxTurnIndex = turn.turnIndex;
    for (const block of turn.blocks) validBlockIds.add(block.id);
  }
  for (const [blockId, ref] of [...Object.entries(coldHistory.coldBlockIndex)]) {
    if (!validBlockIds.has(blockId)) {
      delete coldHistory.coldBlockIndex[blockId];
      continue;
    }
    activeRefs.add(ref.pageKey);
  }
  coldHistory.totalTurnCount = coldTurnTotal + nextHotTurns.length;
  coldHistory.maxTurnIndex = maxTurnIndex;

  const obsoletePageKeys = [...previousDiskRefs].filter((key) => !activeRefs.has(key));
  const persistedRecord: CliPersistedSessionRecord = {
    ...record,
    turns: nextHotTurns,
    turnsColdOnDisk: nextHotTurns.length === 0 && coldHistory.coldPages.length > 0,
    coldHistory
  };
  return {
    persistedRecord,
    newPages,
    obsoletePageKeys,
    nextHotTurns,
    nextColdHistory: coldHistory,
    newColdTurnPageKeys
  };
}

function isLiveActiveProtectedSession(cliSessionId: string): boolean {
  const live = sessions.get(cliSessionId);
  if (live) {
    return (
      !live.executionSettled ||
      (live.status === "needs_intervention" && live.pendingInterventions.length > 0)
    );
  }
  const hist = historyRecords.get(cliSessionId);
  return Boolean(hist && isUnsettledRecoverablePersistedRecord(hist));
}

function buildMergedIndexPlan(
  diskIndexValue: unknown,
  options: {
    includeSessionId?: string;
    includeRecord?: CliPersistedSessionRecord;
    removeSessionId?: string;
  } = {}
): {
  indexValue: { version: 4; activeSessionIds: string[]; sessionIds: string[] };
  evictedSessionIds: string[];
} {
  const diskObj = asObject(diskIndexValue);
  const diskActiveIds = Array.isArray(diskObj.activeSessionIds)
    ? diskObj.activeSessionIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const diskSessionIds = Array.isArray(diskObj.sessionIds)
    ? diskObj.sessionIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];

  const removed = new Set<string>(deletedSessionIds);
  if (options.removeSessionId) removed.add(options.removeSessionId);

  const activeSet = new Set<string>();
  for (const id of diskActiveIds) {
    if (removed.has(id)) continue;
    if (sessions.has(id) || historyRecords.has(id)) {
      if (isLiveActiveProtectedSession(id)) activeSet.add(id);
    } else {
      // Unknown to this instance (written by another writer): preserve conservatively.
      activeSet.add(id);
    }
  }
  for (const id of [...sessions.keys(), ...historyRecords.keys()]) {
    if (removed.has(id)) continue;
    if (isLiveActiveProtectedSession(id)) activeSet.add(id);
  }
  if (options.includeSessionId && options.includeRecord && !removed.has(options.includeSessionId)) {
    if (isUnsettledRecoverablePersistedRecord(options.includeRecord)) {
      activeSet.add(options.includeSessionId);
    } else {
      activeSet.delete(options.includeSessionId);
    }
  }

  // Build candidate map of sessionId -> updatedAt for bounded history ordering.
  const updatedAtById = new Map<string, string>();
  for (const id of diskSessionIds) {
    if (!removed.has(id)) updatedAtById.set(id, "");
  }
  for (const rec of historyRecords.values()) {
    if (!removed.has(rec.cliSessionId)) updatedAtById.set(rec.cliSessionId, rec.updatedAt);
  }
  for (const live of sessions.values()) {
    if (!removed.has(live.cliSessionId)) updatedAtById.set(live.cliSessionId, live.updatedAt);
  }
  if (options.includeSessionId && options.includeRecord && !removed.has(options.includeSessionId)) {
    updatedAtById.set(options.includeSessionId, options.includeRecord.updatedAt);
  }

  const maxSessions = runtimeSettings.historyLimits.maxSessions;
  const nonActiveSorted = [...updatedAtById.entries()]
    .filter(([id]) => !activeSet.has(id))
    .sort((a, b) => {
      if (a[1] && b[1]) return b[1].localeCompare(a[1]);
      if (a[1]) return -1;
      if (b[1]) return 1;
      return diskSessionIds.indexOf(a[0]) - diskSessionIds.indexOf(b[0]);
    })
    .map(([id]) => id);

  const keptNonActive = nonActiveSorted.slice(0, maxSessions);
  const evictedSessionIds = nonActiveSorted
    .slice(maxSessions)
    .filter((id) => !activeSet.has(id) && !sessions.has(id));

  // Keep activeSessionIds explicitly separate (F29) AND include active + bounded history in sessionIds
  // for backward-compatible index readers, ensuring active sessions are never evicted.
  const activeSessionIds = [...activeSet];
  const sessionIds = [...keptNonActive];
  for (const activeId of activeSessionIds) {
    if (!sessionIds.includes(activeId)) {
      sessionIds.unshift(activeId);
    }
  }

  return {
    indexValue: {
      version: 4,
      activeSessionIds,
      sessionIds
    },
    evictedSessionIds
  };
}

async function reclaimOneColdPageAtomically(
  ctx: PluginServiceContext,
  callerSessionId: string
): Promise<{ reclaimed: boolean; victimSessionId?: string; newVictimRevision?: number; updatedVictimColdHistory?: CliSessionColdHistoryMeta }> {
  const cp = ctx.checkpoints;
  if (!cp) return { reclaimed: false };

  // Prefer reclaiming from other sessions first (oldest updatedAt -> oldest cold page), then caller's own oldest cold page.
  const candidates: Array<{ cliSessionId: string; updatedAt: string; isCaller: boolean }> = [];
  const seen = new Set<string>();
  for (const [id, rec] of historyRecords.entries()) {
    if (quarantinedCorruptSessions.has(id) || deletedSessionIds.has(id)) continue;
    if ((rec.coldHistory?.coldPages.length ?? 0) === 0) continue;
    seen.add(id);
    candidates.push({ cliSessionId: id, updatedAt: rec.updatedAt, isCaller: id === callerSessionId });
  }
  for (const [id, live] of sessions.entries()) {
    if (seen.has(id) || quarantinedCorruptSessions.has(id) || deletedSessionIds.has(id)) continue;
    if (live.coldHistory.coldPages.length === 0) continue;
    seen.add(id);
    candidates.push({ cliSessionId: id, updatedAt: live.updatedAt, isCaller: id === callerSessionId });
  }
  candidates.sort((a, b) => {
    if (a.isCaller !== b.isCaller) return a.isCaller ? 1 : -1;
    return a.updatedAt.localeCompare(b.updatedAt);
  });

  for (const cand of candidates) {
    const victimKey = `${CHECKPOINT_SESSION_PREFIX}${cand.cliSessionId}`;
    let diskEntry: { revision: number; value: PluginJsonValue } | null;
    try {
      diskEntry = await cp.get(victimKey);
    } catch {
      // Fail-closed: an unreadable victim manifest preserves its cold pages untouched.
      continue;
    }
    if (!diskEntry) continue;
    const strict = extractStrictColdPageRefsFromRawManifest(diskEntry.value, victimKey);
    if (!strict.ok) {
      quarantinedCorruptSessions.add(cand.cliSessionId);
      continue;
    }
    const normalized = normalizeLoadedSessionRecord(asObject(diskEntry.value), ctx.workspace);
    if (!normalized) continue;
    const cold = cloneColdHistory(normalized.coldHistory ?? createEmptyColdHistory(normalized.turns));
    if (cold.coldPages.length === 0) continue;

    const oldestPage = cold.coldPages.shift()!;
    for (const blockId of oldestPage.blockIds) {
      if (cold.coldBlockIndex[blockId]?.pageKey === oldestPage.key) {
        delete cold.coldBlockIndex[blockId];
      }
    }
    recordColdTruncation(cold, {
      fromTurnIndex: oldestPage.firstTurnIndex,
      toTurnIndex: oldestPage.lastTurnIndex,
      droppedBlockCount: oldestPage.blockIds.length,
      reason: "storage_quota_exceeded"
    });
    cold.totalTurnCount = cold.coldPages.reduce((sum, p) => sum + p.turnCount, 0) + normalized.turns.length;

    const updatedVictim: CliPersistedSessionRecord = {
      ...normalized,
      coldHistory: cold
    };

    try {
      const res = await executeCheckpointBatch(ctx, [
        { op: "delete", key: oldestPage.key },
        {
          op: "set",
          key: victimKey,
          value: toStrictJsonValue(updatedVictim),
          expectedRevision: diskEntry.revision
        }
      ]);
      const nextRev = res.revisions[victimKey] ?? diskEntry.revision + 1;
      const liveVictim = sessions.get(cand.cliSessionId);
      if (liveVictim) {
        liveVictim.coldHistory = cloneColdHistory(cold);
      }
      if (historyRecords.has(cand.cliSessionId)) {
        historyRecords.set(cand.cliSessionId, updatedVictim);
      }
      return {
        reclaimed: true,
        victimSessionId: cand.cliSessionId,
        newVictimRevision: nextRev,
        updatedVictimColdHistory: cold
      };
    } catch (err) {
      if (isControlStateConflictError(err)) continue;
      throw err;
    }
  }
  return { reclaimed: false };
}

async function commitSessionAtomically(
  ctx: PluginServiceContext,
  cliSessionId: string,
  candidateRecord: CliPersistedSessionRecord,
  fullBlockTexts: ReadonlyMap<string, string>,
  options: {
    dehydrateAllTurns?: boolean;
    targetMaxHotBytes?: number;
    hotWindowTurns?: number;
    expectedRevision?: number;
  } = {}
): Promise<{
  persistedRecord: CliPersistedSessionRecord;
  nextHotTurns: CliTranscriptTurn[];
  nextColdHistory: CliSessionColdHistoryMeta;
  evictedSessionIds: string[];
}> {
  if (quarantinedCorruptSessions.has(cliSessionId)) {
    throw makeCorruptManifestError(cliSessionId, "session is quarantined due to corrupt persisted manifest");
  }
  const cp = ctx.checkpoints;
  if (!cp) {
    const cold = cloneColdHistory(candidateRecord.coldHistory ?? createEmptyColdHistory(candidateRecord.turns));
    const rec: CliPersistedSessionRecord = {
      ...candidateRecord,
      turns: cloneTurnsDeep(candidateRecord.turns),
      turnsColdOnDisk: false,
      coldHistory: cold
    };
    historyRecords.set(cliSessionId, rec);
    return {
      persistedRecord: rec,
      nextHotTurns: rec.turns,
      nextColdHistory: cold,
      evictedSessionIds: []
    };
  }

  const sessionKey = `${CHECKPOINT_SESSION_PREFIX}${cliSessionId}`;
  let workingRecord: CliPersistedSessionRecord = {
    ...candidateRecord,
    turns: cloneTurnsDeep(candidateRecord.turns),
    coldHistory: cloneColdHistory(candidateRecord.coldHistory ?? createEmptyColdHistory(candidateRecord.turns))
  };
  let expectedSessionRev = options.expectedRevision ?? checkpointRevisions.get(sessionKey) ?? 0;

  let indexRetryCount = 0;
  for (let quotaRound = 0; quotaRound <= MAX_QUOTA_RECLAIM_ROUNDS; quotaRound += 1) {
    const diskSession = await cp.get(sessionKey);
    let previousDiskRefs = new Set<string>();
    let diskSessionRev = 0;
    if (diskSession) {
      const strict = extractStrictColdPageRefsFromRawManifest(diskSession.value, sessionKey);
      if (!strict.ok) {
        quarantinedCorruptSessions.add(cliSessionId);
        throw makeCorruptManifestError(cliSessionId, strict.reason);
      }
      previousDiskRefs = strict.refs;
      diskSessionRev = diskSession.revision;
    }
    if (diskSessionRev !== expectedSessionRev) {
      throw makeConflictError(
        `Session '${cliSessionId}' was concurrently modified on disk (expected revision ${expectedSessionRev}, found ${diskSessionRev}).`
      );
    }

    const plan = await prepareSessionCommitPlan(ctx, workingRecord, fullBlockTexts, previousDiskRefs, {
      dehydrateAllTurns: options.dehydrateAllTurns,
      targetMaxHotBytes: options.targetMaxHotBytes,
      hotWindowTurns: options.hotWindowTurns
    });

    const diskIndex = await cp.get(CHECKPOINT_INDEX_KEY);
    const diskIndexRev = diskIndex?.revision ?? 0;
    const { indexValue, evictedSessionIds } = buildMergedIndexPlan(diskIndex?.value, {
      includeSessionId: cliSessionId,
      includeRecord: plan.persistedRecord
    });

    // Collect evicted session manifests and strictly parsed cold pages for atomic deletion.
    const ops: PluginCheckpointBatchOp[] = [];
    for (const delKey of plan.obsoletePageKeys) {
      ops.push({ op: "delete", key: delKey });
    }
    for (const evictedId of evictedSessionIds) {
      if (quarantinedCorruptSessions.has(evictedId)) continue;
      const evKey = `${CHECKPOINT_SESSION_PREFIX}${evictedId}`;
      const evDisk = await cp.get(evKey);
      if (evDisk) {
        const strictEv = extractStrictColdPageRefsFromRawManifest(evDisk.value, evKey);
        if (!strictEv.ok) {
          quarantinedCorruptSessions.add(evictedId);
          continue;
        }
        for (const evPageKey of strictEv.refs) {
          ops.push({ op: "delete", key: evPageKey });
        }
        ops.push({ op: "delete", key: evKey, expectedRevision: evDisk.revision });
      }
    }
    for (const [pageKey, payload] of plan.newPages.entries()) {
      ops.push({ op: "set", key: pageKey, value: payload, expectedRevision: 0 });
    }
    ops.push({
      op: "set",
      key: sessionKey,
      value: toStrictJsonValue(plan.persistedRecord),
      expectedRevision: expectedSessionRev
    });
    ops.push({
      op: "set",
      key: CHECKPOINT_INDEX_KEY,
      value: toStrictJsonValue(indexValue),
      expectedRevision: diskIndexRev
    });

    try {
      await executeCheckpointBatch(ctx, ops);
      for (const evictedId of evictedSessionIds) {
        if (!quarantinedCorruptSessions.has(evictedId)) {
          historyRecords.delete(evictedId);
          checkpointRevisions.delete(`${CHECKPOINT_SESSION_PREFIX}${evictedId}`);
        }
      }
      return {
        persistedRecord: plan.persistedRecord,
        nextHotTurns: plan.nextHotTurns,
        nextColdHistory: plan.nextColdHistory,
        evictedSessionIds
      };
    } catch (err) {
      if (isControlStateConflictError(err)) {
        const latestSession = await cp.get(sessionKey);
        const latestRev = latestSession?.revision ?? 0;
        if (latestRev !== expectedSessionRev) {
          throw makeConflictError(
            `Session '${cliSessionId}' conflicted during atomic commit (expected revision ${expectedSessionRev}, found ${latestRev}).`
          );
        }
        if (indexRetryCount < 2) {
          indexRetryCount += 1;
          quotaRound -= 1;
          continue;
        }
        throw err;
      }

      if (isStorageQuotaError(err) && quotaRound < MAX_QUOTA_RECLAIM_ROUNDS) {
        const reclaimed = await reclaimOneColdPageAtomically(ctx, cliSessionId);
        if (reclaimed.reclaimed) {
          if (reclaimed.victimSessionId === cliSessionId && reclaimed.updatedVictimColdHistory) {
            expectedSessionRev = reclaimed.newVictimRevision ?? expectedSessionRev;
            workingRecord = {
              ...workingRecord,
              coldHistory: cloneColdHistory(reclaimed.updatedVictimColdHistory)
            };
          }
          continue;
        }
        // If no committed cold pages remain on disk to reclaim, but this uncommitted batch itself
        // exceeds quota due to pending cold turn/block pages, drop the oldest spillable turn with
        // honest truncation metadata and retry.
        const hasPendingPages = plan.newPages.size > 0;
        const canDropOldestTurn =
          workingRecord.turns.length > 1
            ? isTurnSpillable(workingRecord.turns[0]!)
            : plan.newColdTurnPageKeys.length > 0 && workingRecord.turns.length > 0 && isTurnSpillable(workingRecord.turns[0]!);
        if (hasPendingPages && canDropOldestTurn) {
          const droppedTurn = workingRecord.turns.shift()!;
          const nextCold = cloneColdHistory(workingRecord.coldHistory);
          for (const block of droppedTurn.blocks) {
            delete nextCold.coldBlockIndex[block.id];
          }
          recordColdTruncation(nextCold, {
            fromTurnIndex: droppedTurn.turnIndex,
            toTurnIndex: droppedTurn.turnIndex,
            droppedBlockCount: droppedTurn.blocks.length,
            reason: "storage_quota_exceeded"
          });
          nextCold.totalTurnCount =
            nextCold.coldPages.reduce((sum, p) => sum + p.turnCount, 0) + workingRecord.turns.length;
          workingRecord = {
            ...workingRecord,
            coldHistory: nextCold
          };
          continue;
        }
      }
      throw err;
    }
  }
  throw Object.assign(new Error("CONTROL_STATE_QUOTA: Checkpoint storage quota exhausted after cold page reclamation."), {
    code: "CONTROL_STATE_QUOTA" as const
  });
}

async function deleteSessionAtomically(
  ctx: PluginServiceContext,
  cliSessionId: string
): Promise<void> {
  const cp = ctx.checkpoints;
  if (!cp) return;
  const sessionKey = `${CHECKPOINT_SESSION_PREFIX}${cliSessionId}`;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const diskSession = await cp.get(sessionKey);
    const diskIndex = await cp.get(CHECKPOINT_INDEX_KEY);
    const ops: PluginCheckpointBatchOp[] = [];

    if (diskSession) {
      const strict = extractStrictColdPageRefsFromRawManifest(diskSession.value, sessionKey);
      if (strict.ok) {
        for (const pageKey of strict.refs) {
          ops.push({ op: "delete", key: pageKey });
        }
      }
      ops.push({ op: "delete", key: sessionKey, expectedRevision: diskSession.revision });
    }

    if (diskIndex) {
      const { indexValue } = buildMergedIndexPlan(diskIndex.value, { removeSessionId: cliSessionId });
      ops.push({
        op: "set",
        key: CHECKPOINT_INDEX_KEY,
        value: toStrictJsonValue(indexValue),
        expectedRevision: diskIndex.revision
      });
    }

    if (ops.length === 0) return;

    try {
      await executeCheckpointBatch(ctx, ops);
      checkpointRevisions.delete(sessionKey);
      return;
    } catch (err) {
      if (isControlStateConflictError(err) && attempt < 2) {
        continue;
      }
      throw err;
    }
  }
}

function isTurnIndexInRanges(
  turnIndex: number,
  ranges?: ReadonlyArray<{ fromTurnIndex: number; toTurnIndex: number }>
): boolean {
  if (!ranges || ranges.length === 0) return false;
  return ranges.some((r) => turnIndex >= r.fromTurnIndex && turnIndex <= r.toTurnIndex);
}

function syncLiveSessionAfterCommit(
  live: SessionRecord,
  committed: {
    persistedRecord: CliPersistedSessionRecord;
    nextHotTurns: CliTranscriptTurn[];
    nextColdHistory: CliSessionColdHistoryMeta;
  },
  mode: "spill_only" | "replace" = "spill_only"
): void {
  if (mode === "replace") {
    live.turns = committed.nextHotTurns;
    live.coldHistory = cloneColdHistory(committed.nextColdHistory);
    live.blockIndex.clear();
  } else {
    // Never replace hot turns in-place during background flush: streaming deltas or async git
    // checkpoint finalizers may have mutated live turn/block objects while disk I/O was in flight.
    // Only remove turns that were spilled to cold pages or dropped by quota truncation, and merge
    // the committed cold metadata cleanly.
    const spilledBlockIds = new Set<string>();
    const coldPages = committed.nextColdHistory.coldPages;
    for (const page of coldPages) {
      for (const id of page.blockIds) spilledBlockIds.add(id);
    }
    const droppedRanges = committed.nextColdHistory.truncation?.droppedTurnRanges;
    const isOffloaded = (turn: CliTranscriptTurn): boolean =>
      coldPages.some((p) => turn.turnIndex >= p.firstTurnIndex && turn.turnIndex <= p.lastTurnIndex) ||
      isTurnIndexInRanges(turn.turnIndex, droppedRanges);

    const beforeLen = live.turns.length;
    live.turns = live.turns.filter((turn) => !isOffloaded(turn));
    if (live.turns.length !== beforeLen) {
      const remainingTurnIndices = new Set(live.turns.map((t) => t.turnIndex));
      for (const [k, blk] of [...live.blockIndex.entries()]) {
        if (!remainingTurnIndices.has(blk.turnIndex)) {
          live.blockIndex.delete(k);
        }
      }
    }

    const nextCold = cloneColdHistory(committed.nextColdHistory);
    const coldTurnTotal = nextCold.coldPages.reduce((sum, p) => sum + p.turnCount, 0);
    nextCold.totalTurnCount = coldTurnTotal + live.turns.length;
    for (const turn of live.turns) {
      if (turn.turnIndex > nextCold.maxTurnIndex) nextCold.maxTurnIndex = turn.turnIndex;
    }
    live.coldHistory = nextCold;
  }

  const hotBlockIds = new Set<string>();
  for (const turn of live.turns) {
    for (const block of turn.blocks) {
      hotBlockIds.add(block.id);
    }
  }
  for (const [blockId, fullText] of [...live.blockFullText.entries()]) {
    const coldRef = live.coldHistory.coldBlockIndex[blockId];
    // Free in-memory full text only if the block left hot turns OR its exact current length is durably stored in cold storage.
    if (!hotBlockIds.has(blockId) || (coldRef && coldRef.totalTextChars === fullText.length)) {
      deleteBlockFullTextEntry(live, blockId);
    }
  }
  historyRecords.set(live.cliSessionId, committed.persistedRecord);
}

function clearInteractiveIdleTimer(session: SessionRecord): void {
  session.interactiveIdleGeneration += 1;
  if (session.interactiveIdleTimer) {
    clearTimeout(session.interactiveIdleTimer);
    session.interactiveIdleTimer = undefined;
  }
}

function evictLiveSessionToHistory(session: SessionRecord, persistedRecord: CliPersistedSessionRecord): void {
  clearInteractiveIdleTimer(session);
  if (session.emitTimer) {
    clearTimeout(session.emitTimer);
    session.emitTimer = undefined;
  }
  session.waiters.clear();
  clearSessionFullText(session);
  session.turns = [];
  session.blockIndex.clear();
  session.events = [];
  session.pendingDeltas = [];
  session.recentDeltas = [];
  session.recentDeltasBytes = 0;
  session.rawStdoutTail = "";
  session.rawStderrTail = "";
  session.stdoutLineBuffer = "";
  session.stderrLineBuffer = "";
  sessions.delete(session.cliSessionId);
  historyRecords.set(session.cliSessionId, persistedRecord);
}

function estimateHotSessionBytes(turns: readonly CliTranscriptTurn[], fullTextBytes = 0): number {
  return (turns.length > 0 ? estimateJsonBytes(turns) : 0) + fullTextBytes;
}

async function enforceGlobalHotHistoryBudget(ctx: PluginServiceContext): Promise<void> {
  if (!ctx.checkpoints) return;
  const budget = runtimeSettings.historyLimits.maxHotHistoryBytes;

  const computeTotalHotBytes = (): number => {
    let total = 0;
    for (const [id, rec] of historyRecords.entries()) {
      if (sessions.has(id)) continue;
      if (rec.turns.length > 0) total += estimateHotSessionBytes(rec.turns, 0);
    }
    for (const live of sessions.values()) {
      total += estimateHotSessionBytes(live.turns, live.blockFullTextBytes);
    }
    return total;
  };

  if (computeTotalHotBytes() <= budget) return;

  // Phase 1: Dehydrate archived historyRecords oldest-first to cold pages.
  const archivedCandidates = [...historyRecords.values()]
    .filter((rec) => !sessions.has(rec.cliSessionId) && rec.turns.length > 0 && !quarantinedCorruptSessions.has(rec.cliSessionId))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));

  for (const rec of archivedCandidates) {
    if (computeTotalHotBytes() <= budget) return;
    await withSessionMutationGate(rec.cliSessionId, async () => {
      const current = historyRecords.get(rec.cliSessionId);
      if (!current || sessions.has(rec.cliSessionId) || current.turns.length === 0) return;
      try {
        const committed = await commitSessionAtomically(ctx, rec.cliSessionId, current, new Map(), {
          dehydrateAllTurns: true
        });
        historyRecords.set(rec.cliSessionId, committed.persistedRecord);
      } catch {
        // Leave in memory if storage fails; never drop turns silently.
      }
    });
  }

  if (computeTotalHotBytes() <= budget) return;

  // Phase 2 & 3: Spill completed turns from live sessions (non-focused first, then focused — F08).
  const liveCandidates = [...sessions.values()]
    .filter((s) => !quarantinedCorruptSessions.has(s.cliSessionId) && s.turns.some(isTurnSpillable))
    .sort((a, b) => {
      const aFocused = a.cliSessionId === focusedCliSessionId ? 1 : 0;
      const bFocused = b.cliSessionId === focusedCliSessionId ? 1 : 0;
      if (aFocused !== bFocused) return aFocused - bFocused;
      return a.updatedAt.localeCompare(b.updatedAt);
    });

  for (const live of liveCandidates) {
    if (computeTotalHotBytes() <= budget) return;
    await withSessionMutationGate(live.cliSessionId, async () => {
      const current = sessions.get(live.cliSessionId);
      if (!current || !current.turns.some(isTurnSpillable)) return;
      try {
        const committed = await commitSessionAtomically(ctx, current.cliSessionId, toPersisted(current), current.blockFullText, {
          dehydrateAllTurns: true
        });
        syncLiveSessionAfterCommit(current, committed);
      } catch {
        // Preserve in memory if disk persistence fails.
      }
    });
  }
}

async function writeSingleCheckpointKeyBestEffort(ctx: PluginServiceContext, key: string, value: unknown): Promise<void> {
  const cp = ctx.checkpoints;
  if (!cp) return;
  const strict = toStrictJsonValue(value);
  const currentRev = checkpointRevisions.get(key) ?? 0;
  try {
    const nextRev = await cp.set(strict, currentRev, key);
    checkpointRevisions.set(key, nextRev);
  } catch (err) {
    if (!isControlStateConflictError(err)) return;
    try {
      const latest = await cp.get(key);
      const rev = latest ? latest.revision : 0;
      const nextRev = await cp.set(strict, rev, key);
      checkpointRevisions.set(key, nextRev);
    } catch {
      // Best-effort cache write.
    }
  }
}

function flushDirtyPersistence(ctx: PluginServiceContext, forceAllLive = false): Promise<void> {
  if (!ctx.checkpoints) return Promise.resolve();
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = undefined;
  }
  if (forceAllLive) {
    for (const session of sessions.values()) {
      if (!deletedSessionIds.has(session.cliSessionId)) {
        dirtySessionIds.add(session.cliSessionId);
        dirtyIndex = true;
      }
    }
  }
  const toSaveSessions = [...dirtySessionIds].filter((id) => !deletedSessionIds.has(id));
  dirtySessionIds.clear();
  const saveIndexOnly = dirtyIndex && toSaveSessions.length === 0;
  const savePrefs = dirtyPrefs;
  const saveRooms = dirtyRooms;
  const saveProviderCache = dirtyProviderCache;
  dirtyIndex = false;
  dirtyPrefs = false;
  dirtyRooms = false;
  dirtyProviderCache = false;

  persistChain = persistChain
    .catch(() => undefined)
    .then(async () => {
      for (const id of toSaveSessions) {
        await withSessionMutationGate(id, async () => {
          if (deletedSessionIds.has(id) || quarantinedCorruptSessions.has(id)) return;
          const live = sessions.get(id);
          const hist = historyRecords.get(id);
          const candidate = live ? toPersisted(live) : hist;
          if (!candidate) return;

          const shouldArchive = Boolean(
            live &&
              live.executionSettled &&
              isTerminalCliStatus(live.status) &&
              live.pendingInterventions.length === 0 &&
              !live.codexHost &&
              !live.claudeSession &&
              !live.acpSession
          );

          try {
            const committed = await commitSessionAtomically(
              ctx,
              id,
              candidate,
              live ? live.blockFullText : new Map(),
              { dehydrateAllTurns: shouldArchive }
            );
            if (live) {
              if (shouldArchive) {
                evictLiveSessionToHistory(live, committed.persistedRecord);
              } else {
                syncLiveSessionAfterCommit(live, committed);
              }
            } else {
              historyRecords.set(id, committed.persistedRecord);
            }
          } catch {
            // Preserve live/history state truthfully; do not swallow into false mutation acks.
          }
        });
      }

      if (saveIndexOnly) {
        const diskIndex = await ctx.checkpoints?.get(CHECKPOINT_INDEX_KEY).catch(() => null);
        const { indexValue } = buildMergedIndexPlan(diskIndex?.value);
        await writeSingleCheckpointKeyBestEffort(ctx, CHECKPOINT_INDEX_KEY, indexValue);
      }

      if (savePrefs) {
        await writeSingleCheckpointKeyBestEffort(ctx, CHECKPOINT_PREFS_KEY, { enginePreferences });
      }

      if (saveRooms) {
        await writeSingleCheckpointKeyBestEffort(ctx, CHECKPOINT_ROOMS_KEY, {
          updatedAt: new Date().toISOString(),
          rooms: serializePeerRoomsForCheckpoint()
        });
      }

      if (saveProviderCache && Object.keys(cachedEngineSnapshot).length > 0) {
        await writeSingleCheckpointKeyBestEffort(ctx, CHECKPOINT_PROVIDER_CACHE_KEY, {
          updatedAt: new Date().toISOString(),
          engines: cachedEngineSnapshot
        });
      }

      await enforceGlobalHotHistoryBudget(ctx).catch(() => undefined);
    });
  return persistChain;
}

function schedulePersist(options: { sessionId?: string; prefs?: boolean; rooms?: boolean; providerCache?: boolean; index?: boolean } = {}): void {
  if (options.sessionId && !deletedSessionIds.has(options.sessionId)) {
    dirtySessionIds.add(options.sessionId);
    dirtyIndex = true;
  }
  if (options.index) dirtyIndex = true;
  if (options.prefs) dirtyPrefs = true;
  if (options.rooms) dirtyRooms = true;
  if (options.providerCache) dirtyProviderCache = true;

  if (!lifecycleContext?.checkpoints || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = undefined;
    const ctx = lifecycleContext;
    if (!ctx?.checkpoints || ctx.signal.aborted) return;
    void flushDirtyPersistence(ctx, false);
  }, effectivePersistDebounceMs());
  persistTimer.unref?.();
}

function extractOwnerSessionIdFromColdPageKey(pageKey: string): string | undefined {
  let body: string | undefined;
  if (pageKey.startsWith(CHECKPOINT_TURN_PAGE_PREFIX)) {
    body = pageKey.slice(CHECKPOINT_TURN_PAGE_PREFIX.length);
  } else if (pageKey.startsWith(CHECKPOINT_BLOCK_PAGE_PREFIX)) {
    body = pageKey.slice(CHECKPOINT_BLOCK_PAGE_PREFIX.length);
  }
  if (!body) return undefined;
  const sep = body.lastIndexOf(":");
  if (sep <= 0) return undefined;
  return body.slice(0, sep);
}

/**
 * Fail-closed startup sweep for legacy orphan `tpage:`/`bpage:` keys left behind before atomic
 * `checkpoints.batch()`. Deletes an unreferenced page ONLY if `index` and ALL `session:*` manifests
 * parse strictly without error, and guards every delete against both `index` and owner session
 * revisions (protected against ABA by ControlStore's O(1) monotonic epoch).
 */
async function reconcileLegacyOrphanPagesOnStartup(
  ctx: PluginServiceContext,
  preloaded?: {
    indexEntry?: { value: unknown; revision: number } | null;
    sessionEntries?: Map<string, { value: unknown; revision: number } | null>;
  }
): Promise<void> {
  const cp = ctx.checkpoints;
  if (!cp || typeof cp.list !== "function") return;
  try {
    const allKeys = await cp.list();
    const coldKeys = allKeys.filter(
      (k) => k.startsWith(CHECKPOINT_TURN_PAGE_PREFIX) || k.startsWith(CHECKPOINT_BLOCK_PAGE_PREFIX)
    );
    if (coldKeys.length === 0) return;

    const indexEntry =
      preloaded && preloaded.indexEntry !== undefined ? preloaded.indexEntry : await cp.get(CHECKPOINT_INDEX_KEY);
    if (!indexEntry || !indexEntry.value || typeof indexEntry.value !== "object" || Array.isArray(indexEntry.value)) {
      return;
    }
    const idxObj = indexEntry.value as Record<string, unknown>;
    const indexedIds = new Set<string>();
    for (const field of ["activeSessionIds", "sessionIds"] as const) {
      if (idxObj[field] !== undefined) {
        if (!Array.isArray(idxObj[field])) return;
        for (const item of idxObj[field] as unknown[]) {
          if (typeof item !== "string" || item.length === 0) return;
          indexedIds.add(item);
        }
      }
    }

    const sessionKeys = new Set<string>(allKeys.filter((k) => k.startsWith(CHECKPOINT_SESSION_PREFIX)));
    for (const id of indexedIds) {
      sessionKeys.add(`${CHECKPOINT_SESSION_PREFIX}${id}`);
    }

    const preloadedSessions = preloaded?.sessionEntries;
    const missingKeys = [...sessionKeys].filter((key) => !preloadedSessions?.has(key));
    const fetchedEntries = new Map<string, { value: unknown; revision: number } | null>();
    const FETCH_BATCH = 8;
    for (let i = 0; i < missingKeys.length; i += FETCH_BATCH) {
      const slice = missingKeys.slice(i, i + FETCH_BATCH);
      const batch = await Promise.all(slice.map((key) => cp.get(key)));
      slice.forEach((key, idx) => {
        fetchedEntries.set(key, batch[idx] ?? null);
      });
    }

    const reachableRefs = new Set<string>();
    const sessionRevisions = new Map<string, number>();
    for (const sessionKey of sessionKeys) {
      const entry = preloadedSessions?.has(sessionKey)
        ? preloadedSessions.get(sessionKey)
        : fetchedEntries.get(sessionKey);
      const ownerId = sessionKey.slice(CHECKPOINT_SESSION_PREFIX.length);
      if (!entry) {
        if (indexedIds.has(ownerId)) {
          // Indexed session manifest missing: fail closed and keep all cold pages.
          return;
        }
        continue;
      }
      const strict = extractStrictColdPageRefsFromRawManifest(entry.value, sessionKey);
      if (!strict.ok) {
        quarantinedCorruptSessions.add(ownerId);
        // Any corrupt manifest on disk aborts orphan cleanup completely (N19 fail-closed).
        return;
      }
      sessionRevisions.set(sessionKey, entry.revision);
      for (const ref of strict.refs) {
        reachableRefs.add(ref);
      }
    }

    const orphanKeys = coldKeys.filter((k) => !reachableRefs.has(k));
    if (orphanKeys.length === 0) return;

    for (const orphanKey of orphanKeys) {
      const ownerId = extractOwnerSessionIdFromColdPageKey(orphanKey);
      const guards: PluginCheckpointGuard[] = [{ key: CHECKPOINT_INDEX_KEY, revision: indexEntry.revision }];
      if (ownerId) {
        const ownerKey = `${CHECKPOINT_SESSION_PREFIX}${ownerId}`;
        guards.push({ key: ownerKey, revision: sessionRevisions.get(ownerKey) ?? 0 });
      }
      await executeCheckpointBatch(ctx, [{ op: "delete", key: orphanKey }], guards).catch(() => undefined);
    }
  } catch {
    // Fail closed on any unexpected inspection error.
  }
}

function reconcileInteractiveIdleTimer(session: SessionRecord): void {
  clearInteractiveIdleTimer(session);
  const timeoutMs = runtimeSettings.interactiveIdleTimeoutMs;
  if (timeoutMs <= 0) return;
  if (
    session.mode !== "interactive" ||
    session.status !== "idle" ||
    session.executionSettled ||
    !session.externalSessionId ||
    session.pendingInterventions.length > 0 ||
    session.queue.length > 0 ||
    Boolean(session.activeTurnId) ||
    deletedSessionIds.has(session.cliSessionId) ||
    !sessions.has(session.cliSessionId)
  ) {
    return;
  }
  const expectedGen = session.interactiveIdleGeneration;
  session.interactiveIdleTimer = setTimeout(() => {
    session.interactiveIdleTimer = undefined;
    void hibernateIdleInteractiveSession(session.cliSessionId, expectedGen);
  }, timeoutMs);
  session.interactiveIdleTimer.unref?.();
}

async function hibernateIdleInteractiveSession(cliSessionId: string, expectedGen: number): Promise<void> {
  const ctx = lifecycleContext;
  if (!ctx || ctx.signal.aborted) return;
  await withSessionMutationGate(cliSessionId, async () => {
    const session = sessions.get(cliSessionId);
    if (!session || session.interactiveIdleGeneration !== expectedGen) return;
    if (
      session.mode !== "interactive" ||
      session.status !== "idle" ||
      session.executionSettled ||
      !session.externalSessionId ||
      session.pendingInterventions.length > 0 ||
      session.queue.length > 0 ||
      Boolean(session.activeTurnId)
    ) {
      return;
    }

    const stopRes = await stopExistingAdapter(session, ctx.process);
    if (!stopRes.executionSettled) {
      session.lastError = stopRes.error ?? "Idle hibernation stop did not confirm execution settlement.";
      recordEvent(session, "protocol.notice", `Idle hibernation deferred: ${session.lastError}`);
      return;
    }

    const now = new Date().toISOString();
    session.executionSettled = true;
    session.status = "stopped";
    session.endedAt = now;
    session.updatedAt = now;
    session.processId = "";
    session.activeTurnId = undefined;
    session.lastActivitySummary = "空闲休眠（可无缝续聊）";
    pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
    recordEvent(
      session,
      "process.exited",
      `Idle interactive ${session.engine} subprocess hibernated after ${runtimeSettings.interactiveIdleTimeoutMs}ms (resumable via ${session.externalSessionId}).`,
      { reason: "idle_hibernated", externalSessionId: session.externalSessionId }
    );

    if (ctx.checkpoints) {
      try {
        const committed = await commitSessionAtomically(ctx, cliSessionId, toPersisted(session), session.blockFullText, {
          dehydrateAllTurns: true
        });
        evictLiveSessionToHistory(session, committed.persistedRecord);
      } catch {
        // Keep in sessions if checkpoint persistence fails.
      }
    }
  });
}

function listAllSessionSummaries(): CliSessionSummary[] {
  const combined: CliSessionSummary[] = [];
  for (const session of sessions.values()) {
    combined.push(toSummary(session));
  }
  for (const record of historyRecords.values()) {
    if (!sessions.has(record.cliSessionId)) {
      combined.push(historyToSummary(record));
    }
  }
  return combined.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

// ============================================================================
// Split Wire Protocol: rail.updated + coalesced, byte-bounded transcript.delta
// ============================================================================

function deltaBlockTarget(delta: CliTranscriptDelta): { turnIndex: number; blockId: string } | undefined {
  if (delta.kind === "block.upsert") {
    return { turnIndex: delta.turnIndex, blockId: delta.block.id };
  }
  if (delta.kind === "block.append" || delta.kind === "block.status") {
    return { turnIndex: delta.turnIndex, blockId: delta.blockId };
  }
  return undefined;
}

function coalescePendingDelta(pending: CliTranscriptDelta[], delta: CliTranscriptDelta): void {
  if (delta.kind === "block.upsert") {
    const cloned: CliTranscriptDelta = {
      ...delta,
      block: {
        ...delta.block,
        ...(delta.block.meta ? { meta: { ...delta.block.meta } } : {})
      }
    };
    const targetId = cloned.block.id;
    let firstReplacedIdx = -1;
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const existing = pending[i]!;
      const target = deltaBlockTarget(existing);
      if (target && target.turnIndex === cloned.turnIndex && target.blockId === targetId) {
        pending.splice(i, 1);
        firstReplacedIdx = i;
      }
    }
    if (firstReplacedIdx >= 0) {
      pending.splice(firstReplacedIdx, 0, cloned);
    } else {
      pending.push(cloned);
    }
    return;
  }

  if (delta.kind === "block.append") {
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const existing = pending[i]!;
      const target = deltaBlockTarget(existing);
      if (!target || target.turnIndex !== delta.turnIndex || target.blockId !== delta.blockId) {
        continue;
      }
      if (
        existing.kind === "block.append" &&
        existing.delta.length + delta.delta.length <= WIRE_BLOCK_OMIT_THRESHOLD
      ) {
        pending[i] = {
          ...existing,
          delta: existing.delta + delta.delta,
          updatedAt: delta.updatedAt
        };
        return;
      }
      if (
        existing.kind === "block.upsert" &&
        !existing.block.outputOmitted &&
        existing.block.text.length + delta.delta.length <= WIRE_BLOCK_OMIT_THRESHOLD
      ) {
        pending[i] = {
          ...existing,
          block: {
            ...existing.block,
            text: existing.block.text + delta.delta,
            updatedAt: delta.updatedAt
          }
        };
        return;
      }
      break;
    }
    pending.push({ ...delta });
    return;
  }

  if (delta.kind === "block.status") {
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const existing = pending[i]!;
      const target = deltaBlockTarget(existing);
      if (!target || target.turnIndex !== delta.turnIndex || target.blockId !== delta.blockId) {
        continue;
      }
      if (existing.kind === "block.status") {
        pending[i] = { ...delta, ...(delta.meta ? { meta: { ...delta.meta } } : {}) };
        return;
      }
      if (existing.kind === "block.upsert") {
        pending[i] = {
          ...existing,
          block: {
            ...existing.block,
            status: delta.status,
            ...(delta.title ? { title: delta.title } : {}),
            ...(delta.meta ? { meta: compactRecordForWire(delta.meta, MAX_WIRE_META_JSON_BYTES) } : {}),
            updatedAt: delta.updatedAt
          }
        };
        return;
      }
      break;
    }
    pending.push({ ...delta, ...(delta.meta ? { meta: { ...delta.meta } } : {}) });
    return;
  }

  if (delta.kind === "turn.upsert") {
    const cloned: CliTranscriptDelta = { ...delta };
    const idx = pending.findIndex((d) => d.kind === "turn.upsert" && d.turn.turnIndex === delta.turn.turnIndex);
    if (idx >= 0) {
      pending[idx] = cloned;
      return;
    }
    pending.push(cloned);
    return;
  }

  if (delta.kind === "checkpoint.updated") {
    const cloned: CliTranscriptDelta = { ...delta };
    const idx = pending.findIndex((d) => d.kind === "checkpoint.updated" && d.turnIndex === delta.turnIndex);
    if (idx >= 0) {
      pending[idx] = cloned;
      return;
    }
    pending.push(cloned);
    return;
  }

  if (delta.kind === "session.status" || delta.kind === "queue.set" || delta.kind === "interventions.set") {
    const cloned: CliTranscriptDelta = { ...delta };
    const idx = pending.findIndex((d) => d.kind === delta.kind);
    if (idx >= 0) {
      pending[idx] = cloned;
      return;
    }
    pending.push(cloned);
    return;
  }

  pending.push(delta);
}

function appendCommittedDeltaLog(session: SessionRecord, delta: CliTranscriptDelta): CliTranscriptDelta {
  // Each committed wire delta gets its own strictly monotonic deltaSeq and is stored as an
  // immutable entry. Never mutate or re-coalesce an already-committed block.append entry, so
  // incremental catch-up (view.transcript afterDeltaSeq) and SSE frames can never duplicate text.
  const seq = ++session.deltaSeq;
  const sequenced: CliTranscriptDelta = { ...delta, deltaSeq: seq };
  const bytes = jsonByteLength(sequenced);
  session.recentDeltas.push({ seq, delta: sequenced, bytes });
  session.recentDeltasBytes += bytes;
  while (
    session.recentDeltas.length > MAX_RECENT_DELTAS ||
    (session.recentDeltasBytes > MAX_RECENT_DELTA_BYTES_PER_SESSION && session.recentDeltas.length > 1)
  ) {
    const dropped = session.recentDeltas.shift();
    if (!dropped) break;
    session.recentDeltasBytes = Math.max(0, session.recentDeltasBytes - dropped.bytes);
  }
  return sequenced;
}

function commitPendingDeltas(session: SessionRecord, maxDeltaBudget: number): CliTranscriptDelta[] {
  if (session.pendingDeltas.length === 0) return [];
  const rawDeltas = session.pendingDeltas.splice(0, session.pendingDeltas.length);
  const committed: CliTranscriptDelta[] = [];
  for (const delta of rawDeltas) {
    for (const expandedDelta of expandOversizedDeltaForWire(session, delta, maxDeltaBudget)) {
      committed.push(appendCommittedDeltaLog(session, expandedDelta));
    }
  }
  return committed;
}

function expandOversizedDeltaForWire(
  session: SessionRecord,
  delta: CliTranscriptDelta,
  maxDeltaBytes: number
): CliTranscriptDelta[] {
  if (jsonByteLength(delta) <= maxDeltaBytes) return [delta];

  if (delta.kind === "turn.upsert") {
    const baseTurn: CliTranscriptTurn = {
      ...delta.turn,
      prompt: truncateText(delta.turn.prompt, 4_000),
      blocks: []
    };
    const out: CliTranscriptDelta[] = [
      {
        kind: "turn.upsert",
        turn: baseTurn,
        ...(delta.clientMsgId ? { clientMsgId: delta.clientMsgId } : {})
      }
    ];
    for (const block of delta.turn.blocks) {
      out.push(
        ...expandOversizedDeltaForWire(
          session,
          { kind: "block.upsert", turnIndex: delta.turn.turnIndex, block: projectBlockForWire(session, block) },
          maxDeltaBytes
        )
      );
    }
    return out;
  }

  if (delta.kind === "block.upsert") {
    let limit = Math.min(delta.block.text.length, WIRE_BLOCK_OMIT_THRESHOLD);
    let candidate: CliTranscriptDelta = {
      ...delta,
      block: projectBlockForWire(session, delta.block, limit)
    };
    while (jsonByteLength(candidate) > maxDeltaBytes && limit > 256) {
      limit = Math.floor(limit / 2);
      candidate = {
        ...delta,
        block: {
          ...delta.block,
          meta: compactRecordForWire(delta.block.meta, 2_048),
          text: `${delta.block.text.slice(0, limit)}\n...[已省略剩余输出，点击展开完整内容]`,
          outputOmitted: true,
          totalTextChars: session.blockFullText.get(delta.block.id)?.length ?? delta.block.totalTextChars ?? delta.block.text.length
        }
      };
    }
    if (jsonByteLength(candidate) > maxDeltaBytes) {
      candidate = {
        kind: "block.upsert",
        turnIndex: delta.turnIndex,
        block: {
          id: delta.block.id,
          turnIndex: delta.block.turnIndex,
          kind: delta.block.kind,
          status: delta.block.status,
          title: truncateText(delta.block.title, 200),
          text: "...[输出过大已省略，点击展开完整内容]",
          outputOmitted: true,
          totalTextChars: session.blockFullText.get(delta.block.id)?.length ?? delta.block.totalTextChars ?? delta.block.text.length,
          startedAt: delta.block.startedAt,
          updatedAt: delta.block.updatedAt
        }
      };
    }
    return [candidate];
  }

  if (delta.kind === "block.append") {
    const chunks: CliTranscriptDelta[] = [];
    const step = WIRE_BLOCK_OMIT_THRESHOLD;
    for (let offset = 0; offset < delta.delta.length; offset += step) {
      chunks.push({
        kind: "block.append",
        turnIndex: delta.turnIndex,
        blockId: delta.blockId,
        delta: delta.delta.slice(offset, offset + step),
        updatedAt: delta.updatedAt
      });
    }
    return chunks;
  }

  if (delta.kind === "interventions.set") {
    return [
      {
        kind: "interventions.set",
        items: delta.items.slice(0, 16).map((item) => ({
          ...item,
          title: truncateText(item.title, 240),
          details: compactRecordForWire(item.details, 4_096) ?? {}
        }))
      }
    ];
  }

  if (delta.kind === "queue.set") {
    return [
      {
        kind: "queue.set",
        paused: delta.paused,
        queue: delta.queue.slice(0, 50).map((item) => ({
          ...item,
          message: truncateText(item.message, 1_000)
        }))
      }
    ];
  }

  return [delta];
}

function pushDelta(session: SessionRecord, delta: CliTranscriptDelta, immediate = false): void {
  coalescePendingDelta(session.pendingDeltas, delta);
  scheduleSessionEmit(session, undefined, immediate);
}

function flushSessionEmit(session: SessionRecord): void {
  if (session.emitTimer) {
    clearTimeout(session.emitTimer);
    session.emitTimer = undefined;
  }
  const event = compactTimelineEventForWire(session.pendingEmitEvent);
  session.pendingEmitEvent = undefined;
  if (deletedSessionIds.has(session.cliSessionId) || !sessions.has(session.cliSessionId)) {
    session.pendingDeltas.length = 0;
    return;
  }

  const latestSeq = session.nextSeq - 1;
  const envelopeOverhead = jsonByteLength({
    cliSessionId: session.cliSessionId,
    latestSeq,
    latestDeltaSeq: session.deltaSeq + session.pendingDeltas.length,
    deltas: []
  }) + 64;
  const maxDeltaBudget = Math.max(16 * 1024, MAX_WIRE_EVENT_BYTES - envelopeOverhead - (event ? jsonByteLength(event) + 64 : 0));
  const committed = commitPendingDeltas(session, maxDeltaBudget);

  const ctx = lifecycleContext;
  if (!ctx || ctx.signal.aborted) return;

  const railSummary = toRailSummary(session);
  const fp = computeRailFingerprint(railSummary);
  if (fp !== session.lastRailFingerprint) {
    session.lastRailFingerprint = fp;
    void safeEmitEvent(ctx, "rail.updated", { summary: railSummary });
  }

  if (committed.length === 0 && !event) return;

  const batches: CliTranscriptDelta[][] = [];
  let currentBatch: CliTranscriptDelta[] = [];
  let currentBytes = envelopeOverhead;
  for (const delta of committed) {
    const deltaBytes = jsonByteLength(delta) + 2;
    if (currentBatch.length > 0 && currentBytes + deltaBytes > MAX_WIRE_EVENT_BYTES - 1_024) {
      batches.push(currentBatch);
      currentBatch = [];
      currentBytes = envelopeOverhead;
    }
    currentBatch.push(delta);
    currentBytes += deltaBytes;
  }
  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  if (batches.length === 0 && event) {
    void safeEmitEvent(ctx, "transcript.delta", {
      cliSessionId: session.cliSessionId,
      latestSeq,
      latestDeltaSeq: session.deltaSeq,
      deltas: [],
      event
    });
    return;
  }

  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i]!;
    const isLast = i === batches.length - 1;
    const includeEvent = Boolean(isLast && event);
    const batchLatestDeltaSeq = batch[batch.length - 1]?.deltaSeq ?? session.deltaSeq;
    const frame: Record<string, unknown> = {
      cliSessionId: session.cliSessionId,
      latestSeq,
      latestDeltaSeq: batchLatestDeltaSeq,
      deltas: batch,
      ...(includeEvent ? { event } : {})
    };
    if (includeEvent && jsonByteLength(frame) > MAX_WIRE_EVENT_BYTES) {
      void safeEmitEvent(ctx, "transcript.delta", {
        cliSessionId: session.cliSessionId,
        latestSeq,
        latestDeltaSeq: batchLatestDeltaSeq,
        deltas: batch
      });
      void safeEmitEvent(ctx, "transcript.delta", {
        cliSessionId: session.cliSessionId,
        latestSeq,
        latestDeltaSeq: batchLatestDeltaSeq,
        deltas: [],
        event
      });
    } else {
      void safeEmitEvent(ctx, "transcript.delta", frame);
    }
  }
}

function scheduleSessionEmit(session: SessionRecord, event?: CliTimelineEvent, immediate = false): void {
  if (event) session.pendingEmitEvent = event;
  if (immediate) {
    flushSessionEmit(session);
    return;
  }
  if (session.emitTimer) return;
  session.emitTimer = setTimeout(() => {
    flushSessionEmit(session);
  }, effectiveEmitCoalesceMs());
  session.emitTimer.unref?.();
}

function emitNotificationHint(
  session: SessionRecord,
  kind: "intervention" | "completed" | "failed",
  title: string,
  body: string
): void {
  const ctx = lifecycleContext;
  if (!ctx || ctx.signal.aborted || deletedSessionIds.has(session.cliSessionId) || !sessions.has(session.cliSessionId)) return;
  void safeEmitEvent(ctx, "notification.hint", {
    cliSessionId: session.cliSessionId,
    engine: session.engine,
    label: session.label ?? session.cliSessionId,
    kind,
    title,
    body: truncateText(body, 220)
  });
}

function normalizeSubscriptionReason(
  rawReason: string,
  session: SessionRecord
): "turn_completed" | "needs_intervention" | "settled" | "progress" {
  if (rawReason === "needs_intervention" || session.status === "needs_intervention" || session.pendingInterventions.length > 0) {
    return "needs_intervention";
  }
  if (session.executionSettled || isTerminalCliStatus(session.status) || isTerminalCliStatus(rawReason as CliSessionStatus)) {
    return "settled";
  }
  if (rawReason === "turn_completed" || (rawReason === "progress" && session.status === "idle" && session.completedTurns > 0)) {
    return "turn_completed";
  }
  return "progress";
}

function buildCompactWakeSummary(session: SessionRecord): Record<string, unknown> {
  const rail = toRailSummary(session);
  return {
    ...rail,
    status: session.status,
    executionSettled: session.executionSettled,
    latestSeq: Math.max(0, session.nextSeq - 1),
    ...(session.lastAssistantText ? { lastAssistantText: truncateText(session.lastAssistantText, 2_000) } : {}),
    ...(session.lastError ? { lastError: truncateText(session.lastError, 1_000) } : {}),
    ...(session.pendingInterventions.length > 0
      ? {
          pendingInterventions: session.pendingInterventions.slice(0, 8).map((item) => ({
            id: item.id,
            kind: item.kind,
            method: item.method,
            title: truncateText(item.title, 240)
          }))
        }
      : {})
  };
}

function buildBoundedSubscriptionEvents(
  session: SessionRecord,
  afterSeq: number,
  eventLimit: number
): Array<Record<string, unknown>> {
  const limit = Math.max(1, Math.min(50, eventLimit));
  return session.events
    .filter((item) => item.seq > afterSeq)
    .slice(-limit)
    .map((item) => ({
      seq: item.seq,
      at: item.at,
      type: item.type,
      summary: truncateText(item.summary, 400)
    }));
}

function purgeSubscriptionsForSession(cliSessionId: string): string[] {
  const removed: string[] = [];
  for (const [id, sub] of waitSubscriptions) {
    if (sub.cliSessionId === cliSessionId) {
      waitSubscriptions.delete(id);
      removed.push(id);
    }
  }
  return removed;
}

function purgeSubscriptionsForRun(runId: string): number {
  let removed = 0;
  for (const [id, sub] of waitSubscriptions) {
    if (sub.runId === runId) {
      waitSubscriptions.delete(id);
      removed += 1;
    }
  }
  return removed;
}

function buildSubscriptionWaitRef(subscriptionId: string): string {
  return createPluginSubscriptionWaitRef({
    pluginId: PLUGIN_ID,
    serviceId: SERVICE_ID,
    subscriptionId
  });
}

function registerOrReuseWaitSubscription(
  session: SessionRecord,
  caller: CallerMetadata,
  options: { until: WaitUntilMode; afterSeq: number; eventLimit: number; auto?: boolean }
): { subscriptionId: string; waitRef: string; taskRef: string; afterSeq: number; reused: boolean } {
  const callerRunKey = caller.runId ?? "";
  // When a caller explicitly registers a different wait condition (e.g. until='change' or 'settled')
  // for a session that already has an auto-subscribed turn_or_intervention subscription, supersede
  // the auto subscription so duplicate overlapping wakes are never emitted for the same turn.
  if (!options.auto) {
    for (const [existingId, existing] of [...waitSubscriptions.entries()]) {
      if (
        existing.auto &&
        existing.cliSessionId === session.cliSessionId &&
        (existing.runId ?? "") === callerRunKey &&
        existing.until !== options.until
      ) {
        waitSubscriptions.delete(existingId);
      }
    }
  }
  for (const existing of waitSubscriptions.values()) {
    const sameTarget =
      existing.cliSessionId === session.cliSessionId &&
      existing.until === options.until &&
      (existing.runId ?? "") === callerRunKey;
    const seqCompatible =
      options.until === "change" ? existing.afterSeq === options.afterSeq : true;
    if (sameTarget && seqCompatible) {
      if (options.until !== "change" && options.afterSeq < existing.afterSeq) {
        existing.afterSeq = options.afterSeq;
      }
      if (!options.auto) existing.auto = false;
      if (caller.sessionId && !existing.sessionId) existing.sessionId = caller.sessionId;
      const waitRef = buildSubscriptionWaitRef(existing.subscriptionId);
      return {
        subscriptionId: existing.subscriptionId,
        waitRef,
        taskRef: waitRef,
        afterSeq: existing.afterSeq,
        reused: true
      };
    }
  }

  const subscriptionId = `sub_${randomUUID().slice(0, 12)}`;
  const sub: WaitSubscription = {
    subscriptionId,
    cliSessionId: session.cliSessionId,
    until: options.until,
    afterSeq: options.afterSeq,
    ...(caller.runId ? { runId: caller.runId } : {}),
    ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
    ...(caller.toolCallId ? { toolCallId: caller.toolCallId } : {}),
    eventLimit: options.eventLimit,
    createdAt: new Date().toISOString(),
    ...(options.auto ? { auto: true } : {})
  };
  waitSubscriptions.set(subscriptionId, sub);
  const waitRef = buildSubscriptionWaitRef(subscriptionId);
  return {
    subscriptionId,
    waitRef,
    taskRef: waitRef,
    afterSeq: sub.afterSeq,
    reused: false
  };
}

function maybeAutoSubscribeFields(
  session: SessionRecord,
  caller: CallerMetadata | undefined,
  autoSubscribeInput: unknown,
  afterSeq: number
): Record<string, unknown> {
  if (autoSubscribeInput === false || !caller?.runId) return {};
  if (
    session.executionSettled ||
    isTerminalCliStatus(session.status) ||
    session.status === "idle" ||
    session.pendingInterventions.length > 0
  ) {
    return {};
  }
  const registered = registerOrReuseWaitSubscription(session, caller, {
    until: "turn_or_intervention",
    afterSeq,
    eventLimit: 50,
    auto: true
  });
  return {
    subscriptionId: registered.subscriptionId,
    waitRef: registered.waitRef,
    taskRef: registered.taskRef,
    wakeMode: "event_push",
    wakeGuidance:
      "Auto-subscribed (event_push): no PluginCoTreeExternalCliWait call is needed. Standalone sessions auto-wake on completion/intervention if you finish your turn or do other work; to wait on a multi-CLI barrier or park a Group worker without early submission, call Task({ action: 'wait', targets: [waitRef] })."
  };
}

function countRemainingSubscriptionsForTarget(sessionId: string | undefined, runId: string | undefined): number {
  let count = 0;
  for (const candidate of waitSubscriptions.values()) {
    if (sessionId && candidate.sessionId === sessionId) {
      count += 1;
    } else if (!sessionId && runId && candidate.runId === runId) {
      count += 1;
    }
  }
  return count;
}

function dispatchWaitSubscriptions(session: SessionRecord): void {
  if (waitSubscriptions.size === 0) return;
  const ctx = lifecycleContext;
  for (const sub of [...waitSubscriptions.values()]) {
    if (sub.cliSessionId !== session.cliSessionId) continue;
    const rawReason = evaluateWaitCondition(session, sub.until, sub.afterSeq);
    if (!rawReason) continue;

    const reason = normalizeSubscriptionReason(rawReason, session);
    const seq = Math.max(0, session.nextSeq - 1);
    const events = buildBoundedSubscriptionEvents(session, sub.afterSeq, sub.eventLimit);
    const isTerminalDelivery = reason === "settled" || session.executionSettled || isTerminalCliStatus(session.status);
    const subscriptionClosed = sub.until !== "change" || isTerminalDelivery;

    // One-shot trigger & delete for turn_or_intervention / settled / terminal; repeatable cursor advance for change.
    if (subscriptionClosed) {
      waitSubscriptions.delete(sub.subscriptionId);
    } else {
      sub.afterSeq = seq;
    }

    const remainingSubscriptionsForSession = countRemainingSubscriptionsForTarget(sub.sessionId, sub.runId);
    let boundedEvents = events;
    let summary = buildCompactWakeSummary(session);
    let notificationPayload = toStrictJsonValue({
      subscriptionId: sub.subscriptionId,
      waitRef: buildSubscriptionWaitRef(sub.subscriptionId),
      cliSessionId: session.cliSessionId,
      reason,
      seq,
      subscriptionClosed,
      cliSessionSettled: isTerminalDelivery,
      remainingSubscriptionsForSession,
      summary,
      events: boundedEvents
    });
    if (jsonByteLength(notificationPayload) > MAX_SESSION_WAKE_BYTES) {
      boundedEvents = boundedEvents.slice(-10);
      summary = {
        ...summary,
        ...(typeof summary.lastAssistantText === "string"
          ? { lastAssistantText: truncateText(summary.lastAssistantText, 1_000) }
          : {})
      };
      notificationPayload = toStrictJsonValue({
        subscriptionId: sub.subscriptionId,
        waitRef: buildSubscriptionWaitRef(sub.subscriptionId),
        cliSessionId: session.cliSessionId,
        reason,
        seq,
        subscriptionClosed,
        cliSessionSettled: isTerminalDelivery,
        remainingSubscriptionsForSession,
        summary,
        events: boundedEvents
      });
    }
    if (jsonByteLength(notificationPayload) > MAX_SESSION_WAKE_BYTES) {
      notificationPayload = toStrictJsonValue({
        subscriptionId: sub.subscriptionId,
        waitRef: buildSubscriptionWaitRef(sub.subscriptionId),
        cliSessionId: session.cliSessionId,
        reason,
        seq,
        subscriptionClosed,
        cliSessionSettled: isTerminalDelivery,
        remainingSubscriptionsForSession,
        summary: {
          cliSessionId: session.cliSessionId,
          engine: session.engine,
          status: session.status,
          executionSettled: session.executionSettled,
          latestSeq: seq,
          ...(session.lastError ? { lastError: truncateText(session.lastError, 500) } : {})
        },
        events: boundedEvents.slice(-3)
      });
    }

    if (ctx) {
      void safeEmitEvent(ctx, "cli.session.updated", notificationPayload);
      if (sub.runId && ctx.sessionWake) {
        const wakeRunId = sub.runId;
        void ctx.sessionWake
          .wake({
            subscriptionId: sub.subscriptionId,
            runId: wakeRunId,
            ...(sub.sessionId ? { sessionId: sub.sessionId } : {}),
            ...(sub.toolCallId ? { toolCallId: sub.toolCallId } : {}),
            topic: "cli.session.updated",
            payload: notificationPayload
          })
          .then((result) => {
            if (
              result &&
              result.woken === false &&
              (result.reason === "run_cancelled" ||
                result.reason === "run_failed" ||
                result.reason === "session_closed" ||
                result.reason === "run_not_found")
            ) {
              purgeSubscriptionsForRun(wakeRunId);
            }
          })
          .catch((error) => {
            const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
            if (code === "PLUGIN_SESSION_WAKE_DENIED") {
              purgeSubscriptionsForRun(wakeRunId);
            }
          });
      }
    }
  }
}

function notifyWaiters(session: SessionRecord): void {
  for (const wake of [...session.waiters]) {
    try {
      wake();
    } catch {
      // Waiter callbacks never throw across unrelated listeners.
    }
  }
  dispatchWaitSubscriptions(session);
}

function recordEvent(
  session: SessionRecord,
  type: CliTimelineEventType,
  summary: string,
  data?: Record<string, unknown>,
  options: { emitImmediate?: boolean; updateActivity?: boolean } = {}
): CliTimelineEvent {
  const now = new Date().toISOString();
  const event: CliTimelineEvent = {
    seq: session.nextSeq++,
    at: now,
    type,
    summary,
    ...(data ? { data } : {})
  };
  session.updatedAt = now;
  if (options.updateActivity !== false) {
    session.lastActivitySummary = truncateText(summary, 200);
  }
  session.events.push(event);
  if (session.events.length > MAX_TIMELINE_EVENTS) {
    session.events.splice(0, session.events.length - MAX_TIMELINE_EVENTS);
  }
  notifyWaiters(session);
  scheduleSessionEmit(session, event, options.emitImmediate ?? true);
  return event;
}

// ============================================================================
// Transcript IR mutation helpers
// ============================================================================

function ensureCurrentTurn(
  session: SessionRecord,
  fallbackTrigger: CliTranscriptTurn["trigger"] = "initial",
  prompt = ""
): CliTranscriptTurn {
  const existing = session.turns[session.turns.length - 1];
  if (existing) return existing;
  return startTranscriptTurn(session, fallbackTrigger, prompt);
}

function startTranscriptTurn(
  session: SessionRecord,
  trigger: CliTranscriptTurn["trigger"],
  prompt: string,
  options: { turnId?: string; clientMsgId?: string; attachments?: CliAttachmentRef[] } = {}
): CliTranscriptTurn {
  clearInteractiveIdleTimer(session);
  const now = new Date().toISOString();
  const lastHotTurnIndex = session.turns[session.turns.length - 1]?.turnIndex ?? 0;
  const turnIndex = Math.max(session.coldHistory.maxTurnIndex, lastHotTurnIndex) + 1;
  const turn: CliTranscriptTurn = {
    turnIndex,
    ...(options.turnId ? { turnId: options.turnId } : {}),
    ...(options.clientMsgId ? { clientMsgId: options.clientMsgId } : {}),
    trigger,
    prompt,
    status: "running",
    startedAt: now,
    ...(options.attachments?.length ? { attachments: options.attachments } : {}),
    blocks: []
  };
  if (prompt) {
    const block: CliTranscriptBlock = {
      id: `blk_${turnIndex}_prompt_${randomUUID().slice(0, 6)}`,
      turnIndex,
      kind: trigger === "steer" ? "steer" : "user",
      status: "completed",
      title:
        trigger === "initial"
          ? "初始指令"
          : trigger === "resume"
            ? "恢复续聊指令"
            : trigger === "queued"
              ? "队列自动发送"
              : trigger === "handoff"
                ? "跨引擎交接指令"
                : "追加指令",
      text: prompt,
      ...(options.attachments?.length ? { meta: { attachments: options.attachments } } : {}),
      startedAt: now,
      updatedAt: now
    };
    turn.blocks.push(block);
  }
  session.turns.push(turn);
  session.coldHistory.maxTurnIndex = Math.max(session.coldHistory.maxTurnIndex, turnIndex);
  const coldTurns = session.coldHistory.coldPages.reduce((sum, p) => sum + p.turnCount, 0);
  session.coldHistory.totalTurnCount = Math.max(session.coldHistory.totalTurnCount, coldTurns + session.turns.length);
  pushDelta(
    session,
    {
      kind: "turn.upsert",
      turn: projectTurnForWire(session, turn),
      ...(options.clientMsgId ? { clientMsgId: options.clientMsgId } : {})
    },
    true
  );
  return turn;
}

function markActiveTurnInterrupted(session: SessionRecord): void {
  const now = new Date().toISOString();
  const lastTurn = session.turns[session.turns.length - 1];
  if (lastTurn && (lastTurn.status === "running" || lastTurn.status === "needs_intervention")) {
    lastTurn.status = "interrupted";
    lastTurn.endedAt = now;
    lastTurn.durationMs = Math.max(0, Date.parse(now) - Date.parse(lastTurn.startedAt));
    for (const blk of lastTurn.blocks) {
      if (blk.status === "streaming") {
        blk.status = "interrupted";
        blk.updatedAt = now;
      }
    }
    pushDelta(session, { kind: "turn.upsert", turn: projectTurnForWire(session, lastTurn) }, true);
  }
}

function appendMidTurnSteerBlock(
  session: SessionRecord,
  message: string,
  deliveryMode: string,
  attachments?: CliAttachmentRef[],
  clientMsgId?: string
): void {
  const turn = ensureCurrentTurn(session, "steer", "");
  const now = new Date().toISOString();
  const block: CliTranscriptBlock = {
    id: `blk_${turn.turnIndex}_steer_${randomUUID().slice(0, 6)}`,
    turnIndex: turn.turnIndex,
    kind: "steer",
    status: "completed",
    title: "运行中插话 (Steer)",
    text: message,
    meta: {
      deliveryMode,
      ...(attachments?.length ? { attachments } : {}),
      ...(clientMsgId ? { clientMsgId } : {})
    },
    startedAt: now,
    updatedAt: now
  };
  turn.blocks.push(block);
  pushDelta(session, { kind: "block.upsert", turnIndex: turn.turnIndex, block: projectBlockForWire(session, block) }, true);
}

function getOrCreateBlock(
  session: SessionRecord,
  blockKey: string,
  kind: CliTranscriptBlockKind,
  title: string,
  meta?: Record<string, unknown>
): { block: CliTranscriptBlock; created: boolean } {
  const turn = ensureCurrentTurn(session);
  const scopedKey = `t${turn.turnIndex}:${blockKey}`;
  const existing = session.blockIndex.get(scopedKey);
  if (existing) {
    if (meta) existing.meta = { ...(existing.meta ?? {}), ...meta };
    return { block: existing, created: false };
  }
  const now = new Date().toISOString();
  const block: CliTranscriptBlock = {
    id: `blk_${turn.turnIndex}_${randomUUID().slice(0, 8)}`,
    turnIndex: turn.turnIndex,
    kind,
    status: "streaming",
    title,
    text: "",
    ...(meta ? { meta } : {}),
    startedAt: now,
    updatedAt: now
  };
  turn.blocks.push(block);
  session.blockIndex.set(scopedKey, block);
  pushDelta(session, { kind: "block.upsert", turnIndex: turn.turnIndex, block: projectBlockForWire(session, block) }, false);
  return { block, created: true };
}

function appendBlockText(session: SessionRecord, block: CliTranscriptBlock, chunk: string, now: string): void {
  if (!chunk) return;
  const prevFull = session.blockFullText.get(block.id) ?? block.text;
  const nextFull = appendBounded(prevFull, chunk, MAX_FULL_BLOCK_TEXT_CHARS);
  setBlockFullText(session, block.id, nextFull);

  const prevLen = block.text.length;
  block.text = appendBounded(block.text, chunk, MAX_BLOCK_TEXT_CHARS);
  block.updatedAt = now;
  session.updatedAt = now;

  const heavyKind = block.kind === "command" || block.kind === "file_change" || block.kind === "tool";
  if (heavyKind && (prevLen >= WIRE_BLOCK_OMIT_THRESHOLD || block.text.length >= WIRE_BLOCK_OMIT_THRESHOLD)) {
    // Emit immediately when first crossing WIRE_BLOCK_OMIT_THRESHOLD, then throttle subsequent
    // totalTextChars refreshes to avoid duplicating 8 KiB wire blocks on every stdout line.
    const nowMs = Date.now();
    const lastEmit = session.blockOmitEmitAt.get(block.id);
    if (lastEmit === undefined || nowMs - lastEmit >= HEAVY_OMIT_UPSERT_INTERVAL_MS) {
      session.blockOmitEmitAt.set(block.id, nowMs);
      pushDelta(
        session,
        {
          kind: "block.upsert",
          turnIndex: block.turnIndex,
          block: projectBlockForWire(session, block)
        },
        false
      );
    }
    return;
  }
  if (chunk.length > WIRE_BLOCK_OMIT_THRESHOLD) {
    for (let offset = 0; offset < chunk.length; offset += WIRE_BLOCK_OMIT_THRESHOLD) {
      pushDelta(
        session,
        {
          kind: "block.append",
          turnIndex: block.turnIndex,
          blockId: block.id,
          delta: chunk.slice(offset, offset + WIRE_BLOCK_OMIT_THRESHOLD),
          updatedAt: now
        },
        false
      );
    }
    return;
  }
  pushDelta(
    session,
    {
      kind: "block.append",
      turnIndex: block.turnIndex,
      blockId: block.id,
      delta: chunk,
      updatedAt: now
    },
    false
  );
}

function replaceBlockText(session: SessionRecord, block: CliTranscriptBlock, fullText: string, now: string): void {
  setBlockFullText(session, block.id, truncateText(fullText, MAX_FULL_BLOCK_TEXT_CHARS));
  block.text = truncateText(fullText, MAX_BLOCK_TEXT_CHARS);
  block.updatedAt = now;
  session.updatedAt = now;
  session.blockOmitEmitAt.delete(block.id);
  pushDelta(
    session,
    {
      kind: "block.upsert",
      turnIndex: block.turnIndex,
      block: projectBlockForWire(session, block)
    },
    false
  );
}

function mergeUsage(
  previous: Record<string, unknown> | undefined,
  next: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!next) return previous;
  if (!previous) return { ...next };
  const merged: Record<string, unknown> = { ...previous };
  for (const [k, v] of Object.entries(next)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      const prevNum = typeof merged[k] === "number" ? (merged[k] as number) : 0;
      merged[k] = Math.max(prevNum, v);
    } else if (v !== undefined) {
      merged[k] = v;
    }
  }
  return merged;
}

// ============================================================================
// Hidden Git Turn Checkpoints (v0.7)
// ============================================================================

async function captureTurnBeforeCheckpoint(
  session: SessionRecord,
  turn: CliTranscriptTurn,
  callContext: PluginServiceContext
): Promise<void> {
  if (session.gitEnabled === false) return;
  try {
    const resolvedCwd = path.resolve(session.executionWorkspace, session.cwdRelative);
    const beforeRef = await captureHiddenGitCheckpoint(
      callContext.process,
      resolvedCwd,
      `${session.cliSessionId}-t${turn.turnIndex}-before`
    );
    if (!beforeRef) {
      session.gitEnabled = false;
      return;
    }
    session.gitEnabled = true;
    turn.checkpoint = {
      turnIndex: turn.turnIndex,
      beforeRef,
      canUndoFiles: session.isWorktree
    };
  } catch {
    session.gitEnabled = false;
  }
}

function finalizeTurnCheckpointAsync(session: SessionRecord, turn: CliTranscriptTurn): void {
  const ctx = lifecycleContext;
  if (!ctx || ctx.signal.aborted || !session.gitEnabled || !turn.checkpoint?.beforeRef) return;
  const beforeRef = turn.checkpoint.beforeRef;
  const resolvedCwd = path.resolve(session.executionWorkspace, session.cwdRelative);
  void (async () => {
    try {
      const afterRef = await captureHiddenGitCheckpoint(
        ctx.process,
        resolvedCwd,
        `${session.cliSessionId}-t${turn.turnIndex}-after`
      );
      if (!afterRef) return;
      const diff = await diffHiddenGitCheckpoints(ctx.process, resolvedCwd, beforeRef, afterRef);
      const liveTurn = session.turns.find((t) => t.turnIndex === turn.turnIndex) ?? turn;
      liveTurn.checkpoint = {
        turnIndex: liveTurn.turnIndex,
        beforeRef,
        afterRef,
        changedFiles: diff.changedFiles,
        canUndoFiles: session.isWorktree
      };
      pushDelta(
        session,
        {
          kind: "checkpoint.updated",
          turnIndex: liveTurn.turnIndex,
          checkpoint: liveTurn.checkpoint
        },
        true
      );
      schedulePersist({ sessionId: session.cliSessionId });
    } catch {
      // Best-effort post-turn diff computation.
    }
  })();
}

// ============================================================================
// Direct stdin writer (for Antigravity / legacy oneshot streams)
// ============================================================================

function writeSessionStdin(
  session: SessionRecord,
  processClient: PluginServiceContext["process"],
  data: string
): Promise<void> {
  const run = session.writeChain
    .catch(() => undefined)
    .then(async () => {
      await processClient.write(session.processId, data);
    });
  session.writeChain = run;
  return run;
}

// ============================================================================
// Protocol Action Reducer & Queue Drain
// ============================================================================

function scheduleQueueDrain(session: SessionRecord): void {
  if (session.drainingQueue || session.queuePaused || session.queue.length === 0) return;
  if (session.pendingInterventions.length > 0 || isTerminalCliStatus(session.status)) return;
  const ctx = lifecycleContext;
  if (!ctx || ctx.signal.aborted || deletedSessionIds.has(session.cliSessionId) || !sessions.has(session.cliSessionId)) return;

  session.drainingQueue = true;
  const timer = setTimeout(() => {
    void (async () => {
      try {
        if (
          session.queuePaused ||
          session.queue.length === 0 ||
          session.status !== "idle" ||
          session.pendingInterventions.length > 0
        ) {
          return;
        }
        const nextItem = session.queue.shift();
        if (!nextItem) return;
        pushDelta(
          session,
          { kind: "queue.set", queue: [...session.queue], paused: session.queuePaused },
          true
        );
        await handleSteer(
          {
            cliSessionId: session.cliSessionId,
            message: nextItem.message,
            strategy: "next_turn",
            ...(nextItem.model ? { model: nextItem.model } : {}),
            ...(nextItem.reasoningEffort ? { reasoningEffort: nextItem.reasoningEffort } : {}),
            ...(nextItem.permissionMode ? { permissionMode: nextItem.permissionMode } : {}),
            ...(nextItem.interactionMode ? { interactionMode: nextItem.interactionMode } : {}),
            ...(nextItem.serviceTier ? { serviceTier: nextItem.serviceTier } : {}),
            ...(nextItem.attachments ? { attachments: nextItem.attachments } : {}),
            _fromQueue: true
          },
          ctx
        );
      } catch (err) {
        session.queuePaused = true;
        session.lastError = formatCliOperationError(
          session.engine,
          err instanceof Error ? err.message : String(err)
        );
        pushDelta(
          session,
          { kind: "queue.set", queue: [...session.queue], paused: true },
          true
        );
      } finally {
        session.drainingQueue = false;
      }
    })();
  }, 15);
  timer.unref?.();
}

function applyParsedAction(session: SessionRecord, action: ParsedProtocolAction): void {
  const now = new Date().toISOString();
  switch (action.kind) {
    case "rpc_response":
    case "thread_closed":
      return;

    case "session_id": {
      const changed = session.externalSessionId !== action.externalSessionId;
      session.externalSessionId = action.externalSessionId;
      if (action.model) {
        session.model = action.model;
        if (session.antigravitySpawnFlags) {
          session.antigravitySpawnFlags.model = action.model;
        }
        recordObservedModel(session.engine, action.model);
      }
      if (changed) {
        schedulePersist({ sessionId: session.cliSessionId });
        if (action.summary) {
          recordEvent(session, "protocol.notice", action.summary, {
            externalSessionId: action.externalSessionId,
            ...(action.model ? { model: action.model } : {})
          });
        }
      }
      return;
    }

    case "turn_started": {
      session.lastError = undefined;
      if (action.turnId) {
        session.activeTurnId = action.turnId;
        const turn = session.turns[session.turns.length - 1];
        if (turn && !turn.turnId) turn.turnId = action.turnId;
      }
      session.currentTurnAssistantText = "";
      if (!isTerminalCliStatus(session.status) && session.pendingInterventions.length === 0) {
        session.status = "running";
      }
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, false);
      recordEvent(session, "turn.started", action.summary, {
        ...(action.turnId ? { turnId: action.turnId } : {})
      });
      return;
    }

    case "reasoning_delta": {
      const { block } = getOrCreateBlock(session, action.blockKey ?? "reasoning", "reasoning", "思考过程");
      appendBlockText(session, block, action.text, now);
      session.updatedAt = now;
      session.lastActivitySummary = "思考推理中…";
      notifyWaiters(session);
      return;
    }

    case "reasoning_message": {
      const { block } = getOrCreateBlock(session, action.blockKey ?? "reasoning", "reasoning", "思考过程");
      block.status = "completed";
      replaceBlockText(session, block, action.text, now);
      session.updatedAt = now;
      notifyWaiters(session);
      return;
    }

    case "assistant_delta": {
      session.currentTurnAssistantText = appendBounded(
        session.currentTurnAssistantText,
        action.text,
        MAX_ASSISTANT_CHARS
      );
      session.lastAssistantText = session.currentTurnAssistantText;
      if (session.status === "starting" || session.status === "idle") {
        session.status = "running";
      }
      const { block } = getOrCreateBlock(
        session,
        action.blockKey ?? "assistant",
        "assistant",
        ENGINE_CAPABILITIES[session.engine].displayName
      );
      appendBlockText(session, block, action.text, now);
      const previous = session.events[session.events.length - 1];
      if (previous && previous.type === "assistant.delta" && previous.summary.length < 1024) {
        previous.summary += action.text;
        previous.at = now;
        session.updatedAt = now;
        session.lastActivitySummary = truncateText(
          session.currentTurnAssistantText.trim().split(/\r?\n/).pop() || "正在回复…",
          160
        );
        notifyWaiters(session);
        scheduleSessionEmit(session, previous, false);
      } else {
        recordEvent(
          session,
          "assistant.delta",
          truncateText(action.text, 1024),
          { ...(action.turnId ? { turnId: action.turnId } : {}) },
          { emitImmediate: false }
        );
      }
      return;
    }

    case "assistant_message": {
      session.currentTurnAssistantText = truncateText(action.text, MAX_ASSISTANT_CHARS);
      session.lastAssistantText = session.currentTurnAssistantText;
      const turn = ensureCurrentTurn(session);
      if (action.providerMessageId) turn.providerMessageId = action.providerMessageId;
      const { block } = getOrCreateBlock(
        session,
        action.blockKey ?? "assistant",
        "assistant",
        ENGINE_CAPABILITIES[session.engine].displayName
      );
      block.status = "completed";
      replaceBlockText(session, block, action.text, now);
      recordEvent(session, "assistant.message", truncateText(action.text, 2000), {
        ...(action.turnId ? { turnId: action.turnId } : {})
      });
      return;
    }

    case "plan_delta": {
      const { block } = getOrCreateBlock(
        session,
        action.blockKey ?? "plan",
        "plan",
        action.title ?? "实施方案"
      );
      appendBlockText(session, block, action.text, now);
      session.updatedAt = now;
      session.lastActivitySummary = "正在生成实施方案…";
      notifyWaiters(session);
      return;
    }

    case "plan_completed": {
      const { block } = getOrCreateBlock(
        session,
        action.blockKey ?? "plan",
        "plan",
        action.title ?? "实施方案"
      );
      if (action.title) block.title = action.title;
      block.status = "completed";
      replaceBlockText(session, block, action.text, now);
      recordEvent(session, "plan.updated", `已生成方案: ${block.title}`, { blockId: block.id });
      return;
    }

    case "image_generated": {
      const { block } = getOrCreateBlock(
        session,
        action.blockKey,
        "image",
        action.revisedPrompt ? truncateText(action.revisedPrompt, 120) : "生成的图像",
        {
          ...(action.savedPath ? { savedPath: action.savedPath } : {}),
          ...(action.revisedPrompt ? { revisedPrompt: action.revisedPrompt } : {})
        }
      );
      block.status = action.status;
      block.meta = {
        ...(block.meta ?? {}),
        ...(action.savedPath ? { savedPath: action.savedPath } : {}),
        ...(action.revisedPrompt ? { revisedPrompt: action.revisedPrompt } : {})
      };
      if (action.savedPath) {
        block.text = action.savedPath;
      }
      block.updatedAt = now;
      pushDelta(
        session,
        { kind: "block.upsert", turnIndex: block.turnIndex, block: projectBlockForWire(session, block) },
        true
      );
      if (action.status === "completed") {
        recordEvent(session, "tool.activity", `已生成图像${action.savedPath ? `: ${path.basename(action.savedPath)}` : ""}`, {
          kind: "image",
          ...(action.savedPath ? { savedPath: action.savedPath } : {})
        });
      }
      return;
    }

    case "usage_updated": {
      session.totalUsage = mergeUsage(session.totalUsage, action.usage);
      if (action.costUsd !== undefined) {
        session.totalCostUsd = (session.totalCostUsd ?? 0) + action.costUsd;
      }
      session.contextUsage = computeContextUsage(session, action.usage, action.contextWindow, action.costUsd);
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, false);
      return;
    }

    case "command_started": {
      const { block } = getOrCreateBlock(session, action.blockKey, "command", action.command, {
        command: action.command,
        ...(action.cwd ? { cwd: action.cwd } : {})
      });
      block.status = "streaming";
      block.updatedAt = now;
      pushDelta(
        session,
        {
          kind: "block.status",
          turnIndex: block.turnIndex,
          blockId: block.id,
          status: "streaming",
          title: block.title,
          meta: block.meta,
          updatedAt: now
        },
        false
      );
      recordEvent(session, "tool.activity", `执行命令: ${truncateText(action.command, 160)}`, {
        kind: "command",
        command: action.command
      });
      return;
    }

    case "command_delta": {
      const { block } = getOrCreateBlock(session, action.blockKey, "command", "命令执行");
      appendBlockText(session, block, stripAnsi(action.text), now);
      session.updatedAt = now;
      notifyWaiters(session);
      return;
    }

    case "command_completed": {
      const { block } = getOrCreateBlock(session, action.blockKey, "command", action.command ?? "命令执行");
      if (action.command) block.title = stripAnsi(action.command);
      block.status = action.status;
      block.meta = {
        ...(block.meta ?? {}),
        ...(action.exitCode !== undefined ? { exitCode: action.exitCode } : {})
      };
      if (action.output) {
        replaceBlockText(session, block, stripAnsi(action.output), now);
      } else {
        block.updatedAt = now;
        pushDelta(
          session,
          {
            kind: "block.status",
            turnIndex: block.turnIndex,
            blockId: block.id,
            status: block.status,
            title: block.title,
            meta: block.meta,
            updatedAt: now
          },
          false
        );
      }
      recordEvent(
        session,
        "tool.activity",
        `命令${action.status === "failed" ? "失败" : "完成"}: ${truncateText(block.title, 140)}${action.exitCode !== undefined ? ` (exit=${action.exitCode})` : ""}`,
        { kind: "command", status: action.status, ...(action.exitCode !== undefined ? { exitCode: action.exitCode } : {}) }
      );
      return;
    }

    case "file_change_started": {
      const { block } = getOrCreateBlock(session, action.blockKey, "file_change", action.title, action.details);
      block.status = "streaming";
      block.updatedAt = now;
      recordEvent(session, "tool.activity", action.title, { kind: "file_change" });
      return;
    }

    case "file_change_delta": {
      const { block } = getOrCreateBlock(session, action.blockKey, "file_change", "文件变更");
      appendBlockText(session, block, action.text, now);
      session.updatedAt = now;
      notifyWaiters(session);
      return;
    }

    case "file_change_completed": {
      const { block } = getOrCreateBlock(
        session,
        action.blockKey,
        "file_change",
        action.title ?? "文件变更",
        action.details
      );
      if (action.title) block.title = action.title;
      block.status = action.status;
      if (action.diff) {
        replaceBlockText(session, block, action.diff, now);
      } else {
        block.updatedAt = now;
        pushDelta(
          session,
          {
            kind: "block.status",
            turnIndex: block.turnIndex,
            blockId: block.id,
            status: block.status,
            title: block.title,
            meta: block.meta,
            updatedAt: now
          },
          false
        );
      }
      recordEvent(session, "tool.activity", `${block.title} (${action.status})`, {
        kind: "file_change",
        status: action.status
      });
      return;
    }

    case "tool_started": {
      const { block } = getOrCreateBlock(session, action.blockKey, "tool", action.toolName, {
        toolName: action.toolName,
        ...(action.parameters ? { parameters: action.parameters } : {})
      });
      block.status = "streaming";
      block.updatedAt = now;
      recordEvent(session, "tool.activity", `调用工具: ${action.toolName}`, {
        kind: "tool",
        toolName: action.toolName,
        ...(action.parameters ? { parameters: action.parameters } : {})
      });
      return;
    }

    case "tool_completed": {
      const { block } = getOrCreateBlock(session, action.blockKey, "tool", action.toolName ?? "工具调用", {
        ...(action.toolName ? { toolName: action.toolName } : {}),
        ...(action.parameters ? { parameters: action.parameters } : {}),
        ...(action.durationMs !== undefined ? { durationMs: action.durationMs } : {})
      });
      if (action.toolName) block.title = action.toolName;
      block.status = action.status;
      if (action.output) {
        replaceBlockText(session, block, action.output, now);
      } else {
        block.updatedAt = now;
        pushDelta(
          session,
          {
            kind: "block.status",
            turnIndex: block.turnIndex,
            blockId: block.id,
            status: block.status,
            title: block.title,
            meta: block.meta,
            updatedAt: now
          },
          false
        );
      }
      recordEvent(
        session,
        "tool.activity",
        `工具${action.status === "failed" ? "失败" : "完成"}: ${block.title}${action.durationMs !== undefined ? ` (${action.durationMs}ms)` : ""}`,
        { kind: "tool", toolName: block.title, status: action.status }
      );
      return;
    }

    case "intervention": {
      clearInteractiveIdleTimer(session);
      session.pendingInterventions.push(action.intervention);
      session.status = "needs_intervention";
      const turn = ensureCurrentTurn(session);
      turn.status = "needs_intervention";
      const { block } = getOrCreateBlock(
        session,
        `int:${action.intervention.id}`,
        "intervention",
        action.intervention.title,
        {
          interventionId: action.intervention.id,
          kind: action.intervention.kind,
          method: action.intervention.method,
          details: action.intervention.details
        }
      );
      block.status = "pending";
      replaceBlockText(session, block, JSON.stringify(action.intervention.details, null, 2), now);
      pushDelta(
        session,
        { kind: "interventions.set", items: session.pendingInterventions.map((item) => ({ ...item })) },
        true
      );
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
      recordEvent(session, "intervention.requested", action.intervention.title, {
        interventionId: action.intervention.id,
        kind: action.intervention.kind,
        method: action.intervention.method,
        details: action.intervention.details
      });
      emitNotificationHint(
        session,
        "intervention",
        `${ENGINE_CAPABILITIES[session.engine].displayName} 等待确认`,
        action.intervention.title
      );
      onSessionInterventionForPeerRoom(session, action.intervention);
      return;
    }

    case "turn_completed": {
      session.completedTurns += 1;
      const turn = ensureCurrentTurn(session);
      if (action.providerMessageId) turn.providerMessageId = action.providerMessageId;
      if (action.finalText) {
        session.lastAssistantText = truncateText(action.finalText, MAX_ASSISTANT_CHARS);
        const hasAssistantBlock = turn.blocks.some((b) => b.kind === "assistant" && b.text.trim().length > 0);
        if (!hasAssistantBlock) {
          const { block } = getOrCreateBlock(
            session,
            "assistant-final",
            "assistant",
            ENGINE_CAPABILITIES[session.engine].displayName
          );
          block.status = action.status === "failed" ? "failed" : "completed";
          replaceBlockText(session, block, action.finalText, now);
        }
      }
      for (const blk of turn.blocks) {
        if (blk.status === "streaming") {
          blk.status =
            action.status === "failed"
              ? "failed"
              : action.status === "interrupted"
                ? "interrupted"
                : "completed";
          blk.updatedAt = now;
        }
      }
      turn.endedAt = now;
      turn.durationMs = action.durationMs ?? Math.max(0, Date.parse(now) - Date.parse(turn.startedAt));
      if (action.usage) {
        turn.usage = action.usage;
        session.totalUsage = mergeUsage(session.totalUsage, action.usage);
        session.contextUsage = computeContextUsage(session, action.usage, undefined, action.costUsd);
      }
      if (action.costUsd !== undefined) {
        turn.costUsd = action.costUsd;
        session.totalCostUsd = (session.totalCostUsd ?? 0) + action.costUsd;
      }
      turn.status = action.status;

      if (action.turnId && session.activeTurnId === action.turnId) {
        session.activeTurnId = undefined;
      } else if (!action.turnId) {
        session.activeTurnId = undefined;
      }

      if (action.status === "failed") {
        session.lastError = formatCliOperationError(
          session.engine,
          action.errorMessage ?? "External CLI turn failed."
        );
        if (!isTerminalCliStatus(session.status)) {
          session.status = session.mode === "interactive" ? "idle" : "failed";
        }
        if (session.queue.length > 0) {
          session.queuePaused = true;
          pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: true }, true);
        }
        pushDelta(session, { kind: "turn.upsert", turn: projectTurnForWire(session, turn) }, true);
        pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
        recordEvent(session, "turn.failed", session.lastError, {
          ...(action.turnId ? { turnId: action.turnId } : {}),
          ...(action.data ?? {})
        });
        emitNotificationHint(
          session,
          "failed",
          `${ENGINE_CAPABILITIES[session.engine].displayName} 执行失败`,
          session.lastError
        );
      } else if (action.status === "interrupted") {
        if (!isTerminalCliStatus(session.status)) {
          session.status = "idle";
        }
        if (session.queue.length > 0) {
          session.queuePaused = true;
          pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: true }, true);
        }
        pushDelta(session, { kind: "turn.upsert", turn: projectTurnForWire(session, turn) }, true);
        pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
        recordEvent(session, "turn.interrupted", "External CLI turn interrupted.", {
          ...(action.turnId ? { turnId: action.turnId } : {}),
          ...(action.data ?? {})
        });
      } else {
        session.lastError = undefined;
        if (!isTerminalCliStatus(session.status)) {
          session.status = session.pendingInterventions.length > 0 ? "needs_intervention" : "idle";
        }
        pushDelta(session, { kind: "turn.upsert", turn: projectTurnForWire(session, turn) }, true);
        pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
        recordEvent(
          session,
          "turn.completed",
          truncateText(session.lastAssistantText || "Turn completed.", 400),
          {
            ...(action.turnId ? { turnId: action.turnId } : {}),
            ...(action.data ?? {})
          }
        );
        emitNotificationHint(
          session,
          "completed",
          `${ENGINE_CAPABILITIES[session.engine].displayName} 轮次完成`,
          session.lastAssistantText || "已完成本轮任务"
        );
      }
      finalizeTurnCheckpointAsync(session, turn);
      schedulePersist({ sessionId: session.cliSessionId });
      if (action.status === "completed") {
        scheduleQueueDrain(session);
      }
      reconcileInteractiveIdleTimer(session);
      void onSessionTurnCompletedForPeerRoom(session, turn, action.finalText ?? session.lastAssistantText ?? "", action.status);
      return;
    }

    case "notice": {
      const turn = ensureCurrentTurn(session);
      const block: CliTranscriptBlock = {
        id: `blk_${turn.turnIndex}_notice_${randomUUID().slice(0, 6)}`,
        turnIndex: turn.turnIndex,
        kind: "notice",
        status: "completed",
        title: "协议提示",
        text: action.summary,
        ...(action.data ? { meta: action.data } : {}),
        startedAt: now,
        updatedAt: now
      };
      turn.blocks.push(block);
      pushDelta(session, { kind: "block.upsert", turnIndex: turn.turnIndex, block: projectBlockForWire(session, block) }, true);
      recordEvent(session, "protocol.notice", action.summary, action.data);
      return;
    }
  }
}

function handleExternalHostSettled(
  session: SessionRecord,
  reason: string,
  exitCode?: number,
  signal?: string
): void {
  if (session.executionSettled || deletedSessionIds.has(session.cliSessionId) || !sessions.has(session.cliSessionId)) return;
  clearInteractiveIdleTimer(session);
  session.executionSettled = true;
  session.exitCode = exitCode;
  session.signal = signal;
  session.endedAt = new Date().toISOString();
  session.activeTurnId = undefined;
  session.pendingInterventions = [];
  if (!isTerminalCliStatus(session.status)) {
    session.status = exitCode === 0 ? "exited" : reason.includes("stopped") ? "stopped" : "failed";
  }
  const lastTurn = session.turns[session.turns.length - 1];
  if (lastTurn && (lastTurn.status === "running" || lastTurn.status === "needs_intervention")) {
    lastTurn.status =
      session.status === "failed" ? "failed" : session.status === "stopped" ? "interrupted" : "completed";
    lastTurn.endedAt = session.endedAt;
    pushDelta(session, { kind: "turn.upsert", turn: projectTurnForWire(session, lastTurn) }, true);
  }
  if (session.status === "failed" && !session.lastError) {
    session.lastError =
      stripAnsi(session.rawStderrTail).trim().split(/\r?\n/).pop() || reason;
  }
  pushDelta(session, { kind: "interventions.set", items: [] }, true);
  pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
  recordEvent(
    session,
    "process.exited",
    `External ${session.engine} process settled (${session.status}, exitCode=${exitCode ?? "none"}).`,
    {
      status: session.status,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal ? { signal } : {})
    }
  );
  schedulePersist({ sessionId: session.cliSessionId });
  onSessionSettledForPeerRoom(session, reason, exitCode, signal);
}

function consumeBoundedTextLines(
  currentBuffer: string,
  overflowed: boolean,
  chunk: string,
  flushPartial: boolean,
  maxBytes: number
): {
  lines: string[];
  nextBuffer: string;
  nextOverflowed: boolean;
  droppedLines: number;
} {
  const lines: string[] = [];
  let buf = currentBuffer;
  let isOverflowed = overflowed;
  let droppedLines = 0;

  let cursor = 0;
  while (cursor < chunk.length) {
    const nlIdx = chunk.indexOf("\n", cursor);
    if (nlIdx < 0) {
      const rem = chunk.slice(cursor);
      if (!isOverflowed) {
        if (Buffer.byteLength(buf, "utf8") + Buffer.byteLength(rem, "utf8") > maxBytes) {
          buf = "";
          isOverflowed = true;
          droppedLines += 1;
        } else {
          buf += rem;
        }
      }
      cursor = chunk.length;
    } else {
      const segment = chunk.slice(cursor, nlIdx).replace(/\r$/, "");
      cursor = nlIdx + 1;
      if (isOverflowed) {
        isOverflowed = false;
        buf = "";
        continue;
      }
      const totalBytes = Buffer.byteLength(buf, "utf8") + Buffer.byteLength(segment, "utf8");
      if (totalBytes > maxBytes) {
        buf = "";
        droppedLines += 1;
        continue;
      }
      lines.push(buf + segment);
      buf = "";
    }
  }

  if (flushPartial) {
    if (!isOverflowed && buf.length > 0) {
      if (Buffer.byteLength(buf, "utf8") <= maxBytes) {
        lines.push(buf.replace(/\r$/, ""));
      } else {
        droppedLines += 1;
      }
    }
    buf = "";
    isOverflowed = false;
  }

  return { lines, nextBuffer: buf, nextOverflowed: isOverflowed, droppedLines };
}

function processStdoutLines(session: SessionRecord, chunk: string, flushPartial = false): void {
  if (chunk) {
    session.rawStdoutTail = appendTail(session.rawStdoutTail, chunk);
  }
  const maxBytes = effectiveMaxLineBufferBytes();
  const consumed = consumeBoundedTextLines(
    session.stdoutLineBuffer,
    Boolean(session.stdoutLineOverflowed),
    chunk,
    flushPartial,
    maxBytes
  );
  session.stdoutLineBuffer = consumed.nextBuffer;
  session.stdoutLineOverflowed = consumed.nextOverflowed;
  if (consumed.droppedLines > 0) {
    session.truncatedLog = true;
    const notice = `Dropped ${consumed.droppedLines} oversized stdout line(s) exceeding ${maxBytes} bytes limit.`;
    session.rawStderrTail = appendTail(session.rawStderrTail, `${notice}\n`);
    recordEvent(session, "process.truncated", notice, { stream: "stdout", maxBytes, droppedLines: consumed.droppedLines });
  }
  const makeInterventionId = () => `int_${randomUUID().slice(0, 12)}`;
  for (const line of consumed.lines) {
    if (!line.trim()) continue;
    const nowIso = new Date().toISOString();
    const actions =
      session.engine === "codex"
        ? parseCodexStdoutLine(line, nowIso, makeInterventionId)
        : session.engine === "claude"
          ? parseClaudeStdoutLine(line, nowIso, makeInterventionId)
          : session.engine === "antigravity"
            ? parseAntigravityStdoutLine(line, nowIso, makeInterventionId)
            : session.engine === "opencode"
              ? parseOpencodeRunStdoutLine(line)
              : session.engine === "qwen"
                ? parseQwenStdoutLine(line)
                : parseGeminiStdoutLine(line);
    for (const action of actions) {
      applyParsedAction(session, action);
    }
  }
}

function processStderrLines(session: SessionRecord, chunk: string, flushPartial = false): void {
  const cleanedChunk = chunk ? stripAnsi(chunk) : "";
  if (cleanedChunk) {
    session.updatedAt = new Date().toISOString();
    session.rawStderrTail = appendTail(session.rawStderrTail, cleanedChunk);
  }
  const maxBytes = effectiveMaxLineBufferBytes();
  const consumed = consumeBoundedTextLines(
    session.stderrLineBuffer,
    Boolean(session.stderrLineOverflowed),
    cleanedChunk,
    flushPartial,
    maxBytes
  );
  session.stderrLineBuffer = consumed.nextBuffer;
  session.stderrLineOverflowed = consumed.nextOverflowed;
  if (consumed.droppedLines > 0) {
    session.truncatedLog = true;
    const notice = `Dropped ${consumed.droppedLines} oversized stderr line(s) exceeding ${maxBytes} bytes limit.`;
    session.rawStderrTail = appendTail(session.rawStderrTail, `${notice}\n`);
    recordEvent(session, "process.truncated", notice, { stream: "stderr", maxBytes, droppedLines: consumed.droppedLines });
  }
  for (const line of consumed.lines) {
    const trimmed = stripAnsi(line).trim();
    if (!trimmed) continue;
    recordEvent(session, "process.stderr", truncateText(trimmed, 600), undefined, {
      emitImmediate: false,
      updateActivity: false
    });
    if (session.turns.length === 0) {
      continue;
    }
    const { block } = getOrCreateBlock(session, "stderr", "stderr", "运行诊断日志 (stderr)");
    const prevLineCount = typeof block.meta?.lineCount === "number" ? block.meta.lineCount : 0;
    const prevAllDiagnostic = prevLineCount === 0 ? true : block.meta?.diagnostic !== false;
    const nextAllDiagnostic = prevAllDiagnostic && isDiagnosticTracingStderrLine(trimmed);
    const nextLineCount = prevLineCount + 1;
    block.status = "completed";
    block.title = nextAllDiagnostic ? "运行诊断日志 (stderr)" : "标准错误输出 (stderr)";
    block.meta = {
      ...(block.meta ?? {}),
      diagnostic: nextAllDiagnostic,
      lineCount: nextLineCount
    };
    const now = new Date().toISOString();
    appendBlockText(session, block, `${trimmed}\n`, now);
    pushDelta(
      session,
      {
        kind: "block.status",
        turnIndex: block.turnIndex,
        blockId: block.id,
        status: "completed",
        title: block.title,
        meta: block.meta,
        updatedAt: now
      },
      false
    );
  }
}

function startBackgroundReader(session: SessionRecord, boundProcessId: string): void {
  const ctx = lifecycleContext;
  if (!ctx) return;
  session.readerActive = true;
  void (async () => {
    let cursor = { stdoutOffset: 0, stderrOffset: 0 };
    let prevHadMore = false;
    let consecutiveReadErrors = 0;
    try {
      while (!ctx.signal.aborted && session.processId === boundProcessId) {
        const prevCursor = cursor;
        let page;
        try {
          page = await ctx.process.read(boundProcessId, {
            cursor,
            maxBytes: READ_PAGE_MAX_BYTES,
            timeoutMs: prevHadMore ? 0 : 250
          });
          consecutiveReadErrors = 0;
        } catch (readError) {
          if (
            ctx.signal.aborted ||
            session.processId !== boundProcessId ||
            isFatalProcessReadError(readError) ||
            consecutiveReadErrors >= TRANSIENT_READ_RETRY_BACKOFF_MS.length
          ) {
            throw readError;
          }
          const delayMs = TRANSIENT_READ_RETRY_BACKOFF_MS[consecutiveReadErrors] ?? 2_000;
          consecutiveReadErrors += 1;
          const waited = await waitForRetryBackoff(delayMs, ctx.signal);
          if (!waited || session.processId !== boundProcessId) return;
          continue;
        }
        cursor = page.cursor;
        prevHadMore = Boolean(page.more);

        const stdoutBytesRead = page.stdout ? Buffer.byteLength(page.stdout, "utf8") : 0;
        const stderrBytesRead = page.stderr ? Buffer.byteLength(page.stderr, "utf8") : 0;
        const stdoutDropped = cursor.stdoutOffset > prevCursor.stdoutOffset + stdoutBytesRead + 4;
        const stderrDropped = cursor.stderrOffset > prevCursor.stderrOffset + stderrBytesRead + 4;

        let stdoutChunk = page.stdout ?? "";
        let stderrChunk = page.stderr ?? "";

        if (stdoutDropped || stderrDropped) {
          if (!session.truncatedLog) {
            session.truncatedLog = true;
            recordEvent(
              session,
              "process.truncated",
              "Rolling log window compacted older bytes before reader caught up; live tail continues.",
              { cursor, stdoutDropped, stderrDropped }
            );
          }
          if (stdoutDropped) {
            session.stdoutLineBuffer = "";
            session.stdoutLineOverflowed = false;
            const nl = stdoutChunk.indexOf("\n");
            stdoutChunk = nl >= 0 ? stdoutChunk.slice(nl + 1) : "";
          }
          if (stderrDropped) {
            session.stderrLineBuffer = "";
            session.stderrLineOverflowed = false;
            const nl = stderrChunk.indexOf("\n");
            stderrChunk = nl >= 0 ? stderrChunk.slice(nl + 1) : "";
          }
        }
        if (stdoutChunk) processStdoutLines(session, stdoutChunk, false);
        if (stderrChunk) processStderrLines(session, stderrChunk, false);

        if (page.exited || page.executionSettled) {
          if (page.more) continue;
          processStdoutLines(session, "", true);
          processStderrLines(session, "", true);
          if (session.processId === boundProcessId) {
            handleExternalHostSettled(
              session,
              page.state === "terminated"
                ? "process stopped"
                : `External CLI exited with code ${page.exitCode ?? "non-zero"}`,
              page.exitCode,
              page.signal
            );
          }
          break;
        }
      }
    } catch (error) {
      if (session.processId === boundProcessId && !ctx.signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        session.lastError = message;
        recordEvent(session, "protocol.notice", `Background reader stopped: ${message}`);
      }
    } finally {
      if (session.processId === boundProcessId) {
        session.readerActive = false;
        notifyWaiters(session);
      }
    }
  })();
}

// ============================================================================
// Engine Launch Orchestration (Shared Codex, Claude Agent SDK, Universal ACP, Agy)
// ============================================================================

async function stopExistingAdapter(
  session: SessionRecord,
  processClient: PluginServiceContext["process"]
): Promise<{ executionSettled: boolean; error?: string }> {
  clearInteractiveIdleTimer(session);
  const hadManagedAdapter = Boolean(session.codexHost || session.claudeSession || session.acpSession);
  let allSettled = true;
  const errors: string[] = [];

  if (session.codexHost) {
    const host = session.codexHost;
    if (session.externalSessionId) {
      host.detachThread(session.externalSessionId);
    }
    try {
      const res = await codexPool.stopHostIfIdle(host, processClient);
      if (!res.executionSettled) {
        allSettled = false;
        errors.push(res.error ?? "Shared Codex host stop did not confirm execution settlement.");
      } else {
        session.codexHost = undefined;
      }
    } catch (err) {
      allSettled = false;
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (session.claudeSession) {
    try {
      const res = await session.claudeSession.stop(processClient);
      if (!res.executionSettled) {
        allSettled = false;
        errors.push(res.error ?? "Claude SDK session stop did not confirm execution settlement.");
      } else {
        session.claudeSession = undefined;
      }
    } catch (err) {
      allSettled = false;
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (session.acpSession) {
    try {
      const res = await session.acpSession.stop(processClient);
      if (!res.executionSettled) {
        allSettled = false;
        errors.push(res.error ?? "ACP session stop did not confirm execution settlement.");
      } else {
        session.acpSession = undefined;
      }
    } catch (err) {
      allSettled = false;
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (!hadManagedAdapter && session.processId && !session.executionSettled) {
    try {
      const snap = await processClient.stop(session.processId);
      if (snap.executionSettled !== true) {
        allSettled = false;
        errors.push(`Process ${session.processId} stop did not confirm execution settlement (state=${snap.state}).`);
      }
    } catch (err) {
      allSettled = false;
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (allSettled) {
    session.executionSettled = true;
    return { executionSettled: true };
  }
  session.executionSettled = false;
  return { executionSettled: false, error: errors.join("; ") };
}

function buildEffectivePromptWithHandoff(session: SessionRecord, prompt: string): string {
  if (!session.pendingHandoffPrefix) return prompt;
  const prefix = session.pendingHandoffPrefix;
  session.pendingHandoffPrefix = undefined;
  return `${prefix}\n\n---\n\n[User Request]\n${prompt}`;
}

async function launchEngineProcess(
  session: SessionRecord,
  callContext: PluginServiceContext,
  options: {
    prompt?: string;
    resumeSessionId?: string;
    resumeSessionAt?: string;
    forkSession?: boolean;
    forkFromSessionId?: string;
    turnTrigger: CliTranscriptTurn["trigger"];
    clientMsgId?: string;
    attachments?: CliAttachmentRef[];
  }
): Promise<void> {
  const displayPrompt = options.prompt?.trim() ?? "";
  const effectivePrompt = displayPrompt ? buildEffectivePromptWithHandoff(session, displayPrompt) : "";
  const resolvedCwd = path.resolve(session.executionWorkspace, session.cwdRelative);

  const stopRes = await stopExistingAdapter(session, callContext.process);
  if (!stopRes.executionSettled) {
    throw new Error(
      `Previous ${session.engine} process is still unsettled pending settlement (${stopRes.error ?? "unconfirmed exit"}); confirm exit before relaunching.`
    );
  }

  session.executionSettled = false;
  session.truncatedLog = false;
  session.lastError = undefined;
  session.endedAt = undefined;
  session.exitCode = undefined;
  session.signal = undefined;
  session.stdoutLineBuffer = "";
  session.stderrLineBuffer = "";
  session.stdoutLineOverflowed = false;
  session.stderrLineOverflowed = false;
  session.status = "starting";

  const createdTurn = displayPrompt
    ? startTranscriptTurn(session, options.turnTrigger, displayPrompt, {
        ...(options.clientMsgId ? { clientMsgId: options.clientMsgId } : {}),
        ...(options.attachments ? { attachments: options.attachments } : {})
      })
    : undefined;

  if (createdTurn) {
    await Promise.race([
      captureTurnBeforeCheckpoint(session, createdTurn, callContext),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000))
    ]);
  }

  let dispatchedToExternalAgent = false;
  let acquiredCodexHost: CodexSharedHost | undefined;
  try {
    // 1. Codex interactive via single shared multi-thread `CodexSharedHost`
    if (session.engine === "codex" && session.mode === "interactive") {
      const codexLaunchExtraArgs =
        session.peerMcpRuntime?.bridgeUrl &&
        session.peerMcpRuntime.token &&
        session.peerMcpRuntime.shimPath &&
        session.peerMcpRuntime.nodeExecPath
          ? [
              ...session.extraArgs,
              ...buildCodexPeerMcpArgs({
                nodeExecPath: session.peerMcpRuntime.nodeExecPath,
                shimPath: session.peerMcpRuntime.shimPath,
                bridgeUrl: session.peerMcpRuntime.bridgeUrl,
                token: session.peerMcpRuntime.token
              })
            ]
          : session.extraArgs;
      const host = await codexPool.acquireHost(
        session.executionWorkspace,
        session.cwdRelative,
        codexLaunchExtraArgs,
        callContext.process,
        session.customEnv
      );
      acquiredCodexHost = host;
      await host.ensureReady(callContext);
      session.codexHost = host;
      session.processId = host.processId;

      const started = await host.startOrResumeThread(callContext, {
        resolvedCwd,
        permissionMode: session.permissionMode,
        ...(session.approvalPolicy ? { approvalPolicyOverride: session.approvalPolicy } : {}),
        ...(session.sandbox ? { sandboxOverride: session.sandbox } : {}),
        ...(session.model ? { model: session.model } : {}),
        ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {})
      });
      session.externalSessionId = started.threadId;
      if (started.model) {
        if (!session.model) session.model = started.model;
        recordObservedModel("codex", started.model);
      }
      if (started.reasoningEffort && !session.reasoningEffort) {
        session.reasoningEffort = started.reasoningEffort;
      }

      host.attachThread(started.threadId, {
        onActions: (actions, rawLine) => {
          if (rawLine) session.rawStdoutTail = appendTail(session.rawStdoutTail, `${rawLine}\n`);
          for (const action of actions) applyParsedAction(session, action);
        },
        onStderr: (chunk) => processStderrLines(session, chunk, false),
        onHostRetired: (reason, exitCode, signal) => {
          if (session.codexHost === host) {
            session.codexHost = undefined;
            handleExternalHostSettled(session, reason, exitCode, signal);
          }
        }
      });

      if (!effectivePrompt) {
        session.status = "idle";
        session.lastActivitySummary = "Codex 会话已就绪，请在下方输入第一条指令";
        pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
        recordEvent(
          session,
          options.resumeSessionId ? "session.resumed" : "session.started",
          `Codex app-server ready (thread=${started.threadId}, shared pid=${host.processId}).`,
          { threadId: started.threadId, cwd: resolvedCwd, sharedHost: true }
        );
        schedulePersist({ sessionId: session.cliSessionId });
        reconcileInteractiveIdleTimer(session);
        return;
      }

      const turnsBefore = session.completedTurns;
      session.status = "running";
      session.currentTurnAssistantText = "";
      dispatchedToExternalAgent = true;
      const turnRes = await host.startTurn(callContext, {
        threadId: started.threadId,
        text: effectivePrompt,
        resolvedCwd,
        permissionMode: session.permissionMode,
        interactionMode: session.interactionMode,
        ...(session.approvalPolicy ? { approvalPolicyOverride: session.approvalPolicy } : {}),
        ...(session.model ? { model: session.model } : {}),
        ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
        serviceTier: session.serviceTier,
        ...(options.attachments ? { attachments: options.attachments } : {})
      });
      if (turnRes.turnId && session.completedTurns === turnsBefore && !isTerminalCliStatus(session.status)) {
        session.activeTurnId = turnRes.turnId;
        if (createdTurn && !createdTurn.turnId) createdTurn.turnId = turnRes.turnId;
      }
      recordEvent(
        session,
        options.resumeSessionId ? "session.resumed" : "session.started",
        `Codex app-server ${options.resumeSessionId ? "resumed" : "started"} (thread=${started.threadId}).`,
        { threadId: started.threadId, ...(turnRes.turnId ? { turnId: turnRes.turnId } : {}), cwd: resolvedCwd }
      );
      schedulePersist({ sessionId: session.cliSessionId });
      return;
    }

    // 2. Claude Code interactive via `@anthropic-ai/claude-agent-sdk` + `BrokeredClaudeProcess`
    if (session.engine === "claude" && session.mode === "interactive") {
      let resolvePid!: (pid: string) => void;
      const pidReady = new Promise<string>((resolve) => {
        resolvePid = resolve;
      });
      const claudeSession = new ClaudeSdkSession(
        () => lifecycleContext,
        {
          onProcessId: (pid) => {
            session.processId = pid;
            resolvePid(pid);
          },
          onActions: (actions) => {
            for (const action of actions) applyParsedAction(session, action);
          },
          onStderr: (chunk) => processStderrLines(session, chunk, false),
          onSlashCommands: (cmds) => {
            providerSlashCommands.set("claude", cmds);
            const cached = modelCatalogCache.get("claude");
            if (cached) {
              cached.catalog = { ...cached.catalog, slashCommands: cmds };
              const snap = cachedEngineSnapshot.claude;
              if (snap) snap.modelCatalog = cached.catalog;
            }
            void lifecycleContext?.events
              .emit("engines.updated", toStrictJsonValue({ engines: cachedEngineSnapshot }))
              .catch(() => undefined);
          },
          onExit: (exitCode, signal) => {
            if (session.claudeSession === claudeSession) {
              session.claudeSession = undefined;
              handleExternalHostSettled(
                session,
                `Claude SDK process exited (exitCode=${exitCode ?? "none"})`,
                exitCode,
                signal
              );
            }
          }
        },
        {
          cwdRelative: session.cwdRelative,
          resolvedCwd,
          ...(session.model ? { model: session.model } : {}),
          ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
          permissionMode: session.permissionMode,
          interactionMode: session.interactionMode,
          ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
          ...(options.resumeSessionAt ? { resumeSessionAt: options.resumeSessionAt } : {}),
          ...(options.forkSession ? { forkSession: true } : {}),
          extraArgs: session.extraArgs,
          ...(session.customEnv ? { customEnv: session.customEnv } : {}),
          ...(session.peerMcpRuntime?.inProcessClaude
            ? {
                peerToolDispatcher: (toolName: string, args: Record<string, unknown>, signal?: AbortSignal) =>
                  dispatchPeerMcpTool(session.cliSessionId, toolName, args, signal, lifecycleContext ?? callContext)
              }
            : {})
        }
      );

      session.claudeSession = claudeSession;
      dispatchedToExternalAgent = true;
      claudeSession.start(callContext);

      await Promise.race([
        pidReady,
        new Promise<string>((resolve) => setTimeout(() => resolve(session.processId), 4_000))
      ]);

      if (effectivePrompt) {
        session.status = "running";
        claudeSession.sendUserMessage(effectivePrompt, {
          ...(options.attachments ? { attachments: options.attachments } : {})
        });
      } else {
        session.status = "idle";
        session.lastActivitySummary = "Claude Code SDK 会话已就绪，请在下方输入第一条指令";
      }
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
      recordEvent(
        session,
        options.resumeSessionId ? "session.resumed" : "session.started",
        `Claude Agent SDK ${options.resumeSessionId ? "resumed" : effectivePrompt ? "started" : "ready"}.`,
        {
          ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
          cwdRelative: session.cwdRelative
        }
      );
      schedulePersist({ sessionId: session.cliSessionId });
      if (session.status === "idle") reconcileInteractiveIdleTimer(session);
      return;
    }

    // 3. Universal ACP v1/v2 engines (gemini, opencode, kiro, goose, acp)
    if (isAcpEngine(session.engine) && session.mode === "interactive") {
      const acpSession = new UniversalAcpSession(
        session.engine,
        () => lifecycleContext,
        {
          onActions: (actions, rawLine) => {
            if (rawLine) session.rawStdoutTail = appendTail(session.rawStdoutTail, `${rawLine}\n`);
            for (const action of actions) applyParsedAction(session, action);
          },
          onStderr: (chunk) => processStderrLines(session, chunk, false),
          onConfigUpdated: (info) => {
            if (info.slashCommands?.length) {
              providerSlashCommands.set(session.engine, info.slashCommands);
            }
            if (info.models?.length) {
              const existing = modelCatalogCache.get(session.engine);
              const catalog: CliEngineModelCatalog = {
                engine: session.engine,
                source: "live_acp",
                fetchedAt: new Date().toISOString(),
                ...(info.models.find((m) => m.isDefault)?.id ? { defaultModel: info.models.find((m) => m.isDefault)!.id } : {}),
                supportsMidSessionSwitch: ENGINE_CAPABILITIES[session.engine].midSessionModelSwitch,
                supportsReasoningEffort: ENGINE_CAPABILITIES[session.engine].supportsReasoningEffort,
                models: mergeObservedModels(session.engine, info.models),
                ...(info.slashCommands?.length ? { slashCommands: info.slashCommands } : {})
              };
              modelCatalogCache.set(session.engine, {
                expiresAt: Date.now() + MODEL_CATALOG_TTL_MS,
                catalog
              });
              const snap = cachedEngineSnapshot[session.engine];
              if (snap) snap.modelCatalog = catalog;
              else if (existing) existing.catalog = catalog;
              void lifecycleContext?.events
                .emit("engines.updated", toStrictJsonValue({ engines: cachedEngineSnapshot }))
                .catch(() => undefined);
            }
          },
          onExit: (exitCode, signal) => {
            if (session.acpSession === acpSession) {
              session.acpSession = undefined;
              handleExternalHostSettled(
                session,
                `${ENGINE_CAPABILITIES[session.engine].displayName} ACP exited (exitCode=${exitCode ?? "none"})`,
                exitCode,
                signal
              );
            }
          }
        },
        {
          cwdRelative: session.cwdRelative,
          resolvedCwd,
          ...(session.customExecutableId ? { executableId: session.customExecutableId } : {}),
          ...(session.customEnv ? { customEnv: session.customEnv } : {}),
          ...(session.model ? { model: session.model } : {}),
          ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
          permissionMode: session.permissionMode,
          extraArgs: session.extraArgs,
          ...(session.peerMcpRuntime?.bridgeUrl &&
          session.peerMcpRuntime.token &&
          session.peerMcpRuntime.shimPath &&
          session.peerMcpRuntime.nodeExecPath
            ? {
                mcpServers: [
                  buildAcpPeerMcpServerSpec({
                    nodeExecPath: session.peerMcpRuntime.nodeExecPath,
                    shimPath: session.peerMcpRuntime.shimPath,
                    bridgeUrl: session.peerMcpRuntime.bridgeUrl,
                    token: session.peerMcpRuntime.token
                  })
                ]
              }
            : {}),
          promptIdleTimeoutMs: runtimeSettings.acpSilenceTimeoutMs
        }
      );

      let acpStarted = false;
      const startAcp = async (acpFlagOverride?: string) => {
        const res = await acpSession.start(callContext, {
          ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
          ...(options.forkFromSessionId ? { forkFromSessionId: options.forkFromSessionId } : {}),
          ...(acpFlagOverride ? { acpFlagOverride } : {})
        });
        acpStarted = true;
        session.acpSession = acpSession;
        session.processId = acpSession.processId;
        session.externalSessionId = res.externalSessionId;
        if (res.models?.length) {
          const catalog: CliEngineModelCatalog = {
            engine: session.engine,
            source: "live_acp",
            fetchedAt: new Date().toISOString(),
            supportsMidSessionSwitch: ENGINE_CAPABILITIES[session.engine].midSessionModelSwitch,
            supportsReasoningEffort: ENGINE_CAPABILITIES[session.engine].supportsReasoningEffort,
            models: mergeObservedModels(session.engine, res.models)
          };
          modelCatalogCache.set(session.engine, { expiresAt: Date.now() + MODEL_CATALOG_TTL_MS, catalog });
        }
        if (effectivePrompt) {
          session.status = "running";
          dispatchedToExternalAgent = true;
          await acpSession.sendPrompt(callContext, effectivePrompt, options.attachments);
        } else {
          session.status = "idle";
          session.lastActivitySummary = `${ENGINE_CAPABILITIES[session.engine].displayName} ACP 会话已就绪`;
        }
        pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
        recordEvent(
          session,
          options.resumeSessionId ? "session.resumed" : "session.started",
          `${ENGINE_CAPABILITIES[session.engine].displayName} ACP v${acpSession.protocolVersion} ready (${res.externalSessionId}).`,
          { externalSessionId: res.externalSessionId, protocolVersion: acpSession.protocolVersion }
        );
        schedulePersist({ sessionId: session.cliSessionId });
        if (session.status === "idle") reconcileInteractiveIdleTimer(session);
      };

      try {
        await startAcp();
        return;
      } catch (acpError) {
        await acpSession.stop(callContext.process).catch(() => undefined);
        // Older Qwen Code CLI builds exposed `--experimental-acp` before `--acp`.
        if (!acpStarted && session.engine === "qwen") {
          const retryAcp = new UniversalAcpSession(
            session.engine,
            () => lifecycleContext,
            {
              onActions: (actions, rawLine) => {
                if (rawLine) session.rawStdoutTail = appendTail(session.rawStdoutTail, `${rawLine}\n`);
                for (const action of actions) applyParsedAction(session, action);
              },
              onStderr: (chunk) => processStderrLines(session, chunk, false),
              onExit: (exitCode, signal) => {
                if (session.acpSession === retryAcp) {
                  session.acpSession = undefined;
                  handleExternalHostSettled(
                    session,
                    `${ENGINE_CAPABILITIES[session.engine].displayName} ACP exited (exitCode=${exitCode ?? "none"})`,
                    exitCode,
                    signal
                  );
                }
              }
            },
            {
              cwdRelative: session.cwdRelative,
              resolvedCwd,
              ...(session.model ? { model: session.model } : {}),
              permissionMode: session.permissionMode,
              extraArgs: session.extraArgs,
              ...(session.peerMcpRuntime?.bridgeUrl &&
              session.peerMcpRuntime.token &&
              session.peerMcpRuntime.shimPath &&
              session.peerMcpRuntime.nodeExecPath
                ? {
                    mcpServers: [
                      buildAcpPeerMcpServerSpec({
                        nodeExecPath: session.peerMcpRuntime.nodeExecPath,
                        shimPath: session.peerMcpRuntime.shimPath,
                        bridgeUrl: session.peerMcpRuntime.bridgeUrl,
                        token: session.peerMcpRuntime.token
                      })
                    ]
                  }
                : {}),
              promptIdleTimeoutMs: runtimeSettings.acpSilenceTimeoutMs
            }
          );
          try {
            const res = await retryAcp.start(callContext, {
              ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
              acpFlagOverride: "--experimental-acp"
            });
            acpStarted = true;
            session.acpSession = retryAcp;
            session.processId = retryAcp.processId;
            session.externalSessionId = res.externalSessionId;
            if (effectivePrompt) {
              session.status = "running";
              dispatchedToExternalAgent = true;
              await retryAcp.sendPrompt(callContext, effectivePrompt, options.attachments);
            } else {
              session.status = "idle";
              session.lastActivitySummary = `${ENGINE_CAPABILITIES[session.engine].displayName} ACP 会话已就绪`;
            }
            pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
            schedulePersist({ sessionId: session.cliSessionId });
            if (session.status === "idle") reconcileInteractiveIdleTimer(session);
            return;
          } catch {
            await retryAcp.stop(callContext.process).catch(() => undefined);
          }
        }
        // Graceful fallback to headless stream-json / run --format json for Gemini, Qwen, and OpenCode.
        const supportsHeadlessFallback =
          session.engine === "gemini" || session.engine === "qwen" || session.engine === "opencode";
        if (!supportsHeadlessFallback || !effectivePrompt) {
          throw acpError;
        }
        if (acpStarted) throw acpError;
      }
    }

    // 4. Antigravity interactive + oneshot/fallback (Codex exec / Claude print / OpenCode run / Qwen / Gemini stream-json)
    const args =
      session.engine === "codex"
        ? buildCodexSpawnArgs("oneshot", {
            prompt: effectivePrompt,
            ...(session.model ? { model: session.model } : {}),
            ...(session.sandbox ? { sandbox: session.sandbox } : {}),
            permissionMode: session.permissionMode,
            extraArgs:
              session.peerMcpRuntime?.bridgeUrl &&
              session.peerMcpRuntime.token &&
              session.peerMcpRuntime.shimPath &&
              session.peerMcpRuntime.nodeExecPath
                ? [
                    ...session.extraArgs,
                    ...buildCodexPeerMcpArgs({
                      nodeExecPath: session.peerMcpRuntime.nodeExecPath,
                      shimPath: session.peerMcpRuntime.shimPath,
                      bridgeUrl: session.peerMcpRuntime.bridgeUrl,
                      token: session.peerMcpRuntime.token
                    })
                  ]
                : session.extraArgs
          })
        : session.engine === "claude"
          ? buildClaudeSpawnArgs("oneshot", {
              ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
              ...(session.model ? { model: session.model } : {}),
              ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
              approvalPolicy:
                session.approvalPolicy ?? mapPermissionModeToClaudeMode(session.permissionMode, session.interactionMode),
              ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
              ...(session.peerMcpRuntime?.bridgeUrl &&
              session.peerMcpRuntime.token &&
              session.peerMcpRuntime.shimPath &&
              session.peerMcpRuntime.nodeExecPath
                ? {
                    mcpConfigJson: buildClaudePeerMcpConfigJson({
                      nodeExecPath: session.peerMcpRuntime.nodeExecPath,
                      shimPath: session.peerMcpRuntime.shimPath,
                      bridgeUrl: session.peerMcpRuntime.bridgeUrl,
                      token: session.peerMcpRuntime.token
                    })
                  }
                : {}),
              extraArgs: session.extraArgs
            })
          : session.engine === "antigravity"
            ? buildAntigravitySpawnArgs(session.mode, {
                ...(effectivePrompt ? { prompt: effectivePrompt } : {}),
                ...(session.model ? { model: session.model } : {}),
                ...(session.approvalPolicy ? { approvalPolicy: session.approvalPolicy } : {}),
                permissionMode: session.permissionMode,
                interactionMode: session.interactionMode,
                ...(session.sandbox ? { sandbox: session.sandbox } : {}),
                ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
                extraArgs: session.extraArgs
              })
            : session.engine === "opencode"
              ? buildOpencodeRunSpawnArgs({
                  prompt: effectivePrompt,
                  ...(session.model ? { model: session.model } : {}),
                  ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
                  extraArgs: session.extraArgs
                })
              : session.engine === "qwen"
                ? buildQwenSpawnArgs({
                    prompt: effectivePrompt,
                    ...(session.model ? { model: session.model } : {}),
                    ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
                    permissionMode: session.permissionMode,
                    extraArgs: session.extraArgs
                  })
                : buildGeminiSpawnArgs({
                    prompt: effectivePrompt,
                    ...(session.model ? { model: session.model } : {}),
                    permissionMode: session.permissionMode,
                    extraArgs: session.extraArgs
                  });

    dispatchedToExternalAgent = true;
    const spawned = await callContext.process.spawn(session.engine, args, {
      requestKey: `cli-${session.cliSessionId}-${randomUUID().slice(0, 8)}`,
      cwd: { kind: "workspace-directory", path: session.cwdRelative },
      env: { ...NO_COLOR_ENV, ...(session.customEnv ?? {}) },
      maxOutputBytes: ROLLING_LOG_WINDOW_BYTES,
      outputPolicy: "rolling"
    });

    session.processId = spawned.processId;
    if (session.engine === "antigravity") {
      session.antigravitySpawnFlags = {
        ...(session.model ? { model: session.model } : {}),
        permissionMode: session.permissionMode,
        interactionMode: session.interactionMode
      };
    }
    startBackgroundReader(session, spawned.processId);

    if (session.engine === "antigravity" && session.mode === "interactive") {
      if (effectivePrompt) {
        const attachmentNotes = (options.attachments ?? [])
          .map((a) => `[Attached file: ${a.fileName} -> ${a.path}]`)
          .join("\n");
        const modePrefix = session.interactionMode === "plan" ? "[Plan Mode: Propose a detailed implementation plan before making edits.]\n\n" : "";
        const finalText = [attachmentNotes, modePrefix + effectivePrompt].filter(Boolean).join("\n\n");
        session.status = "running";
        await writeSessionStdin(session, callContext.process, buildAntigravityUserFrame(finalText));
      } else {
        session.status = "idle";
        session.lastActivitySummary = "Antigravity CLI 会话已就绪，请在下方输入第一条指令";
      }
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
      recordEvent(
        session,
        options.resumeSessionId ? "session.resumed" : "session.started",
        `Antigravity CLI (agy) ${options.resumeSessionId ? "resumed" : effectivePrompt ? "started" : "ready"}.`,
        {
          ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
          cwdRelative: session.cwdRelative
        }
      );
      schedulePersist({ sessionId: session.cliSessionId });
      if (session.status === "idle") reconcileInteractiveIdleTimer(session);
      return;
    }

    session.status = "running";
    pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
    recordEvent(session, "session.started", `${session.engine} ${session.mode} process started.`, {
      processId: spawned.processId,
      cwdRelative: session.cwdRelative
    });
    schedulePersist({ sessionId: session.cliSessionId });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const friendly = formatCliOperationError(session.engine, rawMessage);
    const failedAt = new Date().toISOString();
    session.status = "failed";
    session.endedAt = failedAt;
    session.activeTurnId = undefined;
    session.pendingInterventions = [];
    session.lastError = friendly;
    session.lastActivitySummary = truncateText(`启动/恢复失败: ${friendly}`, 180);
    if (createdTurn && (createdTurn.status === "running" || createdTurn.status === "needs_intervention")) {
      createdTurn.status = "failed";
      createdTurn.endedAt = failedAt;
      createdTurn.durationMs = Math.max(0, Date.parse(failedAt) - Date.parse(createdTurn.startedAt));
      createdTurn.blocks.push({
        id: `blk_${createdTurn.turnIndex}_err_${randomUUID().slice(0, 6)}`,
        turnIndex: createdTurn.turnIndex,
        kind: "notice",
        status: "failed",
        title: options.resumeSessionId ? "恢复会话失败" : "启动会话失败",
        text: friendly,
        startedAt: failedAt,
        updatedAt: failedAt
      });
      pushDelta(session, { kind: "turn.upsert", turn: projectTurnForWire(session, createdTurn) }, true);
    }
    const cleanupStop = await stopExistingAdapter(session, callContext.process).catch((stopErr) => ({
      executionSettled: false,
      error: stopErr instanceof Error ? stopErr.message : String(stopErr)
    }));
    const codexUnconfirmed = Boolean(acquiredCodexHost && acquiredCodexHost.isSpawnUnconfirmed);
    if (!dispatchedToExternalAgent && !codexUnconfirmed && cleanupStop.executionSettled) {
      session.executionSettled = true;
    } else if (codexUnconfirmed || !cleanupStop.executionSettled) {
      session.executionSettled = false;
    }
    pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
    schedulePersist({ sessionId: session.cliSessionId });
    if (!dispatchedToExternalAgent && !codexUnconfirmed) {
      throw new ExternalCliPreDispatchError(friendly);
    }
    throw new Error(friendly);
  }
}

function promoteHistorySession(record: CliPersistedSessionRecord): SessionRecord {
  const sanitizedTurns = sanitizePersistedTurns(record.turns);
  const coldHistory = cloneColdHistory(record.coldHistory ?? createEmptyColdHistory(sanitizedTurns));
  const recoverable = isUnsettledRecoverablePersistedRecord(record);
  const coldTurnCount = coldHistory.coldPages.reduce((sum, p) => sum + p.turnCount, 0);
  const session: SessionRecord = {
    cliSessionId: record.cliSessionId,
    engine: record.engine,
    mode: record.mode,
    status: recoverable
      ? record.status
      : isTerminalCliStatus(record.status)
        ? record.status
        : "exited",
    ...(record.label ? { label: record.label } : {}),
    processId: recoverable ? (record.processId ?? "") : "",
    executionWorkspace: record.executionWorkspace,
    cwdRelative: record.cwdRelative,
    isWorktree: record.isWorktree,
    ...(record.ownerSessionId ? { ownerSessionId: record.ownerSessionId } : {}),
    ...(record.ownerRunId ? { ownerRunId: record.ownerRunId } : {}),
    ...(record.ownerAgentId ? { ownerAgentId: record.ownerAgentId } : {}),
    ...(record.externalSessionId ? { externalSessionId: record.externalSessionId } : {}),
    ...(recoverable && record.activeTurnId ? { activeTurnId: record.activeTurnId } : {}),
    ...(record.model ? { model: record.model } : {}),
    ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
    ...(record.approvalPolicy ? { approvalPolicy: record.approvalPolicy } : {}),
    permissionMode: record.permissionMode ?? mapApprovalPolicyToPermissionMode(record.approvalPolicy),
    interactionMode: record.interactionMode ?? "default",
    serviceTier: record.serviceTier ?? "default",
    ...(record.sandbox ? { sandbox: record.sandbox } : {}),
    extraArgs: [...(record.extraArgs ?? [])],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.endedAt ? { endedAt: record.endedAt } : {}),
    ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
    ...(record.signal ? { signal: record.signal } : {}),
    executionSettled: !recoverable,
    truncatedLog: false,
    nextSeq: 1,
    completedTurns: Math.max(coldHistory.totalTurnCount, coldTurnCount + sanitizedTurns.length),
    events: [],
    turns: sanitizedTurns,
    coldHistory,
    blockIndex: new Map(),
    blockFullText: new Map(),
    blockFullTextBytes: 0,
    blockOmitEmitAt: new Map(),
    pendingInterventions: recoverable ? (record.pendingInterventions ?? []).map((item) => ({ ...item })) : [],
    queue: [],
    queuePaused: false,
    currentTurnAssistantText: "",
    lastAssistantText: record.lastAssistantText,
    lastActivitySummary: record.lastActivitySummary,
    ...(record.totalUsage ? { totalUsage: record.totalUsage } : {}),
    ...(record.contextUsage ? { contextUsage: record.contextUsage } : {}),
    ...(record.totalCostUsd !== undefined ? { totalCostUsd: record.totalCostUsd } : {}),
    ...(record.lastError ? { lastError: stripAnsi(record.lastError) } : {}),
    ...(record.forkedFromSessionId ? { forkedFromSessionId: record.forkedFromSessionId } : {}),
    ...(record.handoffFromEngine ? { handoffFromEngine: record.handoffFromEngine } : {}),
    ...(record.isolation ? { isolation: record.isolation } : {}),
    ...(record.managedWorktreePath ? { managedWorktreePath: record.managedWorktreePath } : {}),
    ...(record.worktreeBaseCommit ? { worktreeBaseCommit: record.worktreeBaseCommit } : {}),
    ...(record.keepWorktreeOnStop !== undefined ? { keepWorktreeOnStop: record.keepWorktreeOnStop } : {}),
    ...(record.roomId ? { roomId: record.roomId } : {}),
    ...(record.roomAlias ? { roomAlias: record.roomAlias } : {}),
    ...(record.roomRole ? { roomRole: record.roomRole } : {}),
    ...(record.peerTransport ? { peerTransport: record.peerTransport } : {}),
    rawStdoutTail: "",
    rawStderrTail: "",
    stdoutLineBuffer: "",
    stderrLineBuffer: "",
    writeChain: Promise.resolve(),
    waiters: new Set(),
    readerActive: false,
    interactiveIdleGeneration: 0,
    deltaSeq: 0,
    pendingDeltas: [],
    recentDeltas: [],
    recentDeltasBytes: 0,
    lastRailFingerprint: "",
    drainingQueue: false
  };
  sessions.set(session.cliSessionId, session);
  return session;
}

// ============================================================================
// Wait / Polling helpers
// ============================================================================

function evaluateWaitCondition(
  session: SessionRecord,
  until: "turn_or_intervention" | "change" | "settled",
  afterSeq: number | undefined
): string | undefined {
  if (until === "settled") {
    if (session.executionSettled || isTerminalCliStatus(session.status)) {
      return session.status;
    }
    return undefined;
  }
  if (until === "change") {
    if (session.pendingInterventions.length > 0) return "needs_intervention";
    if (isTerminalCliStatus(session.status)) return session.status;
    if (session.nextSeq - 1 > (afterSeq ?? 0)) return "progress";
    return undefined;
  }
  if (session.pendingInterventions.length > 0) return "needs_intervention";
  if (isTerminalCliStatus(session.status)) return session.status;
  if (session.status === "idle" && session.completedTurns > 0) {
    if (afterSeq === undefined || session.nextSeq - 1 > afterSeq || !session.activeTurnId) {
      return "turn_completed";
    }
  }
  return undefined;
}

async function waitForSession(
  session: SessionRecord,
  options: {
    until: "turn_or_intervention" | "change" | "settled";
    afterSeq?: number;
    timeoutMs: number;
    eventLimit: number;
    signal?: AbortSignal;
  }
): Promise<Record<string, unknown>> {
  const afterSeq = options.afterSeq ?? 0;
  const snapshotResult = (reason: string): Record<string, unknown> => ({
    reason,
    ...toSummary(session),
    events: session.events.filter((item) => item.seq > afterSeq).slice(-options.eventLimit)
  });

  const initialReason = evaluateWaitCondition(session, options.until, options.afterSeq);
  if (initialReason) {
    return snapshotResult(initialReason);
  }

  return new Promise<Record<string, unknown>>((resolve) => {
    let done = false;
    const finish = (value: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      session.waiters.delete(onUpdate);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(snapshotResult(value));
    };
    const onUpdate = () => {
      const matched = evaluateWaitCondition(session, options.until, options.afterSeq);
      if (matched) finish(matched);
    };
    const onAbort = () => finish("caller_aborted");
    const timer = setTimeout(() => finish("timeout"), options.timeoutMs);
    timer.unref?.();
    session.waiters.add(onUpdate);
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    onUpdate();
  });
}

// ============================================================================
// Non-blocking Engine & Model Discovery (v0.4)
// ============================================================================

function mergeObservedModels(engine: CliEngine, base: CliModelOption[]): CliModelOption[] {
  const observed = observedEngineModels.get(engine);
  if (!observed || observed.size === 0) return base;
  const known = new Set(base.map((m) => m.id));
  const extras: CliModelOption[] = [];
  for (const id of observed) {
    if (!known.has(id)) {
      extras.push({
        id,
        displayName: id,
        group: "本机已观测模型",
        ...(engine === "claude" ? { supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] } : {})
      });
    }
  }
  return extras.length > 0 ? [...extras, ...base] : base;
}

async function probeCodexModels(callContext: PluginServiceContext): Promise<CliModelOption[]> {
  const warmHost = codexPool.findWarmHost(callContext.workspace) ?? codexPool.findWarmHost();
  if (warmHost) {
    try {
      const models = await warmHost.listModels(callContext);
      if (models.length > 0) return models;
    } catch {
      // Fall through to ephemeral probe.
    }
  }

  const probe = await callContext.process.spawn("codex", ["app-server", "--listen", "stdio://"], {
    requestKey: `probe-codex-models-${randomUUID().slice(0, 8)}`,
    cwd: { kind: "workspace-directory", path: "." },
    env: { ...NO_COLOR_ENV },
    maxOutputBytes: 512_000,
    outputPolicy: "rolling"
  });
  try {
    await callContext.process.write(
      probe.processId,
      buildCodexRpcRequest(1, "initialize", {
        clientInfo: { name: PLUGIN_ID, version: PLUGIN_VERSION, title: "CoTree Model Probe" },
        capabilities: { experimentalApi: true }
      })
    );
    let cursor: { stdoutOffset: number; stderrOffset: number } | undefined;
    let buf = "";
    let sentList = false;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && !callContext.signal.aborted) {
      const remaining = Math.max(150, Math.min(800, deadline - Date.now()));
      const chunk = await callContext.process.read(probe.processId, {
        ...(cursor ? { cursor } : {}),
        timeoutMs: remaining,
        maxBytes: 131_072
      });
      cursor = chunk.cursor;
      if (chunk.stdout) {
        buf += chunk.stdout;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let obj: Record<string, unknown> | undefined;
          try {
            obj = asObject(JSON.parse(trimmed));
          } catch {
            continue;
          }
          if (obj.id === 1 && !sentList) {
            sentList = true;
            await callContext.process.write(probe.processId, buildCodexRpcNotification("initialized", {}));
            await callContext.process.write(probe.processId, buildCodexRpcRequest(2, "model/list", {}));
          } else if (obj.id === 2) {
            if (obj.error) return [];
            return parseCodexModelListResult(obj.result);
          }
        }
      }
      if (chunk.exited) break;
    }
    return [];
  } finally {
    await callContext.process.stop(probe.processId).catch(() => undefined);
  }
}

function buildFallbackCatalog(engine: CliEngine, available: boolean, fetchedAt: string): CliEngineModelCatalog {
  const cap = ENGINE_CAPABILITIES[engine];
  const cmds = providerSlashCommands.get(engine);
  if (!available) {
    return {
      engine,
      source: "unavailable",
      fetchedAt,
      supportsMidSessionSwitch: cap.midSessionModelSwitch,
      supportsReasoningEffort: cap.supportsReasoningEffort,
      models: [],
      note: `${cap.displayName} 未在当前环境检测到可执行文件。`
    };
  }
  if (engine === "claude") {
    return {
      engine,
      source: "aliases_and_custom",
      fetchedAt,
      supportsMidSessionSwitch: true,
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      models: mergeObservedModels("claude", getCuratedClaudeModelOptions()),
      ...(cmds?.length ? { slashCommands: cmds } : {}),
      note: "支持 Claude SDK 在线切换模型/思考深度及自定义完整模型 ID。"
    };
  }
  if (engine === "gemini") {
    return {
      engine,
      source: "aliases_and_custom",
      fetchedAt,
      supportsMidSessionSwitch: true,
      supportsReasoningEffort: false,
      models: mergeObservedModels("gemini", getCuratedGeminiModelOptions()),
      ...(cmds?.length ? { slashCommands: cmds } : {}),
      note: "支持 ACP 交互会话与预设/自定义模型 ID。"
    };
  }
  if (engine === "qwen") {
    return {
      engine,
      source: "aliases_and_custom",
      fetchedAt,
      defaultModel: "coder-model",
      supportsMidSessionSwitch: true,
      supportsReasoningEffort: false,
      models: mergeObservedModels("qwen", getCuratedQwenModelOptions()),
      ...(cmds?.length ? { slashCommands: cmds } : {}),
      note: "支持 Qwen Code ACP 交互会话、DashScope / OAuth 鉴权及自定义模型 ID。"
    };
  }
  return {
    engine,
    source: "aliases_and_custom",
    fetchedAt,
    supportsMidSessionSwitch: cap.midSessionModelSwitch,
    supportsReasoningEffort: cap.supportsReasoningEffort,
    ...(cap.supportsReasoningEffort ? { supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"] } : {}),
    models: mergeObservedModels(engine, []),
    ...(cmds?.length ? { slashCommands: cmds } : {}),
    note: "留空使用引擎默认模型或手填模型 ID。"
  };
}

async function discoverEngineModelCatalog(
  engine: CliEngine,
  available: boolean,
  callContext: PluginServiceContext,
  options: { refresh?: boolean } = {}
): Promise<CliEngineModelCatalog> {
  const nowMs = Date.now();
  const cached = modelCatalogCache.get(engine);
  if (!options.refresh && cached && cached.expiresAt > nowMs) {
    return cached.catalog;
  }

  const fetchedAt = new Date(nowMs).toISOString();
  if (!available) {
    return buildFallbackCatalog(engine, false, fetchedAt);
  }

  let catalog: CliEngineModelCatalog;
  if (engine === "codex") {
    try {
      const liveModels = await probeCodexModels(callContext);
      const merged = mergeObservedModels("codex", liveModels);
      const defaultEntry = merged.find((m) => m.isDefault) ?? merged[0];
      const allEfforts = [...new Set(merged.flatMap((m) => m.supportedReasoningEfforts ?? []))];
      catalog = {
        engine,
        source: liveModels.length > 0 ? "live_rpc" : "aliases_and_custom",
        fetchedAt,
        ...(defaultEntry ? { defaultModel: defaultEntry.id } : {}),
        supportsMidSessionSwitch: true,
        supportsReasoningEffort: true,
        supportedReasoningEfforts: allEfforts.length > 0 ? allEfforts : ["low", "medium", "high", "xhigh", "max", "ultra"],
        models: merged,
        ...(liveModels.length === 0 ? { note: "未能通过 model/list 拉取模型，仍可留空使用默认模型或手填模型 ID。" } : {})
      };
    } catch (error) {
      catalog = {
        ...buildFallbackCatalog("codex", true, fetchedAt),
        note: `实时探测失败 (${truncateText(error instanceof Error ? error.message : String(error), 120)})，可使用默认或自定义模型 ID。`
      };
    }
  } else if (engine === "antigravity") {
    try {
      const result = await callContext.process.execute("antigravity", ["models"], {
        timeoutMs: 20_000,
        maxOutputBytes: 262_144
      });
      const liveModels = result.exitCode === 0 ? parseAntigravityModelsOutput(result.stdout) : [];
      const merged = mergeObservedModels("antigravity", liveModels);
      catalog = {
        engine,
        source: liveModels.length > 0 ? "live_cli" : "aliases_and_custom",
        fetchedAt,
        ...(merged[0] ? { defaultModel: merged[0].id } : {}),
        supportsMidSessionSwitch: true,
        supportsReasoningEffort: false,
        models: merged,
        ...(liveModels.length === 0
          ? { note: "agy models 未返回模型列表（可能尚未登录），可运行 agy login 或手填模型 ID。" }
          : {})
      };
    } catch (error) {
      catalog = {
        ...buildFallbackCatalog("antigravity", true, fetchedAt),
        note: `探测 agy models 失败 (${truncateText(error instanceof Error ? error.message : String(error), 120)})。`
      };
    }
  } else if (engine === "opencode") {
    try {
      const result = await callContext.process.execute("opencode", ["models"], {
        timeoutMs: 20_000,
        maxOutputBytes: 524_288
      });
      const liveModels = result.exitCode === 0 ? parseOpencodeModelsOutput(result.stdout) : [];
      const merged = mergeObservedModels("opencode", liveModels);
      catalog = {
        engine,
        source: liveModels.length > 0 ? "live_cli" : "aliases_and_custom",
        fetchedAt,
        ...(merged[0] ? { defaultModel: merged[0].id } : {}),
        supportsMidSessionSwitch: true,
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        models: merged,
        ...(liveModels.length === 0
          ? { note: "opencode models 未返回已配置模型，可填写 provider/model（如 anthropic/claude-sonnet-4-5）。" }
          : {})
      };
    } catch (error) {
      catalog = {
        ...buildFallbackCatalog("opencode", true, fetchedAt),
        note: `探测 opencode models 失败 (${truncateText(error instanceof Error ? error.message : String(error), 120)})。`
      };
    }
  } else {
    catalog = buildFallbackCatalog(engine, true, fetchedAt);
  }

  modelCatalogCache.set(engine, { expiresAt: nowMs + MODEL_CATALOG_TTL_MS, catalog });
  return catalog;
}

const engineVersionCache = new Map<string, { expiresAt: number; version?: string }>();
const engineAuthCache = new Map<string, { expiresAt: number; authStatus: CliAuthPreflight }>();

function defaultAuthRemediation(engine: CliEngine): string {
  switch (engine) {
    case "codex":
      return "codex login (or configure OPENAI_API_KEY)";
    case "claude":
      return "claude auth login (or configure ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN)";
    case "antigravity":
      return "agy auth login (or configure AGY_ADC_AUTH)";
    case "gemini":
      return "gemini (interactive login) or set GEMINI_API_KEY";
    case "opencode":
      return "opencode auth login (or set OPENCODE_API_KEY / provider API key)";
    case "qwen":
      return "qwen (interactive login) or set DASHSCOPE_API_KEY / QWEN_API_KEY";
    case "kiro":
      return "kiro-cli login";
    case "goose":
      return "goose configure";
    case "acp":
      return "Configure credentials required by the selected ACP agent command";
  }
}

async function probeEngineAuthStatus(
  engine: CliEngine,
  executableId: string,
  available: boolean,
  callContext: PluginServiceContext,
  refresh = false
): Promise<CliAuthPreflight> {
  const cap = ENGINE_CAPABILITIES[engine];
  if (!available) {
    return {
      status: "missing",
      errorCode: "EXTERNAL_CLI_BINARY_MISSING",
      reason: `${cap.displayName} executable '${cap.command}' was not found on PATH or declared search paths.`,
      remediationCommand: `Install '${cap.command}' on PATH, then run: ${defaultAuthRemediation(engine)}`
    };
  }
  const cacheKey = `${engine}:${executableId}`;
  const cached = engineAuthCache.get(cacheKey);
  if (!refresh && cached && cached.expiresAt > Date.now()) {
    return cached.authStatus;
  }

  let authStatus: CliAuthPreflight;
  const runProbe = async (args: string[]): Promise<{ exitCode?: number; text: string } | undefined> => {
    try {
      const res = await callContext.process.execute(executableId, args, {
        cwd: { kind: "workspace-directory", path: "." },
        env: { ...NO_COLOR_ENV },
        timeoutMs: 8_000,
        maxOutputBytes: 16_384
      });
      return {
        ...(typeof res.exitCode === "number" ? { exitCode: res.exitCode } : {}),
        text: stripAnsi(`${res.stdout ?? ""}\n${res.stderr ?? ""}`).trim()
      };
    } catch {
      return undefined;
    }
  };

  if (engine === "codex") {
    const probed = await runProbe(["login", "status"]);
    if (!probed) {
      authStatus = {
        status: "unverified",
        errorCode: "EXTERNAL_CLI_AUTH_PROBE_FAILED",
        reason: "Could not complete 'codex login status' preflight check within 4s.",
        remediationCommand: "codex login status"
      };
    } else if (/not logged in|no credentials|unauthenticated/i.test(probed.text)) {
      authStatus = {
        status: "missing",
        errorCode: "EXTERNAL_CLI_AUTH_MISSING",
        reason: truncateText(probed.text || "Codex CLI reports no active login.", 180),
        remediationCommand: "codex login"
      };
    } else if (probed.exitCode === 0 && /logged in|authenticated|chatgpt|api key/i.test(probed.text)) {
      authStatus = {
        status: "ok",
        reason: truncateText(probed.text.split(/\r?\n/)[0] || "Codex CLI login verified.", 160)
      };
    } else if (probed.exitCode === 0) {
      authStatus = {
        status: "ok",
        reason: "Codex login status exited 0."
      };
    } else {
      authStatus = {
        status: "unverified",
        errorCode: "EXTERNAL_CLI_AUTH_UNVERIFIED",
        reason: truncateText(probed.text || `codex login status exited with code ${probed.exitCode ?? "none"}.`, 180),
        remediationCommand: "codex login"
      };
    }
  } else if (engine === "claude") {
    const probed = await runProbe(["auth", "status"]);
    if (!probed) {
      authStatus = {
        status: "unverified",
        errorCode: "EXTERNAL_CLI_AUTH_PROBE_FAILED",
        reason: "Could not complete 'claude auth status' preflight check within 4s.",
        remediationCommand: "claude auth status"
      };
    } else {
      let parsedLoggedIn: boolean | undefined;
      try {
        const jsonMatch = /\{[\s\S]*\}/.exec(probed.text);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]) as { loggedIn?: unknown };
          if (typeof parsed.loggedIn === "boolean") parsedLoggedIn = parsed.loggedIn;
        }
      } catch {
        // Ignore JSON parse fallback.
      }
      if (parsedLoggedIn === true || (probed.exitCode === 0 && /"loggedIn"\s*:\s*true|logged in/i.test(probed.text))) {
        authStatus = {
          status: "ok",
          reason: "Claude Code CLI authentication verified via 'claude auth status'."
        };
      } else if (parsedLoggedIn === false || /not logged in|unauthenticated|missing.*key/i.test(probed.text)) {
        authStatus = {
          status: "missing",
          errorCode: "EXTERNAL_CLI_AUTH_MISSING",
          reason: "Claude Code CLI reports not logged in.",
          remediationCommand: "claude auth login"
        };
      } else {
        authStatus = {
          status: "unverified",
          errorCode: "EXTERNAL_CLI_AUTH_UNVERIFIED",
          reason: truncateText(probed.text || "Claude auth status returned non-standard output.", 180),
          remediationCommand: "claude auth status"
        };
      }
    }
  } else if (engine === "antigravity") {
    const probed = await runProbe(["auth", "status"]);
    if (probed && probed.exitCode === 0 && !/not logged in|unauthenticated/i.test(probed.text)) {
      authStatus = {
        status: "ok",
        reason: truncateText(probed.text.split(/\r?\n/)[0] || "Antigravity CLI authentication verified.", 160)
      };
    } else if (probed && /not logged in|unauthenticated|missing credentials/i.test(probed.text)) {
      authStatus = {
        status: "missing",
        errorCode: "EXTERNAL_CLI_AUTH_MISSING",
        reason: truncateText(probed.text, 180),
        remediationCommand: "agy auth login"
      };
    } else {
      authStatus = {
        status: "unverified",
        errorCode: "EXTERNAL_CLI_AUTH_UNVERIFIED",
        reason: "Antigravity CLI did not expose a parseable auth status subcommand; binary is present on PATH.",
        remediationCommand: defaultAuthRemediation("antigravity")
      };
    }
  } else if (engine === "kiro") {
    const probed = await runProbe(["whoami"]);
    if (probed && probed.exitCode === 0 && probed.text.length > 0 && !/not logged in/i.test(probed.text)) {
      authStatus = { status: "ok", reason: truncateText(probed.text.split(/\r?\n/)[0]!, 160) };
    } else if (probed && /not logged in|unauthenticated/i.test(probed.text)) {
      authStatus = {
        status: "missing",
        errorCode: "EXTERNAL_CLI_AUTH_MISSING",
        reason: truncateText(probed.text, 180),
        remediationCommand: "kiro-cli login"
      };
    } else {
      authStatus = {
        status: "unverified",
        errorCode: "EXTERNAL_CLI_AUTH_UNVERIFIED",
        reason: "Kiro CLI login state could not be confirmed automatically.",
        remediationCommand: "kiro-cli login"
      };
    }
  } else {
    authStatus = {
      status: "unverified",
      reason: `${cap.displayName} binary is installed; provider-specific credentials are checked when a session starts.`,
      remediationCommand: defaultAuthRemediation(engine)
    };
  }

  engineAuthCache.set(cacheKey, { expiresAt: Date.now() + MODEL_CATALOG_TTL_MS, authStatus });
  return authStatus;
}

async function probeEngineVersion(
  executableId: string,
  available: boolean,
  callContext: PluginServiceContext,
  refresh = false
): Promise<string | undefined> {
  if (!available) return undefined;
  const cached = engineVersionCache.get(executableId);
  if (!refresh && cached && cached.expiresAt > Date.now()) {
    return cached.version;
  }
  try {
    const res = await callContext.process.execute(executableId, ["--version"], {
      cwd: { kind: "workspace-directory", path: "." },
      env: { ...NO_COLOR_ENV },
      timeoutMs: 8_000,
      maxOutputBytes: 16_384
    });
    const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    const line = combined
      .split(/\r?\n/)
      .map((item) => stripAnsi(item).trim())
      .find((item) => item.length > 0 && !isDiagnosticTracingStderrLine(item));
    const version = line ? truncateText(line, 120) : undefined;
    engineVersionCache.set(executableId, { expiresAt: Date.now() + MODEL_CATALOG_TTL_MS, version });
    return version;
  } catch {
    engineVersionCache.set(executableId, { expiresAt: Date.now() + 60_000 });
    return undefined;
  }
}

async function inspectOptionalExecutables(
  callContext: PluginServiceContext
): Promise<Record<string, Record<string, unknown>>> {
  const entries = await Promise.all(
    OPTIONAL_CUSTOM_CLI_EXECUTABLES.map(async (item) => {
      try {
        const inspected = await callContext.process.inspect(item.id);
        return [
          item.id,
          {
            id: item.id,
            displayName: item.displayName,
            available: inspected.available,
            command: inspected.command ?? item.command,
            ...(inspected.resolvedPath ? { resolvedPath: inspected.resolvedPath } : {}),
            ...(inspected.source ? { source: inspected.source } : {})
          }
        ] as const;
      } catch (error) {
        return [
          item.id,
          {
            id: item.id,
            displayName: item.displayName,
            available: false,
            command: item.command,
            error: error instanceof Error ? error.message : String(error)
          }
        ] as const;
      }
    })
  );
  return Object.fromEntries(entries);
}

async function runFullEngineProbe(
  callContext: PluginServiceContext,
  options: { includeModels?: boolean; refreshModels?: boolean; targetEngine?: CliEngine }
): Promise<Record<string, unknown>> {
  const enginesToCheck: readonly CliEngine[] = options.targetEngine ? [options.targetEngine] : ALL_CLI_ENGINES;
  const includeModels = options.includeModels !== false;
  const entries = await Promise.all(
    enginesToCheck.map(async (engine) => {
      try {
        const inspectId =
          engine === "acp" && (enginePreferences.acp?.command || runtimeSettings.acpCommandOverride)
            ? (() => {
                try {
                  return resolveAcpCommandExecutable(undefined, {
                    customCliAllowlist: runtimeSettings.customCliAllowlist,
                    acpCommandOverride: runtimeSettings.acpCommandOverride,
                    preferenceCommand: enginePreferences.acp?.command
                  }).executableId;
                } catch {
                  return engine;
                }
              })()
            : engine;
        const inspected = await callContext.process.inspect(inspectId);
        const [modelCatalog, version, authStatus] = await Promise.all([
          includeModels
            ? discoverEngineModelCatalog(engine, inspected.available, callContext, {
                refresh: options.refreshModels === true
              })
            : Promise.resolve(undefined),
          probeEngineVersion(inspectId, inspected.available, callContext, options.refreshModels === true),
          probeEngineAuthStatus(engine, inspectId, inspected.available, callContext, options.refreshModels === true)
        ]);
        return [
          engine,
          {
            available: inspected.available,
            command: inspected.command ?? ENGINE_CAPABILITIES[engine].command,
            ...(inspected.resolvedPath ? { resolvedPath: inspected.resolvedPath } : {}),
            ...(version ? { version } : {}),
            authStatus,
            ...(inspected.source ? { source: inspected.source } : {}),
            capabilities: ENGINE_CAPABILITIES[engine],
            unsupported: listUnsupportedCapabilities(engine),
            ...(modelCatalog ? { modelCatalog } : {}),
            ...(enginePreferences[engine] ? { preference: enginePreferences[engine] } : {})
          }
        ] as const;
      } catch (error) {
        return [
          engine,
          {
            available: false,
            command: ENGINE_CAPABILITIES[engine].command,
            error: error instanceof Error ? error.message : String(error),
            authStatus: {
              status: "missing",
              errorCode: "EXTERNAL_CLI_INSPECT_FAILED",
              reason: error instanceof Error ? error.message : String(error),
              remediationCommand: defaultAuthRemediation(engine)
            },
            capabilities: ENGINE_CAPABILITIES[engine],
            unsupported: listUnsupportedCapabilities(engine)
          }
        ] as const;
      }
    })
  );
  const result = Object.fromEntries(entries);
  if (!options.targetEngine && includeModels) {
    cachedEngineSnapshot = result as Record<string, Record<string, unknown>>;
    cachedEngineProbedAt = Date.now();
    cachedEngineHydratedFromDisk = false;
    schedulePersist({ providerCache: true });
  } else if (options.targetEngine && includeModels) {
    cachedEngineSnapshot[options.targetEngine] = result[options.targetEngine] as Record<string, unknown>;
    schedulePersist({ providerCache: true });
  }
  return result;
}

function scheduleBackgroundEngineProbe(callContext: PluginServiceContext, refreshModels = false): void {
  if (inFlightEngineProbe) return;
  const ctx = lifecycleContext ?? callContext;
  if (ctx.signal.aborted) return;
  inFlightEngineProbe = runFullEngineProbe(ctx, { includeModels: true, refreshModels })
    .then((engines) => {
      void safeEmitEvent(ctx, "engines.updated", { engines });
      return engines;
    })
    .catch(() => cachedEngineSnapshot)
    .finally(() => {
      inFlightEngineProbe = undefined;
    });
}

async function inspectEngines(
  callContext: PluginServiceContext,
  options: { includeModels?: boolean; refreshModels?: boolean; targetEngine?: CliEngine; allowStale?: boolean } = {}
): Promise<Record<string, unknown>> {
  const now = Date.now();
  const hasFullCache = ALL_CLI_ENGINES.every((e) => Boolean(cachedEngineSnapshot[e]));
  const isStale = cachedEngineHydratedFromDisk || now - cachedEngineProbedAt > MODEL_CATALOG_TTL_MS;

  const patchLivePreferences = (snapshot: Record<string, Record<string, unknown>>) => {
    for (const engine of ALL_CLI_ENGINES) {
      const entry = snapshot[engine];
      if (entry) {
        if (enginePreferences[engine]) entry.preference = enginePreferences[engine];
        else delete entry.preference;
      }
    }
    return snapshot;
  };

  // Serve fresh in-memory probes immediately (unless refreshModels=true) so concurrent
  // sub-agents calling `inspect` do not stampede into spawning dozens of duplicate CLI probes.
  if (!options.refreshModels && !options.targetEngine && hasFullCache && (!isStale || options.allowStale)) {
    patchLivePreferences(cachedEngineSnapshot);
    if (isStale && options.allowStale) {
      scheduleBackgroundEngineProbe(callContext, false);
    }
    return cachedEngineSnapshot;
  }

  // Also reuse a fresh targetEngine entry when includeModels is requested without refreshModels.
  if (
    !options.refreshModels &&
    options.targetEngine &&
    !isStale &&
    cachedEngineSnapshot[options.targetEngine]
  ) {
    const targetEntry = cachedEngineSnapshot[options.targetEngine]!;
    if (enginePreferences[options.targetEngine]) targetEntry.preference = enginePreferences[options.targetEngine];
    else delete targetEntry.preference;
    return { [options.targetEngine]: targetEntry };
  }

  // On cold view open (allowStale && no cache yet), inspect binary availability fast (~15ms)
  // and kick off slow model/list RPCs in the background!
  if (options.allowStale && !options.refreshModels && !options.targetEngine && !hasFullCache) {
    const fetchedAt = new Date(now).toISOString();
    const fastEntries = await Promise.all(
      ALL_CLI_ENGINES.map(async (engine) => {
        try {
          const inspected = await callContext.process.inspect(engine);
          const catalog = modelCatalogCache.get(engine)?.catalog ?? buildFallbackCatalog(engine, inspected.available, fetchedAt);
          return [
            engine,
            {
              available: inspected.available,
              command: inspected.command ?? ENGINE_CAPABILITIES[engine].command,
              ...(inspected.resolvedPath ? { resolvedPath: inspected.resolvedPath } : {}),
              ...(inspected.source ? { source: inspected.source } : {}),
              capabilities: ENGINE_CAPABILITIES[engine],
              unsupported: listUnsupportedCapabilities(engine),
              modelCatalog: catalog,
              ...(enginePreferences[engine] ? { preference: enginePreferences[engine] } : {})
            }
          ] as const;
        } catch {
          return [
            engine,
            {
              available: false,
              command: ENGINE_CAPABILITIES[engine].command,
              capabilities: ENGINE_CAPABILITIES[engine],
              unsupported: listUnsupportedCapabilities(engine),
              modelCatalog: buildFallbackCatalog(engine, false, fetchedAt)
            }
          ] as const;
        }
      })
    );
    cachedEngineSnapshot = Object.fromEntries(fastEntries) as Record<string, Record<string, unknown>>;
    cachedEngineHydratedFromDisk = true; // Trigger live model catalog refresh in background.
    scheduleBackgroundEngineProbe(callContext, false);
    return cachedEngineSnapshot;
  }

  // Coalesce concurrent live probes so parallel callers share one probe execution.
  if (!options.targetEngine && options.includeModels !== false) {
    if (inFlightEngineProbe && !options.refreshModels) {
      return inFlightEngineProbe;
    }
    const probeCtx = lifecycleContext ?? callContext;
    const probe = runFullEngineProbe(probeCtx, options).finally(() => {
      if (inFlightEngineProbe === probe) {
        inFlightEngineProbe = undefined;
      }
    });
    inFlightEngineProbe = probe;
    return probe;
  }

  if (options.targetEngine) {
    const dedupKey = `${options.targetEngine}:${options.includeModels !== false ? "m" : "n"}:${options.refreshModels === true ? "r" : "c"}`;
    const existing = inFlightTargetEngineProbes.get(dedupKey);
    if (existing) return existing;
    const probeCtx = lifecycleContext ?? callContext;
    const probe = runFullEngineProbe(probeCtx, options).finally(() => {
      if (inFlightTargetEngineProbes.get(dedupKey) === probe) {
        inFlightTargetEngineProbes.delete(dedupKey);
      }
    });
    inFlightTargetEngineProbes.set(dedupKey, probe);
    return probe;
  }

  return runFullEngineProbe(callContext, options);
}

// ============================================================================
// Core Tool & View Operation Handlers
// ============================================================================

async function handleInspect(
  input: Record<string, unknown>,
  callContext: PluginServiceContext,
  options: { allowStale?: boolean } = {}
): Promise<Record<string, unknown>> {
  await refreshRuntimeSettings(callContext);
  const targetEngine = isCliEngine(input.engine) ? input.engine : undefined;
  const includeModels = input.includeModels !== false;
  const refreshModels = input.refreshModels === true;
  const [engines, optionalExecutables] = await Promise.all([
    inspectEngines(callContext, {
      includeModels,
      refreshModels,
      allowStale: options.allowStale === true,
      ...(targetEngine ? { targetEngine } : {})
    }),
    targetEngine ? Promise.resolve(undefined) : inspectOptionalExecutables(callContext)
  ]);
  const all = listAllSessionSummaries();
  const includeHistory = input.includeHistory !== false;
  const liveSessions = all.filter((s) => s.origin === "live");
  const historySummaries = all.filter((s) => s.origin === "history");

  return {
    controlWorkspace: lifecycleContext?.workspace ?? callContext.workspace,
    callerWorkspace: callContext.workspace,
    focusedCliSessionId: focusedCliSessionId ?? all[0]?.cliSessionId ?? null,
    focusedByRequest: Boolean(focusedCliSessionId && Date.now() - lastExplicitFocusAt < 15_000),
    engines,
    ...(optionalExecutables ? { optionalExecutables } : {}),
    enginePreferences,
    resourceQuotas: {
      ...PLUGIN_RESOURCE_QUOTAS,
      acpSilenceTimeoutMs: runtimeSettings.acpSilenceTimeoutMs,
      historyLimits: runtimeSettings.historyLimits
    },
    effectiveSettings: {
      allowedWorkspaceRoots: runtimeSettings.allowedWorkspaceRoots,
      extraEnvAllowlist: runtimeSettings.extraEnvAllowlist,
      defaultPermissionMode: runtimeSettings.defaultPermissionMode,
      acpSilenceTimeoutMs: runtimeSettings.acpSilenceTimeoutMs,
      historyLimits: runtimeSettings.historyLimits,
      acpCommandOverride: runtimeSettings.acpCommandOverride,
      customCliAllowlist: runtimeSettings.customCliAllowlist
    },
    pluginSlashCommands: PLUGIN_SLASH_COMMANDS,
    sessions: includeHistory ? all : liveSessions,
    rooms: listPeerRoomSummaries(),
    ...(includeHistory ? { historyCount: historySummaries.length } : {})
  };
}

async function handleStart(
  rawInput: Record<string, unknown>,
  caller: CallerMetadata,
  callContext: PluginServiceContext,
  options: {
    allowEmptyPrompt?: boolean;
    autoFocus?: boolean;
    peerAttachment?: {
      roomId: string;
      alias: string;
      role?: string;
      transport: PeerMemberTransportMode;
      mcpRuntime?: SessionRecord["peerMcpRuntime"];
      initialBriefPrefix?: string;
    };
  } = {}
): Promise<Record<string, unknown>> {
  const input = mergeAdvancedFields(rawInput);
  if (!isCliEngine(input.engine)) {
    throw new ExternalCliPreDispatchError(
      `engine must be one of: ${ALL_CLI_ENGINES.join(", ")}. Example: ${START_TOOL_EXAMPLE}`
    );
  }
  const mode: CliRunMode = input.mode === "oneshot" ? "oneshot" : "interactive";
  const prompt = asNonEmptyString(input.prompt);
  const canStartBlank = options.allowEmptyPrompt === true && mode === "interactive";
  if (!prompt && !canStartBlank) {
    throw new ExternalCliPreDispatchError(
      mode === "oneshot"
        ? `oneshot 模式需要填写初始任务指令。Example: ${START_TOOL_EXAMPLE}`
        : `prompt must be a non-empty string. Example: ${START_TOOL_EXAMPLE}`
    );
  }
  await refreshRuntimeSettings(callContext);
  let cwdRelative: string;
  try {
    cwdRelative = normalizeRelativeCwd(input.cwd, runtimeSettings.allowedWorkspaceRoots);
  } catch (err) {
    throw new ExternalCliPreDispatchError(err instanceof Error ? err.message : String(err));
  }
  const customArgs = sanitizeExtraArgs(input.args);
  const extraArgs = [...customArgs, ...sanitizeExtraArgs(input.extraArgs)].slice(0, 32);
  const customEnv = sanitizeProcessEnvOverrides(input.env);
  const requestedCommand = asNonEmptyString(input.command);
  let customExecutableId: string | undefined;
  if (input.engine === "acp") {
    try {
      const resolved = resolveAcpCommandExecutable(requestedCommand, {
        customCliAllowlist: runtimeSettings.customCliAllowlist,
        acpCommandOverride: runtimeSettings.acpCommandOverride,
        preferenceCommand: enginePreferences.acp?.command
      });
      if (resolved.viaOverride) {
        customExecutableId = resolved.executableId;
      }
    } catch (err) {
      throw new ExternalCliPreDispatchError(err instanceof Error ? err.message : String(err));
    }
  } else if (requestedCommand) {
    throw new ExternalCliPreDispatchError(
      `command override is only supported for engine='acp' (got engine='${input.engine}'). Use engine='acp' with a whitelisted command or remove 'command'.`
    );
  }
  const model = asNonEmptyString(input.model);
  const requestedReasoningEffort = isCliReasoningEffort(input.reasoningEffort) ? input.reasoningEffort : undefined;
  const approvalPolicy = asNonEmptyString(input.approvalPolicy);
  const permissionMode: CliPermissionMode = isCliPermissionMode(input.permissionMode)
    ? input.permissionMode
    : approvalPolicy
      ? mapApprovalPolicyToPermissionMode(approvalPolicy)
      : enginePreferences[input.engine]?.permissionMode ?? runtimeSettings.defaultPermissionMode;
  const requestedInteractionMode: CliInteractionMode = isCliInteractionMode(input.interactionMode)
    ? input.interactionMode
    : "default";
  const requestedServiceTier: CliServiceTier = isCliServiceTier(input.serviceTier)
    ? input.serviceTier
    : enginePreferences[input.engine]?.serviceTier ?? "default";
  const sandbox = asNonEmptyString(input.sandbox);
  const resumeSessionId = asNonEmptyString(input.resumeSessionId);
  const label = asNonEmptyString(input.label);
  const requestedAttachments = parseAttachments(input.attachments);
  const clientMsgId = asNonEmptyString(input.clientMsgId);
  const waitMs = asBoundedInt(input.waitMs, 0, 0, 30_000);

  const engineCap = ENGINE_CAPABILITIES[input.engine];
  const unsupportedOptions = evaluateUnsupportedRequestOptions(input.engine, {
    ...(requestedReasoningEffort ? { reasoningEffort: requestedReasoningEffort } : {}),
    ...(input.serviceTier === "fast" ? { serviceTier: "fast" } : {}),
    ...(input.interactionMode === "plan" ? { interactionMode: "plan" } : {}),
    ...(requestedAttachments ? { attachments: requestedAttachments } : {})
  });
  const reasoningEffort = engineCap.supportsReasoningEffort ? requestedReasoningEffort : undefined;
  const serviceTier: CliServiceTier = engineCap.supportsFastMode ? requestedServiceTier : "default";
  const interactionMode: CliInteractionMode = engineCap.planMode ? requestedInteractionMode : "default";
  const attachments = engineCap.supportsImageAttachments ? requestedAttachments : undefined;

  if (input.rememberPreference === true) {
    enginePreferences = {
      ...enginePreferences,
      [input.engine]: {
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        permissionMode,
        serviceTier
      }
    };
    schedulePersist({ prefs: true });
  }

  const now = new Date().toISOString();
  const controlWs = lifecycleContext?.workspace ?? callContext.workspace;
  const requestedIsolation: CliWorkspaceIsolation = input.isolation === "worktree" ? "worktree" : "shared";
  const worktreeBaseRef = asNonEmptyString(input.worktreeBaseRef) ?? "HEAD";
  const keepWorktreeOnStop = input.keepWorktreeOnStop !== false;
  const cliSessionId = `cli_${input.engine}_${randomUUID().slice(0, 10)}`;

  let effectiveCwdRelative = cwdRelative;
  let managedWorktreePath: string | undefined;
  let worktreeBaseCommit: string | undefined;
  if (requestedIsolation === "worktree") {
    if (path.isAbsolute(cwdRelative)) {
      throw new ExternalCliPreDispatchError(
        "isolation='worktree' cannot be combined with an absolute cwd path; omit cwd or pass a repository-relative subpath."
      );
    }
    const wtBroker = callContext.worktrees ?? lifecycleContext?.worktrees;
    if (!wtBroker) {
      throw new ExternalCliPreDispatchError(
        "Host workspace.worktree capability is unavailable; cannot create an isolated worktree outside the tracked repository."
      );
    }
    const { root: wtRoot } = await wtBroker.root();
    const targetWtDir = path.join(wtRoot, cliSessionId);
    const created = await createManagedGitWorktree(callContext.process, caller.workspace, targetWtDir, worktreeBaseRef);
    if (!created.ok || !created.worktreePath) {
      throw new ExternalCliPreDispatchError(created.error ?? "Failed to create isolated git worktree.");
    }
    managedWorktreePath = created.worktreePath;
    worktreeBaseCommit = created.baseCommit;
    effectiveCwdRelative = cwdRelative === "." ? managedWorktreePath : path.join(managedWorktreePath, cwdRelative);
  }

  const isWorktree = Boolean(managedWorktreePath) || !sameWorkspace(caller.workspace, controlWs);
  const peerAtt = options.peerAttachment;
  const session: SessionRecord = {
    cliSessionId,
    engine: input.engine,
    mode,
    status: "starting",
    ...(label ? { label } : {}),
    processId: "",
    executionWorkspace: caller.workspace,
    cwdRelative: effectiveCwdRelative,
    isWorktree,
    isolation: isWorktree ? "worktree" : "shared",
    ...(managedWorktreePath ? { managedWorktreePath } : {}),
    ...(worktreeBaseCommit ? { worktreeBaseCommit } : {}),
    ...(managedWorktreePath ? { keepWorktreeOnStop } : {}),
    ...(peerAtt
      ? {
          roomId: peerAtt.roomId,
          roomAlias: peerAtt.alias,
          ...(peerAtt.role ? { roomRole: peerAtt.role } : {}),
          peerTransport: peerAtt.transport,
          ...(peerAtt.mcpRuntime ? { peerMcpRuntime: peerAtt.mcpRuntime } : {}),
          ...(peerAtt.initialBriefPrefix ? { pendingHandoffPrefix: peerAtt.initialBriefPrefix } : {})
        }
      : {}),
    ...(caller.sessionId ? { ownerSessionId: caller.sessionId } : {}),
    ...(caller.runId ? { ownerRunId: caller.runId } : {}),
    ...(caller.agentId ? { ownerAgentId: caller.agentId } : {}),
    ...(resumeSessionId ? { externalSessionId: resumeSessionId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    permissionMode,
    interactionMode,
    serviceTier,
    ...(sandbox ? { sandbox } : {}),
    ...(customExecutableId ? { customExecutableId } : {}),
    ...(customEnv ? { customEnv } : {}),
    extraArgs,
    createdAt: now,
    updatedAt: now,
    executionSettled: false,
    truncatedLog: false,
    nextSeq: 1,
    completedTurns: 0,
    events: [],
    turns: [],
    coldHistory: createEmptyColdHistory(),
    blockIndex: new Map(),
    blockFullText: new Map(),
    blockFullTextBytes: 0,
    blockOmitEmitAt: new Map(),
    pendingInterventions: [],
    queue: [],
    queuePaused: false,
    currentTurnAssistantText: "",
    lastAssistantText: "",
    lastActivitySummary: `启动 ${ENGINE_CAPABILITIES[input.engine].displayName}…`,
    rawStdoutTail: "",
    rawStderrTail: "",
    stdoutLineBuffer: "",
    stderrLineBuffer: "",
    writeChain: Promise.resolve(),
    waiters: new Set(),
    readerActive: false,
    interactiveIdleGeneration: 0,
    deltaSeq: 0,
    pendingDeltas: [],
    recentDeltas: [],
    recentDeltasBytes: 0,
    lastRailFingerprint: "",
    drainingQueue: false
  };
  sessions.set(cliSessionId, session);
  const prevFocused = focusedCliSessionId ? sessions.get(focusedCliSessionId) : undefined;
  const prevFocusedBusy =
    Boolean(prevFocused) &&
    !prevFocused!.executionSettled &&
    (prevFocused!.status === "running" || prevFocused!.status === "starting" || prevFocused!.status === "needs_intervention");
  const shouldFocusNew = !focusedCliSessionId || options.autoFocus || !prevFocusedBusy;
  if (shouldFocusNew) {
    focusedCliSessionId = cliSessionId;
  }
  // Immediately announce the newly created session (including Agent-dispatched CLIs) so open
  // Sidecar/Transcript views render "启动中" within milliseconds without waiting for engine handshake.
  pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
  if (shouldFocusNew) {
    void lifecycleContext?.events
      .emit("focus.changed", { focusedCliSessionId: cliSessionId })
      .catch(() => undefined);
  }

  try {
    await launchEngineProcess(session, callContext, {
      ...(prompt ? { prompt } : {}),
      ...(resumeSessionId ? { resumeSessionId } : {}),
      turnTrigger: resumeSessionId ? "resume" : "initial",
      ...(clientMsgId ? { clientMsgId } : {}),
      ...(attachments ? { attachments } : {})
    });
  } catch (launchError) {
    if (managedWorktreePath && launchError instanceof ExternalCliPreDispatchError) {
      await removeManagedGitWorktree(callContext.process, caller.workspace, managedWorktreePath).catch(() => undefined);
    }
    throw launchError;
  }

  if (unsupportedOptions.length > 0) {
    recordEvent(
      session,
      "protocol.notice",
      `Unsupported options for ${engineCap.displayName}: ${unsupportedOptions.map((u) => u.option).join(", ")}`,
      { unsupportedOptions }
    );
  }

  const unsupportedFields =
    unsupportedOptions.length > 0
      ? {
          unsupported: true,
          unsupportedOptions,
          degradedReason: unsupportedOptions.map((u) => u.reason).join(" ")
        }
      : {};

  if (waitMs > 0) {
    const waited = await waitForSession(session, {
      until: "turn_or_intervention",
      afterSeq: 0,
      timeoutMs: waitMs,
      eventLimit: 50,
      signal: callContext.signal
    });
    const stillRunningAfterInitialWait =
      waited.reason === "timeout" && !session.executionSettled && !isTerminalCliStatus(session.status);
    const autoSub = waited.reason === "timeout"
      ? maybeAutoSubscribeFields(session, caller, input.autoSubscribe, 0)
      : {};
    return {
      ...waited,
      ...(stillRunningAfterInitialWait ? { reason: "running", initialWaitElapsed: true } : {}),
      ...autoSub,
      ...unsupportedFields
    };
  }

  const autoSub = maybeAutoSubscribeFields(session, caller, input.autoSubscribe, 0);
  return {
    ...toSummary(session),
    ...autoSub,
    ...unsupportedFields,
    recentEvents: session.events.slice(-10)
  };
}

function requireActiveOrPromotedSession(cliSessionId: string, allowPromoteHistory = false): SessionRecord {
  const existing = sessions.get(cliSessionId);
  if (existing) return existing;
  if (allowPromoteHistory) {
    const historical = historyRecords.get(cliSessionId);
    if (historical) return promoteHistorySession(historical);
  }
  throw new ExternalCliPreDispatchError(`Managed CLI session not found: ${cliSessionId}`);
}

async function handleWait(
  input: Record<string, unknown>,
  caller: CallerMetadata,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(input.cliSessionId);
  if (!cliSessionId) throw new Error("cliSessionId is required.");
  const liveSession = sessions.get(cliSessionId);
  if (!liveSession) {
    const historical = historyRecords.get(cliSessionId);
    if (historical) {
      return {
        ok: true,
        pending: false,
        origin: "history",
        cliSessionId,
        reason: "settled",
        nextAfterSeq: 0,
        summary: historyToSummary(historical),
        events: []
      };
    }
    throw new Error(`Managed CLI session not found: ${cliSessionId}`);
  }
  const session = liveSession;
  const until: WaitUntilMode =
    input.until === "change" || input.until === "settled" ? input.until : "turn_or_intervention";
  const explicitTimeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? input.timeoutMs : undefined;
  // Event-driven subscribe is the default inside Agent Runs (caller.runId present) unless the caller
  // explicitly requests mode='block' or passes a short bounded inline timeoutMs (<= 15s).
  // Direct host/view calls without caller.runId cannot receive session.wake and stay on bounded block.
  const mode: "block" | "subscribe" =
    input.mode === "block"
      ? "block"
      : input.mode === "subscribe"
        ? "subscribe"
        : caller.runId && (explicitTimeoutMs === undefined || explicitTimeoutMs > 15_000)
          ? "subscribe"
          : "block";
  const afterSeq =
    typeof input.afterSeq === "number" && Number.isFinite(input.afterSeq) && input.afterSeq >= 0
      ? Math.floor(input.afterSeq)
      : undefined;
  const eventLimit = asBoundedInt(input.eventLimit, 50, 1, 200);

  if (mode === "subscribe") {
    const effectiveAfterSeq = afterSeq ?? Math.max(0, session.nextSeq - 1);
    const immediateRaw = evaluateWaitCondition(session, until, effectiveAfterSeq);
    if (immediateRaw) {
      const reason = normalizeSubscriptionReason(immediateRaw, session);
      const events = buildBoundedSubscriptionEvents(session, effectiveAfterSeq, eventLimit);
      return {
        ok: true,
        pending: false,
        cliSessionId: session.cliSessionId,
        reason,
        nextAfterSeq: Math.max(0, session.nextSeq - 1),
        summary: toSummary(session),
        events
      };
    }

    const registered = registerOrReuseWaitSubscription(session, caller, {
      until,
      afterSeq: effectiveAfterSeq,
      eventLimit
    });
    return {
      ok: true,
      pending: true,
      subscriptionId: registered.subscriptionId,
      waitRef: registered.waitRef,
      taskRef: registered.taskRef,
      wakeMode: "event_push",
      cliSessionId: session.cliSessionId,
      reason: "subscribed",
      nextAfterSeq: registered.afterSeq,
      resume: { until, afterSeq: registered.afterSeq },
      summary: toSummary(session)
    };
  }

  // Inside Agent Runs, cap inline blocking wait to AGENT_INLINE_BLOCK_CAP_MS (30s) so parallel CLIs
  // never pin RPC/execution slots for minutes; auto-upgrade to an event-push subscription on timeout.
  const requestedTimeoutMs = asBoundedInt(input.timeoutMs, caller.runId ? 15_000 : 60_000, 100, 870_000);
  const inlineBlockCapped = Boolean(caller.runId && requestedTimeoutMs > AGENT_INLINE_BLOCK_CAP_MS);
  const timeoutMs = inlineBlockCapped ? AGENT_INLINE_BLOCK_CAP_MS : requestedTimeoutMs;
  const waited = await waitForSession(session, {
    until,
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    timeoutMs,
    eventLimit,
    signal: callContext.signal
  });
  if (caller.runId && waited.reason === "timeout" && !session.executionSettled && !isTerminalCliStatus(session.status)) {
    const registered = registerOrReuseWaitSubscription(session, caller, {
      until,
      afterSeq: afterSeq ?? Math.max(0, session.nextSeq - 1),
      eventLimit
    });
    return {
      ...waited,
      subscriptionId: registered.subscriptionId,
      waitRef: registered.waitRef,
      taskRef: registered.taskRef,
      wakeMode: "event_push",
      ...(inlineBlockCapped ? { inlineBlockCappedMs: AGENT_INLINE_BLOCK_CAP_MS } : {}),
      wakeGuidance:
        "Inline wait window elapsed; auto-subscribed (event_push). Do not loop PluginCoTreeExternalCliWait(mode='block'): park via Task({ action: 'wait', targets: [waitRef] }) or finish your turn to auto-wake."
    };
  }
  return waited;
}

async function handleSteer(
  input: Record<string, unknown>,
  callContext: PluginServiceContext,
  caller?: CallerMetadata
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(input.cliSessionId);
  if (!cliSessionId) throw new Error("cliSessionId is required.");
  const message = asNonEmptyString(input.message);
  if (!message) throw new Error("message is required.");
  const strategy: CliSteerStrategy =
    input.strategy === "in_turn" ||
    input.strategy === "next_turn" ||
    input.strategy === "interrupt_and_resume" ||
    input.strategy === "queue"
      ? input.strategy
      : "auto";
  const requestedModel = asNonEmptyString(input.model);
  const requestedEffort = isCliReasoningEffort(input.reasoningEffort) ? input.reasoningEffort : undefined;
  const requestedPerm = isCliPermissionMode(input.permissionMode) ? input.permissionMode : undefined;
  const requestedInteraction = isCliInteractionMode(input.interactionMode) ? input.interactionMode : undefined;
  const requestedTier = isCliServiceTier(input.serviceTier) ? input.serviceTier : undefined;
  const attachments = parseAttachments(input.attachments);
  const clientMsgId = asNonEmptyString(input.clientMsgId);
  const fromQueue = input._fromQueue === true;
  const fromPeer = input._fromPeer === true;

  const session = requireActiveOrPromotedSession(cliSessionId, true);
  const engineCap = ENGINE_CAPABILITIES[session.engine];
  const unsupportedOptions = evaluateUnsupportedRequestOptions(session.engine, {
    ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
    ...(requestedTier === "fast" ? { serviceTier: "fast" } : {}),
    ...(requestedInteraction === "plan" ? { interactionMode: "plan" } : {}),
    ...(attachments ? { attachments } : {})
  });
  const effectiveEffort = engineCap.supportsReasoningEffort ? requestedEffort : undefined;
  const effectiveTier = engineCap.supportsFastMode ? requestedTier : requestedTier === "default" ? "default" : undefined;
  const effectiveInteraction = engineCap.planMode ? requestedInteraction : requestedInteraction === "default" ? "default" : undefined;
  const effectiveAttachments = engineCap.supportsImageAttachments ? attachments : undefined;
  const unsupportedFields =
    unsupportedOptions.length > 0
      ? {
          unsupported: true,
          unsupportedOptions
        }
      : {};

  // Queue-vs-Steer + turn-boundary safe provider slash commands + honest midTurnSteer degradation:
  const isBusy =
    session.status === "running" ||
    session.status === "needs_intervention" ||
    session.status === "starting" ||
    session.status === "interrupting";
  const isProviderSlashWhileBusy = isBusy && message.startsWith("/") && strategy !== "interrupt_and_resume";
  const degradedMidTurnToQueue =
    isBusy && !engineCap.midTurnSteer && (strategy === "auto" || strategy === "in_turn");
  if (
    degradedMidTurnToQueue ||
    (strategy === "queue" && (isBusy || session.queuePaused || session.queue.length > 0)) ||
    isProviderSlashWhileBusy
  ) {
    const queueItem: CliQueuedMessage = {
      id: `q_${randomUUID().slice(0, 8)}`,
      message,
      strategy: strategy === "queue" || degradedMidTurnToQueue ? "next_turn" : strategy,
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      ...(requestedPerm ? { permissionMode: requestedPerm } : {}),
      ...(effectiveInteraction ? { interactionMode: effectiveInteraction } : {}),
      ...(effectiveTier ? { serviceTier: effectiveTier } : {}),
      ...(effectiveAttachments ? { attachments: effectiveAttachments } : {}),
      createdAt: new Date().toISOString()
    };
    session.queue.push(queueItem);
    pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: session.queuePaused }, true);
    const degradedReason = degradedMidTurnToQueue
      ? `${engineCap.displayName} does not support mid-turn steering (midTurnSteer=false); automatically degraded from '${strategy}' to 'queue' for the next turn. Pass strategy='interrupt_and_resume' to cancel the active turn immediately.`
      : undefined;
    recordEvent(
      session,
      "queue.updated",
      degradedReason ?? `已加入等待队列 (#${session.queue.length}): ${truncateText(message, 120)}`,
      {
        queueId: queueItem.id,
        queuedCount: session.queue.length,
        ...(degradedReason ? { degradedReason, requestedStrategy: strategy, effectiveStrategy: "queue" } : {})
      }
    );
    return {
      delivered: false,
      queued: true,
      queueItem,
      deliveryMode: degradedMidTurnToQueue ? "degraded.queued" : "queued",
      requestedStrategy: strategy,
      effectiveStrategy: "queue",
      ...(degradedReason ? { degradedReason } : {}),
      ...unsupportedFields,
      ...toSummary(session)
    };
  }

  const opResult: Record<string, unknown> = await withSessionMutationGate<Record<string, unknown>>(cliSessionId, async () => {
    clearInteractiveIdleTimer(session);
    const previousModel = session.model;
    const previousEffort = session.reasoningEffort;
    const modelChanged = Boolean(requestedModel && requestedModel !== session.model);
    const effortChanged = Boolean(effectiveEffort && effectiveEffort !== session.reasoningEffort);
    const permChanged = Boolean(requestedPerm && requestedPerm !== session.permissionMode);
    const interactionChanged = Boolean(effectiveInteraction && effectiveInteraction !== session.interactionMode);
    const tierChanged = Boolean(effectiveTier && effectiveTier !== session.serviceTier);

    if (requestedModel) {
      session.model = requestedModel;
      recordObservedModel(session.engine, requestedModel);
    }
    if (effectiveEffort) session.reasoningEffort = effectiveEffort;
    if (requestedPerm) {
      session.permissionMode = requestedPerm;
      session.approvalPolicy = undefined;
    }
    if (effectiveInteraction) session.interactionMode = effectiveInteraction;
    if (effectiveTier) session.serviceTier = effectiveTier;
    if (unsupportedOptions.length > 0) {
      recordEvent(
        session,
        "protocol.notice",
        `Unsupported steer options for ${engineCap.displayName}: ${unsupportedOptions.map((u) => u.option).join(", ")}`,
        { unsupportedOptions }
      );
    }

    const switchSummary =
      modelChanged || effortChanged
        ? `已切换模型配置：${previousModel ?? "默认"}${previousEffort ? ` (${previousEffort})` : ""} → ${session.model ?? "默认"}${session.reasoningEffort ? ` (${session.reasoningEffort})` : ""}`
        : undefined;

    const trigger: CliTranscriptTurn["trigger"] = fromPeer
      ? "peer"
      : fromQueue
        ? "queued"
        : session.turns.length === 0 && session.coldHistory.totalTurnCount === 0
          ? "initial"
          : "steer";

    // 1. Codex interactive via shared `CodexSharedHost`
    if (session.engine === "codex" && session.mode === "interactive") {
      const alive =
        Boolean(session.codexHost && !session.codexHost.retired) &&
        !session.executionSettled &&
        !isTerminalCliStatus(session.status) &&
        session.status !== "starting";

      if (!alive) {
        if (!session.externalSessionId) {
          throw new ExternalCliPreDispatchError("Codex session has exited and has no persisted threadId to resume.");
        }
        await launchEngineProcess(session, callContext, {
          prompt: message,
          resumeSessionId: session.externalSessionId,
          turnTrigger: "resume",
          ...(clientMsgId ? { clientMsgId } : {}),
          ...(attachments ? { attachments } : {})
        });
        if (switchSummary) {
          const { block } = getOrCreateBlock(session, `model-switch:${session.turns.length}`, "notice", "模型切换");
          block.status = "completed";
          replaceBlockText(session, block, switchSummary, new Date().toISOString());
        }
        recordEvent(session, "steer.sent", `Resumed Codex thread and sent steering: ${truncateText(message, 200)}`, {
          deliveryMode: "codex.respawn_resume",
          ...(session.model ? { model: session.model } : {}),
          ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {})
        });
        return { delivered: true, deliveryMode: "codex.respawn_resume", ...toSummary(session) };
      }

      const host = session.codexHost!;
      const threadId = session.externalSessionId;
      if (!threadId) throw new ExternalCliPreDispatchError("Codex session does not have an active threadId yet.");

      if (
        session.activeTurnId &&
        (strategy === "interrupt_and_resume" || modelChanged || effortChanged || interactionChanged)
      ) {
        await host.interruptTurn(callContext, threadId, session.activeTurnId);
        await waitForSession(session, {
          until: "turn_or_intervention",
          afterSeq: session.nextSeq - 1,
          timeoutMs: 6_000,
          eventLimit: 10,
          signal: callContext.signal
        });
      }

      if (
        session.activeTurnId &&
        !modelChanged &&
        !effortChanged &&
        !interactionChanged &&
        (strategy === "auto" || strategy === "in_turn")
      ) {
        const turnsBefore = session.completedTurns;
        const expectedTurnId = session.activeTurnId;
        try {
          const steerRes = await host.steerTurn(callContext, {
            threadId,
            expectedTurnId,
            text: buildEffectivePromptWithHandoff(session, message),
            ...(tierChanged ? { serviceTier: session.serviceTier } : {}),
            ...(attachments ? { attachments } : {})
          });
          if (session.completedTurns === turnsBefore && !isTerminalCliStatus(session.status)) {
            session.activeTurnId = steerRes.turnId;
            session.lastError = undefined;
            if (session.pendingInterventions.length === 0) session.status = "running";
          }
          appendMidTurnSteerBlock(session, message, "codex.turn_steer", attachments, clientMsgId);
          recordEvent(session, "steer.sent", `Codex mid-turn steer sent: ${truncateText(message, 200)}`, {
            deliveryMode: "codex.turn_steer",
            turnId: steerRes.turnId
          });
          return { delivered: true, deliveryMode: "codex.turn_steer", ...toSummary(session) };
        } catch (error) {
          if (strategy === "in_turn") throw error;
        }
      }

      const resolvedCwd = path.resolve(session.executionWorkspace, session.cwdRelative);
      const turnsBefore = session.completedTurns;
      session.status = "running";
      session.lastError = undefined;
      session.currentTurnAssistantText = "";
      const createdTurn = startTranscriptTurn(session, trigger, message, {
        ...(clientMsgId ? { clientMsgId } : {}),
        ...(attachments ? { attachments } : {})
      });
      await Promise.race([
        captureTurnBeforeCheckpoint(session, createdTurn, callContext),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000))
      ]);
      if (switchSummary) {
        const { block } = getOrCreateBlock(session, `model-switch:${session.turns.length}`, "notice", "模型切换");
        block.status = "completed";
        replaceBlockText(session, block, switchSummary, new Date().toISOString());
      }
      try {
        const turnRes = await host.startTurn(callContext, {
          threadId,
          text: buildEffectivePromptWithHandoff(session, message),
          resolvedCwd,
          permissionMode: session.permissionMode,
          interactionMode: session.interactionMode,
          ...(session.approvalPolicy ? { approvalPolicyOverride: session.approvalPolicy } : {}),
          ...(session.model ? { model: session.model } : {}),
          ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {}),
          serviceTier: session.serviceTier,
          ...(attachments ? { attachments } : {})
        });
        if (turnRes.turnId && session.completedTurns === turnsBefore && !isTerminalCliStatus(session.status)) {
          session.activeTurnId = turnRes.turnId;
          if (!createdTurn.turnId) createdTurn.turnId = turnRes.turnId;
        }
        const deliveryMode =
          modelChanged || effortChanged
            ? "codex.turn_start_model_switch"
            : strategy === "interrupt_and_resume"
              ? "codex.interrupt_and_start"
              : "codex.turn_start";
        recordEvent(session, "steer.sent", switchSummary ?? `Codex follow-up turn started: ${truncateText(message, 200)}`, {
          deliveryMode,
          ...(turnRes.turnId ? { turnId: turnRes.turnId } : {}),
          ...(session.model ? { model: session.model } : {}),
          ...(session.reasoningEffort ? { reasoningEffort: session.reasoningEffort } : {})
        });
        return { delivered: true, deliveryMode, ...toSummary(session) };
      } catch (error) {
        const friendly = formatCliOperationError(session.engine, error instanceof Error ? error.message : String(error));
        const failedAt = new Date().toISOString();
        session.lastError = friendly;
        if (!session.executionSettled && !isTerminalCliStatus(session.status)) session.status = "idle";
        createdTurn.status = "failed";
        createdTurn.endedAt = failedAt;
        createdTurn.durationMs = Math.max(0, Date.parse(failedAt) - Date.parse(createdTurn.startedAt));
        createdTurn.blocks.push({
          id: `blk_${createdTurn.turnIndex}_err_${randomUUID().slice(0, 6)}`,
          turnIndex: createdTurn.turnIndex,
          kind: "notice",
          status: "failed",
          title: "发送指令失败",
          text: friendly,
          startedAt: failedAt,
          updatedAt: failedAt
        });
        pushDelta(session, { kind: "turn.upsert", turn: projectTurnForWire(session, createdTurn) }, true);
        pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
        schedulePersist({ sessionId: session.cliSessionId });
        throw new Error(friendly);
      }
    }

    // 2. Claude Code interactive via `@anthropic-ai/claude-agent-sdk`
    if (session.engine === "claude" && session.mode === "interactive") {
      const alive =
        Boolean(session.claudeSession) &&
        !session.executionSettled &&
        !isTerminalCliStatus(session.status) &&
        session.status !== "starting";

      if (alive) {
        const sdk = session.claudeSession!;
        if (modelChanged || effortChanged || permChanged || interactionChanged) {
          await sdk.setLiveModes({
            ...(modelChanged ? { model: session.model } : {}),
            ...(effortChanged ? { reasoningEffort: session.reasoningEffort } : {}),
            ...(permChanged ? { permissionMode: session.permissionMode } : {}),
            ...(interactionChanged ? { interactionMode: session.interactionMode } : {})
          });
        }

        if (session.status === "running" && strategy === "interrupt_and_resume") {
          await sdk.interrupt();
          await waitForSession(session, {
            until: "turn_or_intervention",
            afterSeq: session.nextSeq - 1,
            timeoutMs: 6_000,
            eventLimit: 10,
            signal: callContext.signal
          });
        }

        if (session.status === "running" && (strategy === "auto" || strategy === "in_turn")) {
          sdk.sendUserMessage(buildEffectivePromptWithHandoff(session, message), {
            priority: "next",
            ...(attachments ? { attachments } : {})
          });
          appendMidTurnSteerBlock(session, message, "claude.sdk_priority_next", attachments, clientMsgId);
          recordEvent(session, "steer.sent", `Claude SDK mid-turn steer sent: ${truncateText(message, 200)}`, {
            deliveryMode: "claude.sdk_priority_next"
          });
          return { delivered: true, deliveryMode: "claude.sdk_priority_next", ...toSummary(session) };
        }

        session.status = "running";
        session.lastError = undefined;
        session.currentTurnAssistantText = "";
        const createdTurn = startTranscriptTurn(session, trigger, message, {
          ...(clientMsgId ? { clientMsgId } : {}),
          ...(attachments ? { attachments } : {})
        });
        await Promise.race([
          captureTurnBeforeCheckpoint(session, createdTurn, callContext),
          new Promise<void>((resolve) => setTimeout(resolve, 180))
        ]);
        if (switchSummary) {
          const { block } = getOrCreateBlock(session, `model-switch:${session.turns.length}`, "notice", "模型切换");
          block.status = "completed";
          replaceBlockText(session, block, switchSummary, new Date().toISOString());
        }
        sdk.sendUserMessage(buildEffectivePromptWithHandoff(session, message), {
          ...(attachments ? { attachments } : {})
        });
        const deliveryMode =
          modelChanged || effortChanged ? "claude.sdk_live_model_switch" : "claude.stream_json_user";
        recordEvent(session, "steer.sent", switchSummary ?? `Claude SDK message sent: ${truncateText(message, 200)}`, {
          deliveryMode
        });
        return { delivered: true, deliveryMode, ...toSummary(session) };
      }

      if (session.externalSessionId) {
        await launchEngineProcess(session, callContext, {
          prompt: message,
          resumeSessionId: session.externalSessionId,
          turnTrigger: "resume",
          ...(clientMsgId ? { clientMsgId } : {}),
          ...(attachments ? { attachments } : {})
        });
        recordEvent(session, "steer.sent", `Respawned Claude SDK with resume: ${truncateText(message, 200)}`, {
          deliveryMode: "claude.respawn_resume"
        });
        return { delivered: true, deliveryMode: "claude.respawn_resume", ...toSummary(session) };
      }
      throw new ExternalCliPreDispatchError("Claude session has exited and has no captured external session ID to resume.");
    }

    // 3. Universal ACP engines
    if (isAcpEngine(session.engine) && session.mode === "interactive") {
      const alive =
        Boolean(session.acpSession && !session.acpSession.closed) &&
        !session.executionSettled &&
        !isTerminalCliStatus(session.status);

      if (alive) {
        const acp = session.acpSession!;
        if (permChanged) acp.setPermissionMode(session.permissionMode);
        if (modelChanged && session.model) await acp.setModel(callContext, session.model).catch(() => undefined);
        if (effortChanged && session.reasoningEffort) {
          await acp.setReasoningEffort(callContext, session.reasoningEffort).catch(() => undefined);
        }
        if (interactionChanged) await acp.setMode(callContext, session.interactionMode).catch(() => undefined);

        let interruptedMidTurn = false;
        if (session.status === "running" && strategy === "interrupt_and_resume") {
          interruptedMidTurn = true;
          await acp.cancelTurn(callContext);
          await waitForSession(session, {
            until: "turn_or_intervention",
            afterSeq: session.nextSeq - 1,
            timeoutMs: 6_000,
            eventLimit: 10,
            signal: callContext.signal
          });
        }

        session.status = "running";
        session.lastError = undefined;
        session.currentTurnAssistantText = "";
        const createdTurn = startTranscriptTurn(session, trigger, message, {
          ...(clientMsgId ? { clientMsgId } : {}),
          ...(effectiveAttachments ? { attachments: effectiveAttachments } : {})
        });
        await Promise.race([
          captureTurnBeforeCheckpoint(session, createdTurn, callContext),
          new Promise<void>((resolve) => setTimeout(resolve, 180))
        ]);
        await acp.sendPrompt(callContext, buildEffectivePromptWithHandoff(session, message), effectiveAttachments);
        recordEvent(session, "steer.sent", `${session.engine} ACP prompt sent: ${truncateText(message, 200)}`, {
          deliveryMode: `${session.engine}.acp_prompt`,
          effectiveStrategy: interruptedMidTurn ? "interrupt_and_resume" : "next_turn"
        });
        return {
          delivered: true,
          deliveryMode: `${session.engine}.acp_prompt`,
          requestedStrategy: strategy,
          effectiveStrategy: interruptedMidTurn ? "interrupt_and_resume" : "next_turn",
          ...(interruptedMidTurn && !engineCap.midTurnSteer
            ? {
                degradedReason: `${engineCap.displayName} does not support mid-turn steering; cancelled active turn and started follow-up turn.`
              }
            : {}),
          ...unsupportedFields,
          ...toSummary(session)
        };
      }

      await launchEngineProcess(session, callContext, {
        prompt: message,
        ...(session.externalSessionId ? { resumeSessionId: session.externalSessionId } : {}),
        turnTrigger: session.externalSessionId ? "resume" : "steer",
        ...(clientMsgId ? { clientMsgId } : {}),
        ...(effectiveAttachments ? { attachments: effectiveAttachments } : {})
      });
      return {
        delivered: true,
        deliveryMode: `${session.engine}.acp_respawn`,
        requestedStrategy: strategy,
        effectiveStrategy: "next_turn",
        ...unsupportedFields,
        ...toSummary(session)
      };
    }

    // 4. Antigravity interactive
    if (session.engine === "antigravity" && session.mode === "interactive") {
      const alive = !session.executionSettled && !isTerminalCliStatus(session.status) && session.status !== "starting";
      const appliedFlags = session.antigravitySpawnFlags;
      const agyPermOrInteractionDrifted = Boolean(
        appliedFlags &&
          (appliedFlags.permissionMode !== session.permissionMode ||
            appliedFlags.interactionMode !== session.interactionMode)
      );
      const agyModelDrifted = Boolean(appliedFlags && appliedFlags.model !== session.model);
      const agyFlagsChanged =
        modelChanged || effortChanged || permChanged || interactionChanged || agyPermOrInteractionDrifted || agyModelDrifted;

      if (alive && agyFlagsChanged && session.externalSessionId) {
        markActiveTurnInterrupted(session);
        const stopSnap = await callContext.process.stop(session.processId);
        if (stopSnap.executionSettled !== true) {
          throw new Error(`Antigravity process ${session.processId} stop did not confirm execution settlement.`);
        }
        session.executionSettled = true;
        await launchEngineProcess(session, callContext, {
          prompt: message,
          resumeSessionId: session.externalSessionId,
          turnTrigger: "resume",
          ...(clientMsgId ? { clientMsgId } : {}),
          ...(attachments ? { attachments } : {})
        });
        const deliveryMode =
          modelChanged || effortChanged || agyModelDrifted
            ? "antigravity.respawn_model_switch"
            : "antigravity.respawn_mode_switch";
        recordEvent(
          session,
          "steer.sent",
          switchSummary ??
            `已切换 Antigravity 权限/交互模式 (${session.permissionMode}/${session.interactionMode}) 并续聊。`,
          {
            deliveryMode,
            permissionMode: session.permissionMode,
            interactionMode: session.interactionMode,
            ...(session.model ? { model: session.model } : {})
          }
        );
        return {
          delivered: true,
          deliveryMode,
          requestedStrategy: strategy,
          effectiveStrategy: "next_turn",
          ...unsupportedFields,
          ...toSummary(session)
        };
      }

      const agyBusy =
        session.status === "running" ||
        session.status === "needs_intervention" ||
        session.status === "interrupting";
      if (alive && strategy === "interrupt_and_resume" && agyBusy) {
        if (!session.externalSessionId) {
          throw new ExternalCliPreDispatchError(
            "Antigravity session has not emitted a conversation ID yet; wait briefly or stop the session before retrying."
          );
        }
        markActiveTurnInterrupted(session);
        const stopSnap = await callContext.process.stop(session.processId);
        if (stopSnap.executionSettled !== true) {
          throw new Error(`Antigravity process ${session.processId} stop did not confirm execution settlement.`);
        }
        session.executionSettled = true;
        await launchEngineProcess(session, callContext, {
          prompt: message,
          resumeSessionId: session.externalSessionId,
          turnTrigger: "resume",
          ...(clientMsgId ? { clientMsgId } : {}),
          ...(attachments ? { attachments } : {})
        });
        recordEvent(session, "steer.sent", `Antigravity interrupted and resumed with steer: ${truncateText(message, 200)}`, {
          deliveryMode: "antigravity.restart_resume",
          effectiveStrategy: "interrupt_and_resume"
        });
        return {
          delivered: true,
          deliveryMode: "antigravity.restart_resume",
          requestedStrategy: strategy,
          effectiveStrategy: "interrupt_and_resume",
          ...unsupportedFields,
          ...toSummary(session)
        };
      }

      if (alive) {
        session.status = "running";
        session.lastError = undefined;
        session.currentTurnAssistantText = "";
        const createdTurn = startTranscriptTurn(session, trigger, message, {
          ...(clientMsgId ? { clientMsgId } : {}),
          ...(attachments ? { attachments } : {})
        });
        await Promise.race([
          captureTurnBeforeCheckpoint(session, createdTurn, callContext),
          new Promise<void>((resolve) => setTimeout(resolve, 180))
        ]);
        const notes = (attachments ?? []).map((a) => `[Attached file: ${a.fileName} -> ${a.path}]`).join("\n");
        const modePrefix = session.interactionMode === "plan" ? "[Plan Mode: Propose a detailed implementation plan before making edits.]\n\n" : "";
        const finalText = [notes, modePrefix + buildEffectivePromptWithHandoff(session, message)]
          .filter(Boolean)
          .join("\n\n");
        await writeSessionStdin(session, callContext.process, buildAntigravityUserFrame(finalText));
        recordEvent(session, "steer.sent", `antigravity stream-json steer sent: ${truncateText(message, 200)}`, {
          deliveryMode: "antigravity.stream_json_user"
        });
        return {
          delivered: true,
          deliveryMode: "antigravity.stream_json_user",
          requestedStrategy: strategy,
          effectiveStrategy: strategy === "in_turn" ? "in_turn" : "next_turn",
          ...unsupportedFields,
          ...toSummary(session)
        };
      }

      if (session.externalSessionId) {
        await launchEngineProcess(session, callContext, {
          prompt: message,
          resumeSessionId: session.externalSessionId,
          turnTrigger: "resume",
          ...(clientMsgId ? { clientMsgId } : {}),
          ...(effectiveAttachments ? { attachments: effectiveAttachments } : {})
        });
        return {
          delivered: true,
          deliveryMode: "antigravity.respawn_resume",
          requestedStrategy: strategy,
          effectiveStrategy: "next_turn",
          ...unsupportedFields,
          ...toSummary(session)
        };
      }
      throw new ExternalCliPreDispatchError("antigravity session has exited and has no captured external session ID to resume.");
    }

    // 5. Generic oneshot respawn
    if (!session.executionSettled && strategy === "interrupt_and_resume") {
      const stopSnap = await callContext.process.stop(session.processId);
      if (stopSnap.executionSettled !== true) {
        throw new Error(`Process ${session.processId} stop did not confirm execution settlement.`);
      }
      session.executionSettled = true;
    }
    if (!session.executionSettled) {
      throw new ExternalCliPreDispatchError(
        `Engine '${session.engine}' in '${session.mode}' mode does not support in-turn steering; use strategy='interrupt_and_resume' or stop first.`
      );
    }
    await launchEngineProcess(session, callContext, {
      prompt: message,
      turnTrigger: "steer",
      ...(clientMsgId ? { clientMsgId } : {}),
      ...(attachments ? { attachments } : {})
    });
    return { delivered: true, deliveryMode: "generic.respawn", effectiveStrategy: "next_turn", ...toSummary(session) };
  });
  const autoSub = maybeAutoSubscribeFields(session, caller, input.autoSubscribe, Math.max(0, session.nextSeq - 1));
  return {
    ...opResult,
    ...autoSub,
    ...(opResult.effectiveStrategy ? {} : { effectiveStrategy: strategy === "auto" ? "next_turn" : strategy }),
    ...unsupportedFields
  };
}

async function handleRespond(
  input: Record<string, unknown>,
  callContext: PluginServiceContext,
  caller?: CallerMetadata
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(input.cliSessionId);
  if (!cliSessionId) throw new ExternalCliPreDispatchError("cliSessionId is required.");
  const session = requireActiveOrPromotedSession(cliSessionId, true);
  if (session.executionSettled || isTerminalCliStatus(session.status)) {
    throw new ExternalCliPreDispatchError(`CLI session ${cliSessionId} is already settled (${session.status}).`);
  }

  const interventionId = asNonEmptyString(input.interventionId);
  const index = interventionId
    ? session.pendingInterventions.findIndex((item) => item.id === interventionId)
    : 0;
  if (index < 0 || !session.pendingInterventions[index]) {
    throw new ExternalCliPreDispatchError(
      interventionId
        ? `Pending intervention not found: ${interventionId}`
        : `Session ${cliSessionId} has no pending interventions.`
    );
  }

  const hasLiveChannel =
    session.engine === "codex" && session.mode === "interactive"
      ? Boolean(session.codexHost && !session.codexHost.retired)
      : session.engine === "claude" && session.mode === "interactive"
        ? Boolean(session.claudeSession)
        : isAcpEngine(session.engine) && session.mode === "interactive"
          ? Boolean(session.acpSession && !session.acpSession.closed)
          : Boolean(session.readerActive && session.processId && session.processId !== "settled-history");
  if (!hasLiveChannel) {
    throw new ExternalCliPreDispatchError(
      `Session ${cliSessionId} has a recovered pending intervention but no live interactive process channel; resume or restart the session before responding.`
    );
  }

  const intervention = session.pendingInterventions[index]!;
  const decisionRaw = input.decision;
  const decision: CliApprovalDecision | undefined =
    decisionRaw === "accept" ||
    decisionRaw === "accept_for_session" ||
    decisionRaw === "decline" ||
    decisionRaw === "cancel"
      ? decisionRaw
      : undefined;
  const optionId = asNonEmptyString(input.optionId);
  const answers =
    input.answers && typeof input.answers === "object" && !Array.isArray(input.answers)
      ? (input.answers as Record<string, string | string[]>)
      : undefined;
  const text = typeof input.text === "string" ? input.text : undefined;

  let degradedMode: string | undefined;
  let degradedReason: string | undefined;

  if (session.engine === "codex" && session.codexHost) {
    const resultPayload = buildCodexInterventionResponse(intervention, {
      ...(decision ? { decision } : {}),
      ...(answers ? { answers } : {}),
      ...(text !== undefined ? { text } : {})
    });
    await session.codexHost.sendResponse(callContext.process, intervention.requestId, resultPayload);
  } else if (session.engine === "claude" && session.claudeSession) {
    const ok = session.claudeSession.resolveIntervention(intervention.id, {
      ...(decision ? { decision } : {}),
      ...(answers ? { answers } : {}),
      ...(text !== undefined ? { text } : {})
    });
    if (!ok) {
      throw new Error(`Claude SDK pending permission already settled: ${intervention.id}`);
    }
  } else if (session.acpSession) {
    await session.acpSession.respondToIntervention(callContext, intervention, {
      ...(decision ? { decision } : {}),
      ...(optionId ? { optionId } : {}),
      ...(answers ? { answers } : {}),
      ...(text !== undefined ? { text } : {})
    });
  } else if (session.engine === "antigravity") {
    if (!text) {
      return {
        resolved: false,
        unsupported: true,
        capability: "structuredApprovals",
        interventionId: intervention.id,
        reason: "Antigravity CLI (agy) stream-json protocol does not support structured JSON-RPC approval decisions.",
        alternatives: [
          "Call respond with freeform 'text' parameter to send a follow-up text frame",
          "Restart or start the session with permissionMode='accept_edits' or 'full_access'"
        ],
        ...toSummary(session)
      };
    }
    await writeSessionStdin(session, callContext.process, buildAntigravityUserFrame(text));
    degradedMode = "antigravity.text_frame";
    degradedReason = "Antigravity CLI lacks structured approval responses; forwarded freeform text frame instead.";
  } else {
    const rawLine = `${text ?? decision ?? "no"}\n`;
    await writeSessionStdin(session, callContext.process, rawLine);
  }

  session.pendingInterventions.splice(index, 1);
  if (session.pendingInterventions.length === 0 && session.status === "needs_intervention") {
    session.status = "running";
    const turn = session.turns[session.turns.length - 1];
    if (turn && turn.status === "needs_intervention") turn.status = "running";
  }
  const intBlock = session.turns
    .flatMap((t) => t.blocks)
    .find((b) => b.kind === "intervention" && b.meta?.interventionId === intervention.id);
  if (intBlock) {
    intBlock.status = decision === "decline" || decision === "cancel" ? "interrupted" : "completed";
    intBlock.meta = { ...(intBlock.meta ?? {}), resolution: decision ?? (answers ? "answers" : "text") };
    intBlock.updatedAt = new Date().toISOString();
    pushDelta(
      session,
      {
        kind: "block.status",
        turnIndex: intBlock.turnIndex,
        blockId: intBlock.id,
        status: intBlock.status,
        meta: intBlock.meta,
        updatedAt: intBlock.updatedAt
      },
      true
    );
  }
  pushDelta(
    session,
    { kind: "interventions.set", items: session.pendingInterventions.map((item) => ({ ...item })) },
    true
  );
  pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
  recordEvent(
    session,
    "intervention.resolved",
    `已处理干预 ${intervention.id} (${intervention.method}): ${decision ?? (answers ? "answers" : "text")}`,
    {
      interventionId: intervention.id,
      method: intervention.method,
      ...(decision ? { decision } : {})
    }
  );

  const autoSub = maybeAutoSubscribeFields(session, caller, input.autoSubscribe, Math.max(0, session.nextSeq - 1));
  return {
    resolved: true,
    interventionId: intervention.id,
    ...autoSub,
    ...(degradedMode ? { degradedMode } : {}),
    ...(degradedReason ? { degradedReason } : {}),
    ...toSummary(session)
  };
}

async function handleStop(
  input: Record<string, unknown>,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(input.cliSessionId);
  if (!cliSessionId) throw new ExternalCliPreDispatchError("cliSessionId is required.");
  const session = requireActiveOrPromotedSession(cliSessionId, false);
  const mode: CliStopMode = input.mode === "kill" ? "kill" : "interrupt";
  const forceAfterMs = asBoundedInt(input.forceAfterMs, 5_000, 500, 30_000);

  if (session.executionSettled || isTerminalCliStatus(session.status)) {
    return {
      stopped: true,
      stopMode: mode,
      alreadySettled: true,
      ...toSummary(session)
    };
  }

  if (session.queue.length > 0) {
    session.queuePaused = true;
    pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: true }, true);
  }

  if (mode === "interrupt") {
    if (session.engine === "codex" && session.codexHost && session.mode === "interactive") {
      if (!session.externalSessionId || !session.activeTurnId) {
        return {
          stopped: true,
          stopMode: "interrupt",
          note: "Codex session has no active turn; process remains idle and reusable.",
          ...toSummary(session)
        };
      }
      session.status = "interrupting";
      await session.codexHost.interruptTurn(callContext, session.externalSessionId, session.activeTurnId);
      const observed = await waitForSession(session, {
        until: "turn_or_intervention",
        afterSeq: session.nextSeq - 1,
        timeoutMs: forceAfterMs,
        eventLimit: 20,
        signal: callContext.signal
      });
      const currentStatus = toSummary(session).status;
      const interrupted = currentStatus === "idle" || isTerminalCliStatus(currentStatus);
      return {
        stopped: interrupted,
        stopMode: "interrupt",
        ...observed,
        ...(interrupted ? {} : { nextAction: "Turn did not confirm interrupt within grace window; call stop with mode='kill' if immediate termination is needed." })
      };
    }

    if (session.engine === "claude" && session.claudeSession && session.mode === "interactive") {
      if (session.status === "idle") {
        await session.claudeSession.stop();
        const observed = await waitForSession(session, {
          until: "settled",
          afterSeq: session.nextSeq - 1,
          timeoutMs: forceAfterMs,
          eventLimit: 20,
          signal: callContext.signal
        });
        return { stopped: session.executionSettled, stopMode: "interrupt", ...observed };
      }
      session.status = "interrupting";
      await session.claudeSession.interrupt();
      const observed = await waitForSession(session, {
        until: "turn_or_intervention",
        afterSeq: session.nextSeq - 1,
        timeoutMs: forceAfterMs,
        eventLimit: 20,
        signal: callContext.signal
      });
      const currentStatus = toSummary(session).status;
      const interrupted = currentStatus === "idle" || isTerminalCliStatus(currentStatus);
      return {
        stopped: interrupted,
        stopMode: "interrupt",
        ...observed,
        ...(interrupted ? {} : { nextAction: "Claude turn did not confirm soft interrupt within grace window; call stop with mode='kill'." })
      };
    }

    if (session.acpSession && session.mode === "interactive") {
      if (session.status === "idle") {
        return { stopped: true, stopMode: "interrupt", ...toSummary(session) };
      }
      session.status = "interrupting";
      await session.acpSession.cancelTurn(callContext);
      const observed = await waitForSession(session, {
        until: "turn_or_intervention",
        afterSeq: session.nextSeq - 1,
        timeoutMs: forceAfterMs,
        eventLimit: 20,
        signal: callContext.signal
      });
      const currentStatus = toSummary(session).status;
      return {
        stopped: currentStatus === "idle" || isTerminalCliStatus(currentStatus),
        stopMode: "interrupt",
        ...observed
      };
    }

    if (session.engine === "antigravity" && session.mode === "interactive") {
      if (session.status === "idle") {
        await callContext.process.end(session.processId).catch(() => undefined);
        const observed = await waitForSession(session, {
          until: "settled",
          afterSeq: session.nextSeq - 1,
          timeoutMs: forceAfterMs,
          eventLimit: 20,
          signal: callContext.signal
        });
        return { stopped: session.executionSettled, stopMode: "interrupt", interruptMethod: "stdin_eof", ...observed };
      }
      session.status = "interrupting";
      await callContext.process.end(session.processId).catch(() => undefined);
      const observed = await waitForSession(session, {
        until: "turn_or_intervention",
        afterSeq: session.nextSeq - 1,
        timeoutMs: forceAfterMs,
        eventLimit: 20,
        signal: callContext.signal
      });
      const currentStatus = toSummary(session).status;
      const interrupted = currentStatus === "idle" || isTerminalCliStatus(currentStatus);
      if (!interrupted && !session.executionSettled) {
        session.status = "running";
      }
      return {
        stopped: interrupted,
        stopMode: "interrupt",
        interruptMethod: "stdin_eof",
        ...(!interrupted
          ? {
              unsupported: true,
              capability: "softInterrupt",
              nextAction:
                "Antigravity CLI (agy) did not confirm soft interrupt via stdin EOF within grace window; call stop with mode='kill' (conversation remains resumable via --conversation on next steer)."
            }
          : {}),
        ...observed
      };
    }
  }

  // mode === "kill": explicitly purge subscriptions so caller-initiated kill produces zero ghost wakes.
  clearInteractiveIdleTimer(session);
  const purgedSubscriptionIds = purgeSubscriptionsForSession(session.cliSessionId);
  const purgedFields = purgedSubscriptionIds.length > 0 ? { purgedSubscriptionIds } : {};

  if (session.codexHost) {
    const host = session.codexHost;
    if (session.externalSessionId) {
      await host.unsubscribeThread(callContext, session.externalSessionId);
    }
    const stopRes = await codexPool.stopHostIfIdle(host, callContext.process);
    if (stopRes.executionSettled) {
      session.codexHost = undefined;
      session.executionSettled = true;
      session.status = "stopped";
      session.endedAt = session.endedAt ?? new Date().toISOString();
      session.activeTurnId = undefined;
      session.pendingInterventions = [];
      const lastTurn = session.turns[session.turns.length - 1];
      if (lastTurn && (lastTurn.status === "running" || lastTurn.status === "needs_intervention")) {
        lastTurn.status = "interrupted";
        lastTurn.endedAt = session.endedAt;
        pushDelta(session, { kind: "turn.upsert", turn: projectTurnForWire(session, lastTurn) }, true);
      }
      pushDelta(session, { kind: "interventions.set", items: [] }, true);
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
      recordEvent(session, "process.exited", "Codex thread closed and unsubscribed.", {
        stopMode: "kill",
        remainingSharedThreads: host.activeThreadCount
      });
      await finalizeSessionKillSideEffects(session, callContext);
    } else {
      session.executionSettled = false;
      session.lastError = stopRes.error ?? "Shared Codex host stop did not confirm execution settlement.";
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
      recordEvent(session, "protocol.notice", `Codex kill did not confirm execution settlement: ${session.lastError}`);
    }
    schedulePersist({ sessionId: session.cliSessionId });
    return {
      stopped: stopRes.executionSettled,
      stopMode: "kill",
      ...(stopRes.error ? { error: stopRes.error } : {}),
      ...purgedFields,
      ...toSummary(session)
    };
  }

  if (session.claudeSession) {
    const sdk = session.claudeSession;
    const stopRes = await sdk.stop(callContext.process);
    if (stopRes.executionSettled) {
      session.claudeSession = undefined;
      session.executionSettled = true;
      session.status = "stopped";
      session.endedAt = session.endedAt ?? new Date().toISOString();
      session.activeTurnId = undefined;
      session.pendingInterventions = [];
      pushDelta(session, { kind: "interventions.set", items: [] }, true);
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
      recordEvent(session, "process.exited", "Claude SDK session terminated.", { stopMode: "kill" });
      await finalizeSessionKillSideEffects(session, callContext);
    } else {
      session.executionSettled = false;
      session.lastError = stopRes.error ?? "Claude SDK stop did not confirm execution settlement.";
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
    }
    schedulePersist({ sessionId: session.cliSessionId });
    return {
      stopped: stopRes.executionSettled,
      stopMode: "kill",
      ...(stopRes.error ? { error: stopRes.error } : {}),
      ...purgedFields,
      ...toSummary(session)
    };
  }

  if (session.acpSession) {
    const acp = session.acpSession;
    const stopRes = await acp.stop(callContext.process);
    if (stopRes.executionSettled) {
      session.acpSession = undefined;
      session.executionSettled = true;
      session.status = "stopped";
      session.endedAt = session.endedAt ?? new Date().toISOString();
      session.activeTurnId = undefined;
      session.pendingInterventions = [];
      pushDelta(session, { kind: "interventions.set", items: [] }, true);
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
      recordEvent(session, "process.exited", `${session.engine} ACP session terminated.`, { stopMode: "kill" });
      await finalizeSessionKillSideEffects(session, callContext);
    } else {
      session.executionSettled = false;
      session.lastError = stopRes.error ?? `${session.engine} ACP stop did not confirm execution settlement.`;
      pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
    }
    schedulePersist({ sessionId: session.cliSessionId });
    return {
      stopped: stopRes.executionSettled,
      stopMode: "kill",
      ...(stopRes.error ? { error: stopRes.error } : {}),
      ...purgedFields,
      ...toSummary(session)
    };
  }

  const snapshot = await callContext.process.stop(session.processId);
  session.executionSettled = snapshot.executionSettled === true;
  if (session.executionSettled) {
    session.status = "stopped";
    session.endedAt = session.endedAt ?? new Date().toISOString();
    session.exitCode = snapshot.exitCode;
    session.signal = snapshot.signal;
    session.activeTurnId = undefined;
    session.pendingInterventions = [];
    const lastTurn = session.turns[session.turns.length - 1];
    if (lastTurn && (lastTurn.status === "running" || lastTurn.status === "needs_intervention")) {
      lastTurn.status = "interrupted";
      lastTurn.endedAt = session.endedAt;
      pushDelta(session, { kind: "turn.upsert", turn: projectTurnForWire(session, lastTurn) }, true);
    }
    pushDelta(session, { kind: "interventions.set", items: [] }, true);
    await finalizeSessionKillSideEffects(session, callContext);
  }
  pushDelta(session, { kind: "session.status", summary: toRailSummary(session) }, true);
  recordEvent(session, "process.exited", `External ${session.engine} process group killed.`, {
    stopMode: "kill",
    executionSettled: session.executionSettled,
    ...(snapshot.exitCode !== undefined ? { exitCode: snapshot.exitCode } : {}),
    ...(snapshot.signal ? { signal: snapshot.signal } : {})
  });
  schedulePersist({ sessionId: session.cliSessionId });
  return { stopped: session.executionSettled, stopMode: "kill", ...purgedFields, ...toSummary(session) };
}

// ============================================================================
// v0.5 / v0.7 View Actions: Queue, SetModes, Compact, Fork, Handoff, Undo, Native Import
// ============================================================================

async function handleQueueAction(
  payload: Record<string, unknown>,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(payload.cliSessionId);
  if (!cliSessionId) throw new Error("cliSessionId is required.");
  const session = requireActiveOrPromotedSession(cliSessionId, true);
  const action = asNonEmptyString(payload.action);

  switch (action) {
    case "add": {
      const message = asNonEmptyString(payload.message);
      if (!message) throw new Error("message is required.");
      const item: CliQueuedMessage = {
        id: `q_${randomUUID().slice(0, 8)}`,
        message,
        strategy: "next_turn",
        ...(asNonEmptyString(payload.model) ? { model: asNonEmptyString(payload.model) } : {}),
        ...(isCliReasoningEffort(payload.reasoningEffort) ? { reasoningEffort: payload.reasoningEffort } : {}),
        ...(isCliPermissionMode(payload.permissionMode) ? { permissionMode: payload.permissionMode } : {}),
        ...(isCliInteractionMode(payload.interactionMode) ? { interactionMode: payload.interactionMode } : {}),
        ...(isCliServiceTier(payload.serviceTier) ? { serviceTier: payload.serviceTier } : {}),
        ...(parseAttachments(payload.attachments) ? { attachments: parseAttachments(payload.attachments) } : {}),
        createdAt: new Date().toISOString()
      };
      session.queue.push(item);
      pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: session.queuePaused }, true);
      if (session.status === "idle" && !session.queuePaused) {
        scheduleQueueDrain(session);
      }
      return { queue: session.queue, paused: session.queuePaused };
    }
    case "edit": {
      const queueId = asNonEmptyString(payload.queueId);
      const message = asNonEmptyString(payload.message);
      if (!queueId || !message) throw new Error("queueId and message are required.");
      const item = session.queue.find((q) => q.id === queueId);
      if (!item) throw new Error(`Queued message not found: ${queueId}`);
      item.message = message;
      pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: session.queuePaused }, true);
      return { queue: session.queue, paused: session.queuePaused };
    }
    case "remove": {
      const queueId = asNonEmptyString(payload.queueId);
      if (!queueId) throw new Error("queueId is required.");
      session.queue = session.queue.filter((q) => q.id !== queueId);
      pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: session.queuePaused }, true);
      return { queue: session.queue, paused: session.queuePaused };
    }
    case "clear": {
      session.queue = [];
      session.queuePaused = false;
      pushDelta(session, { kind: "queue.set", queue: [], paused: false }, true);
      return { queue: [], paused: false };
    }
    case "resume": {
      session.queuePaused = false;
      pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: false }, true);
      if (session.status === "idle" && session.queue.length > 0) {
        scheduleQueueDrain(session);
      }
      return { queue: session.queue, paused: false };
    }
    case "promote": {
      const queueId = asNonEmptyString(payload.queueId);
      const idx = queueId ? session.queue.findIndex((q) => q.id === queueId) : 0;
      if (idx < 0 || !session.queue[idx]) throw new Error("No queued message available to promote.");
      const [item] = session.queue.splice(idx, 1);
      session.queuePaused = false;
      pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: false }, true);
      const engineCap = ENGINE_CAPABILITIES[session.engine];
      const isBusy =
        session.status === "running" ||
        session.status === "needs_intervention" ||
        session.status === "starting" ||
        session.status === "interrupting";
      const interruptIfUnsupported = payload.interruptIfUnsupported !== false;
      const promoteStrategy: CliSteerStrategy =
        isBusy && !engineCap.midTurnSteer && interruptIfUnsupported ? "interrupt_and_resume" : "auto";
      try {
        const result = await handleSteer(
          {
            cliSessionId,
            message: item!.message,
            strategy: promoteStrategy,
            ...(item!.model ? { model: item!.model } : {}),
            ...(item!.reasoningEffort ? { reasoningEffort: item!.reasoningEffort } : {}),
            ...(item!.permissionMode ? { permissionMode: item!.permissionMode } : {}),
            ...(item!.interactionMode ? { interactionMode: item!.interactionMode } : {}),
            ...(item!.serviceTier ? { serviceTier: item!.serviceTier } : {}),
            ...(item!.attachments ? { attachments: item!.attachments } : {}),
            _fromQueue: true
          },
          callContext
        );
        return { promoted: true, strategy: promoteStrategy, queue: session.queue, result };
      } catch (err) {
        session.queue.splice(idx, 0, item!);
        pushDelta(session, { kind: "queue.set", queue: [...session.queue], paused: session.queuePaused }, true);
        throw err;
      }
    }
    default:
      throw new Error(`Unsupported queue action: ${action ?? "<missing>"}`);
  }
}

async function handleSetModes(
  payload: Record<string, unknown>,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(payload.cliSessionId);
  if (!cliSessionId) throw new Error("cliSessionId is required.");

  return withSessionMutationGate(cliSessionId, async () => {
    if (quarantinedCorruptSessions.has(cliSessionId)) {
      throw makeCorruptManifestError(cliSessionId, "cannot mutate modes on a quarantined corrupt session");
    }
    const live = sessions.get(cliSessionId);
    const hist = historyRecords.get(cliSessionId);
    if (!live && !hist) {
      throw new ExternalCliPreDispatchError(`Managed CLI session not found: ${cliSessionId}`);
    }
    const engine = live ? live.engine : hist!.engine;

    const permissionMode = isCliPermissionMode(payload.permissionMode) ? payload.permissionMode : undefined;
    const requestedInteractionMode = isCliInteractionMode(payload.interactionMode) ? payload.interactionMode : undefined;
    const requestedServiceTier = isCliServiceTier(payload.serviceTier) ? payload.serviceTier : undefined;
    const model = asNonEmptyString(payload.model);
    const requestedReasoningEffort = isCliReasoningEffort(payload.reasoningEffort) ? payload.reasoningEffort : undefined;

    const cap = ENGINE_CAPABILITIES[engine];
    const unsupportedOptions = evaluateUnsupportedRequestOptions(engine, {
      ...(requestedReasoningEffort ? { reasoningEffort: requestedReasoningEffort } : {}),
      ...(requestedServiceTier === "fast" ? { serviceTier: "fast" } : {}),
      ...(requestedInteractionMode === "plan" ? { interactionMode: "plan" } : {})
    });
    const interactionMode = cap.planMode
      ? requestedInteractionMode
      : requestedInteractionMode === "default"
        ? "default"
        : undefined;
    const serviceTier = cap.supportsFastMode
      ? requestedServiceTier
      : requestedServiceTier === "default"
        ? "default"
        : undefined;
    const reasoningEffort = cap.supportsReasoningEffort ? requestedReasoningEffort : undefined;

    const persistCtx = lifecycleContext ?? callContext;
    const now = new Date().toISOString();
    const baseCandidate: CliPersistedSessionRecord = live ? toPersisted(live) : { ...hist! };
    const nextCandidate: CliPersistedSessionRecord = {
      ...baseCandidate,
      updatedAt: now,
      ...(permissionMode ? { permissionMode, approvalPolicy: undefined } : {}),
      ...(interactionMode ? { interactionMode } : {}),
      ...(serviceTier ? { serviceTier } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {})
    };

    // Sync-Before-Ack: durably commit mode change before mutating memory or returning success.
    const committed = await commitSessionAtomically(
      persistCtx,
      cliSessionId,
      nextCandidate,
      live ? live.blockFullText : new Map(),
      { dehydrateAllTurns: !live && Boolean(hist?.turnsColdOnDisk) }
    );

    if (model) recordObservedModel(engine, model);

    if (!live) {
      historyRecords.set(cliSessionId, committed.persistedRecord);
      return {
        appliedLive: false,
        ...(unsupportedOptions.length > 0 ? { unsupported: true, unsupportedOptions } : {}),
        summary: historyToSummary(committed.persistedRecord)
      };
    }

    if (permissionMode) {
      live.permissionMode = permissionMode;
      live.approvalPolicy = undefined;
    }
    if (interactionMode) live.interactionMode = interactionMode;
    if (serviceTier) live.serviceTier = serviceTier;
    if (model) live.model = model;
    if (reasoningEffort) live.reasoningEffort = reasoningEffort;
    live.updatedAt = now;
    syncLiveSessionAfterCommit(live, committed);

    let appliedLive = false;
    if (live.codexHost && !live.codexHost.retired && live.externalSessionId) {
      if (serviceTier || model || reasoningEffort) {
        await live.codexHost
          .updateThreadSettings(callContext, live.externalSessionId, {
            ...(serviceTier ? { serviceTier } : {}),
            ...(model ? { model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {})
          })
          .then(() => {
            appliedLive = true;
          })
          .catch(() => undefined);
      } else {
        appliedLive = true;
      }
    } else if (live.claudeSession) {
      const res = await live.claudeSession.setLiveModes({
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(interactionMode ? { interactionMode } : {})
      });
      appliedLive = res.appliedLive;
    } else if (live.acpSession && !live.acpSession.closed) {
      if (permissionMode) live.acpSession.setPermissionMode(permissionMode);
      if (model) await live.acpSession.setModel(callContext, model).catch(() => undefined);
      if (reasoningEffort) await live.acpSession.setReasoningEffort(callContext, reasoningEffort).catch(() => undefined);
      if (interactionMode) await live.acpSession.setMode(callContext, interactionMode).catch(() => undefined);
      appliedLive = true;
    }

    pushDelta(live, { kind: "session.status", summary: toRailSummary(live) }, true);
    return {
      appliedLive,
      ...(unsupportedOptions.length > 0 ? { unsupported: true, unsupportedOptions } : {}),
      summary: toSummary(live)
    };
  });
}

async function handleCompact(
  payload: Record<string, unknown>,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(payload.cliSessionId);
  if (!cliSessionId) throw new Error("cliSessionId is required.");
  const session = requireActiveOrPromotedSession(cliSessionId, true);

  if (session.engine === "codex" && session.codexHost && session.externalSessionId) {
    await session.codexHost.compactThread(callContext, session.externalSessionId);
    recordEvent(session, "protocol.notice", "已触发 Codex 上下文压缩 (thread/compact/start)。");
    return { ok: true, mode: "codex.compact" };
  }
  if (session.engine === "claude" && session.claudeSession) {
    await handleSteer({ cliSessionId, message: "/compact", strategy: "queue" }, callContext);
    return { ok: true, mode: "claude.slash_compact" };
  }
  return {
    ok: false,
    unsupported: true,
    capability: "nativeCompact",
    reason: `${ENGINE_CAPABILITIES[session.engine].displayName} does not expose a native context compaction protocol.`,
    alternatives: ["handoff", "fork"],
    note: `${ENGINE_CAPABILITIES[session.engine].displayName} 当前暂不支持原生上下文压缩，可使用 handoff（跨引擎/同引擎交接）开启精简上下文新会话。`
  };
}

async function handleFork(
  payload: Record<string, unknown>,
  callContext: PluginServiceContext,
  caller?: CallerMetadata
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(payload.cliSessionId);
  if (!cliSessionId) throw new Error("cliSessionId is required.");
  const sourceLive = sessions.get(cliSessionId);
  const sourceHist = historyRecords.get(cliSessionId);
  const source = sourceLive ?? sourceHist;
  if (!source) {
    throw new ExternalCliPreDispatchError(`Managed CLI session not found: ${cliSessionId}`);
  }
  const sourceBundle = await loadSessionHistoryBundle(lifecycleContext ?? callContext, cliSessionId, {
    includeHotBlockPages: true
  });
  const maxTurnIndex = Math.max(
    sourceBundle.coldHistory.maxTurnIndex,
    sourceBundle.turns[sourceBundle.turns.length - 1]?.turnIndex ?? 0
  );
  const atTurnIndex = asBoundedInt(payload.atTurnIndex, maxTurnIndex, 0, Math.max(0, maxTurnIndex));
  const copiedTurns = cloneTurnsDeep(sourceBundle.turns.filter((t) => t.turnIndex <= atTurnIndex));
  const lastCopiedTurn = copiedTurns[copiedTurns.length - 1];
  const label = asNonEmptyString(payload.label) ?? `${source.label ?? source.cliSessionId} · 分支`;
  const resolvedCwd = path.resolve(source.executionWorkspace, source.cwdRelative);

  const now = new Date().toISOString();
  const newId = `cli_${source.engine}_${randomUUID().slice(0, 10)}`;
  const forked: SessionRecord = {
    cliSessionId: newId,
    engine: source.engine,
    mode: "interactive",
    status: "idle",
    label,
    processId: "",
    executionWorkspace: source.executionWorkspace,
    cwdRelative: source.cwdRelative,
    isWorktree: source.isWorktree,
    ...(caller?.sessionId ?? source.ownerSessionId ? { ownerSessionId: caller?.sessionId ?? source.ownerSessionId } : {}),
    ...(caller?.runId ?? source.ownerRunId ? { ownerRunId: caller?.runId ?? source.ownerRunId } : {}),
    ...(caller?.agentId ?? source.ownerAgentId ? { ownerAgentId: caller?.agentId ?? source.ownerAgentId } : {}),
    ...(source.model ? { model: source.model } : {}),
    ...(source.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}),
    ...(source.approvalPolicy ? { approvalPolicy: source.approvalPolicy } : {}),
    permissionMode: source.permissionMode ?? mapApprovalPolicyToPermissionMode(source.approvalPolicy),
    interactionMode: source.interactionMode ?? "default",
    serviceTier: source.serviceTier ?? "default",
    ...(source.sandbox ? { sandbox: source.sandbox } : {}),
    extraArgs: [...(source.extraArgs ?? [])],
    createdAt: now,
    updatedAt: now,
    executionSettled: true,
    truncatedLog: false,
    nextSeq: 1,
    completedTurns: copiedTurns.length,
    events: [],
    turns: copiedTurns,
    coldHistory: createEmptyColdHistory(copiedTurns),
    blockIndex: new Map(),
    blockFullText: new Map(),
    blockFullTextBytes: 0,
    blockOmitEmitAt: new Map(),
    pendingInterventions: [],
    queue: [],
    queuePaused: false,
    currentTurnAssistantText: "",
    lastAssistantText: source.lastAssistantText,
    lastActivitySummary: `从 ${source.label ?? source.cliSessionId} (Turn #${atTurnIndex}) 分支`,
    forkedFromSessionId: source.cliSessionId,
    rawStdoutTail: "",
    rawStderrTail: "",
    stdoutLineBuffer: "",
    stderrLineBuffer: "",
    writeChain: Promise.resolve(),
    waiters: new Set(),
    readerActive: false,
    interactiveIdleGeneration: 0,
    deltaSeq: 0,
    pendingDeltas: [],
    recentDeltas: [],
    recentDeltasBytes: 0,
    lastRailFingerprint: "",
    drainingQueue: false
  };
  for (const turn of copiedTurns) {
    for (const block of turn.blocks) {
      const full = sourceBundle.fullBlockTexts.get(block.id);
      if (full !== undefined && full.length > block.text.length) {
        setBlockFullText(forked, block.id, full);
      }
    }
  }

  let forkMode = "portable_handoff";

  if (source.engine === "codex" && source.externalSessionId) {
    try {
      const host = await codexPool.acquireHost(
        forked.executionWorkspace,
        forked.cwdRelative,
        forked.extraArgs,
        callContext.process
      );
      await host.ensureReady(callContext);
      const res = await host.forkThread(callContext, {
        threadId: source.externalSessionId,
        resolvedCwd,
        ...(lastCopiedTurn?.turnId ? { lastTurnId: lastCopiedTurn.turnId } : {}),
        ...(forked.model ? { model: forked.model } : {})
      });
      forked.codexHost = host;
      forked.processId = host.processId;
      forked.externalSessionId = res.threadId;
      forked.executionSettled = false;
      host.attachThread(res.threadId, {
        onActions: (actions, rawLine) => {
          if (rawLine) forked.rawStdoutTail = appendTail(forked.rawStdoutTail, `${rawLine}\n`);
          for (const action of actions) applyParsedAction(forked, action);
        },
        onStderr: (chunk) => processStderrLines(forked, chunk, false),
        onHostRetired: (reason, exitCode, signal) => {
          if (forked.codexHost === host) {
            forked.codexHost = undefined;
            handleExternalHostSettled(forked, reason, exitCode, signal);
          }
        }
      });
      forkMode = "codex.native_fork";
    } catch {
      // Fallback to portable handoff below.
    }
  } else if (source.engine === "claude" && source.externalSessionId) {
    sessions.set(newId, forked);
    try {
      await launchEngineProcess(forked, callContext, {
        resumeSessionId: source.externalSessionId,
        ...(lastCopiedTurn?.providerMessageId ? { resumeSessionAt: lastCopiedTurn.providerMessageId } : {}),
        forkSession: true,
        turnTrigger: "resume"
      });
      forkMode = "claude.native_fork";
    } catch {
      forked.executionSettled = true;
    }
  } else if (isAcpEngine(source.engine) && ENGINE_CAPABILITIES[source.engine].nativeFork && source.externalSessionId) {
    sessions.set(newId, forked);
    try {
      await launchEngineProcess(forked, callContext, {
        forkFromSessionId: source.externalSessionId,
        turnTrigger: "resume"
      });
      forkMode = `${source.engine}.native_fork`;
    } catch {
      forked.executionSettled = true;
    }
  }

  if (forkMode === "portable_handoff") {
    const bundle = buildPortableHandoff({
      sourceEngine: source.engine,
      sourceSessionId: source.cliSessionId,
      targetEngine: forked.engine,
      turns: copiedTurns
    });
    forked.pendingHandoffPrefix = bundle.summaryText;
  }

  sessions.set(newId, forked);
  focusedCliSessionId = newId;
  recordEvent(forked, "session.forked", `分支会话就绪 (${forkMode})`, {
    forkedFromSessionId: source.cliSessionId,
    atTurnIndex,
    forkMode
  });
  schedulePersist({ sessionId: newId });
  if (forked.status === "idle" && !forked.executionSettled) {
    reconcileInteractiveIdleTimer(forked);
  }
  await safeEmitEvent(callContext, "focus.changed", { focusedCliSessionId: newId });
  return { forkMode, ...toSummary(forked) };
}

async function handleHandoff(
  payload: Record<string, unknown>,
  callContext: PluginServiceContext,
  caller?: CallerMetadata
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(payload.cliSessionId);
  if (!cliSessionId) throw new Error("cliSessionId is required.");
  const targetEngine = payload.targetEngine;
  if (!isCliEngine(targetEngine)) {
    throw new Error(`targetEngine must be one of: ${ALL_CLI_ENGINES.join(", ")}.`);
  }
  const source = sessions.get(cliSessionId) ?? historyRecords.get(cliSessionId);
  if (!source) {
    throw new ExternalCliPreDispatchError(`Managed CLI session not found: ${cliSessionId}`);
  }
  const sourceBundle = await loadSessionHistoryBundle(lifecycleContext ?? callContext, cliSessionId);
  const prompt = asNonEmptyString(payload.prompt);
  const targetModel = asNonEmptyString(payload.targetModel) ?? enginePreferences[targetEngine]?.model;
  const reasoningEffort = isCliReasoningEffort(payload.reasoningEffort)
    ? payload.reasoningEffort
    : enginePreferences[targetEngine]?.reasoningEffort;
  const label =
    asNonEmptyString(payload.label) ??
    `${ENGINE_CAPABILITIES[targetEngine].displayName} ← ${source.label ?? ENGINE_CAPABILITIES[source.engine].displayName}`;

  const bundle = buildPortableHandoff({
    sourceEngine: source.engine,
    sourceSessionId: source.cliSessionId,
    targetEngine,
    turns: sourceBundle.turns
  });

  const now = new Date().toISOString();
  const newId = `cli_${targetEngine}_${randomUUID().slice(0, 10)}`;
  const target: SessionRecord = {
    cliSessionId: newId,
    engine: targetEngine,
    mode: "interactive",
    status: "starting",
    label,
    processId: "",
    executionWorkspace: source.executionWorkspace,
    cwdRelative: source.cwdRelative,
    isWorktree: source.isWorktree,
    ...(caller?.sessionId ?? source.ownerSessionId ? { ownerSessionId: caller?.sessionId ?? source.ownerSessionId } : {}),
    ...(caller?.runId ?? source.ownerRunId ? { ownerRunId: caller?.runId ?? source.ownerRunId } : {}),
    ...(caller?.agentId ?? source.ownerAgentId ? { ownerAgentId: caller?.agentId ?? source.ownerAgentId } : {}),
    ...(targetModel ? { model: targetModel } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    permissionMode: source.permissionMode ?? mapApprovalPolicyToPermissionMode(source.approvalPolicy),
    interactionMode: "default",
    serviceTier: enginePreferences[targetEngine]?.serviceTier ?? "default",
    extraArgs: [],
    createdAt: now,
    updatedAt: now,
    executionSettled: false,
    truncatedLog: false,
    nextSeq: 1,
    completedTurns: 0,
    events: [],
    turns: [],
    coldHistory: createEmptyColdHistory(),
    blockIndex: new Map(),
    blockFullText: new Map(),
    blockFullTextBytes: 0,
    blockOmitEmitAt: new Map(),
    pendingInterventions: [],
    queue: [],
    queuePaused: false,
    currentTurnAssistantText: "",
    lastAssistantText: "",
    lastActivitySummary: `已从 ${ENGINE_CAPABILITIES[source.engine].displayName} 交接 ${bundle.includedTurns} 轮上下文`,
    forkedFromSessionId: source.cliSessionId,
    handoffFromEngine: source.engine,
    rawStdoutTail: "",
    rawStderrTail: "",
    stdoutLineBuffer: "",
    stderrLineBuffer: "",
    writeChain: Promise.resolve(),
    waiters: new Set(),
    readerActive: false,
    interactiveIdleGeneration: 0,
    deltaSeq: 0,
    pendingDeltas: [],
    recentDeltas: [],
    recentDeltasBytes: 0,
    lastRailFingerprint: "",
    drainingQueue: false
  };
  sessions.set(newId, target);
  focusedCliSessionId = newId;

  let injectionMode: "codex.inject_items" | "inline_prefix" = "inline_prefix";

  if (targetEngine === "codex") {
    // Start blank Codex thread first, then inject structured history items natively.
    await launchEngineProcess(target, callContext, { turnTrigger: "handoff" });
    if (target.codexHost && target.externalSessionId) {
      const injected = await target.codexHost.injectItems(
        callContext,
        target.externalSessionId,
        bundle.codexInjectItems
      );
      if (injected) {
        injectionMode = "codex.inject_items";
      } else {
        target.pendingHandoffPrefix = bundle.summaryText;
      }
    }
    const noticeTurn = startTranscriptTurn(target, "handoff", "", {});
    noticeTurn.status = "completed";
    noticeTurn.endedAt = new Date().toISOString();
    noticeTurn.blocks.push({
      id: `blk_handoff_${randomUUID().slice(0, 6)}`,
      turnIndex: noticeTurn.turnIndex,
      kind: "notice",
      status: "completed",
      title: `跨引擎上下文交接 (${ENGINE_CAPABILITIES[source.engine].displayName} → Codex)`,
      text: `已无损交接 ${bundle.includedTurns} 轮上下文${bundle.omittedTurns > 0 ? `（按预算省略 ${bundle.omittedTurns} 轮早期历史）` : ""}，注入方式：${injectionMode === "codex.inject_items" ? "原生 thread/inject_items" : "首条消息结构化前缀"}。`,
      startedAt: now,
      updatedAt: now
    });
    pushDelta(target, { kind: "turn.upsert", turn: projectTurnForWire(target, noticeTurn) }, true);
    if (prompt) {
      await handleSteer({ cliSessionId: newId, message: prompt, strategy: "next_turn" }, callContext);
    }
  } else {
    target.pendingHandoffPrefix = bundle.summaryText;
    await launchEngineProcess(target, callContext, {
      ...(prompt ? { prompt } : {}),
      turnTrigger: "handoff"
    });
    if (!prompt) {
      const noticeTurn = startTranscriptTurn(target, "handoff", "", {});
      noticeTurn.status = "completed";
      noticeTurn.endedAt = new Date().toISOString();
      noticeTurn.blocks.push({
        id: `blk_handoff_${randomUUID().slice(0, 6)}`,
        turnIndex: noticeTurn.turnIndex,
        kind: "notice",
        status: "completed",
        title: `跨引擎上下文交接 (${ENGINE_CAPABILITIES[source.engine].displayName} → ${ENGINE_CAPABILITIES[targetEngine].displayName})`,
        text: `已打包 ${bundle.includedTurns} 轮上下文，将在您发送下一条指令时自动无损注入。`,
        startedAt: now,
        updatedAt: now
      });
      pushDelta(target, { kind: "turn.upsert", turn: projectTurnForWire(target, noticeTurn) }, true);
    }
  }

  recordEvent(target, "session.handoff", `跨引擎交接完成 (${source.engine} → ${targetEngine}, ${bundle.includedTurns} 轮)`, {
    sourceSessionId: source.cliSessionId,
    sourceEngine: source.engine,
    targetEngine,
    injectionMode,
    includedTurns: bundle.includedTurns,
    omittedTurns: bundle.omittedTurns
  });
  schedulePersist({ sessionId: newId });
  await safeEmitEvent(callContext, "focus.changed", { focusedCliSessionId: newId });
  const autoSub = prompt ? maybeAutoSubscribeFields(target, caller, payload.autoSubscribe, 0) : {};
  return {
    injectionMode,
    includedTurns: bundle.includedTurns,
    omittedTurns: bundle.omittedTurns,
    ...autoSub,
    ...toSummary(target)
  };
}

async function handleUndoTurn(
  payload: Record<string, unknown>,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(payload.cliSessionId);
  if (!cliSessionId) throw new Error("cliSessionId is required.");

  return withSessionMutationGate(cliSessionId, async () => {
    if (quarantinedCorruptSessions.has(cliSessionId)) {
      throw makeCorruptManifestError(cliSessionId, "cannot undoTurn on a quarantined corrupt session");
    }
    const live = sessions.get(cliSessionId);
    const hist = historyRecords.get(cliSessionId);
    const meta = live ?? hist;
    if (!meta) {
      throw new ExternalCliPreDispatchError(`Managed CLI session not found: ${cliSessionId}`);
    }

    const persistCtx = lifecycleContext ?? callContext;
    const baseColdHistory = cloneColdHistory(
      live ? live.coldHistory : hist!.coldHistory ?? createEmptyColdHistory(hist!.turns)
    );
    const hotTurns = live ? live.turns : hist!.turns;
    const maxTurnIndex = Math.max(
      baseColdHistory.maxTurnIndex,
      hotTurns[hotTurns.length - 1]?.turnIndex ?? 0
    );
    const totalTurns = Math.max(
      baseColdHistory.totalTurnCount,
      baseColdHistory.coldPages.reduce((sum, p) => sum + p.turnCount, 0) + hotTurns.length
    );
    if (totalTurns === 0 || maxTurnIndex <= 0) {
      throw new Error("当前会话没有可撤回的轮次。");
    }

    const targetTurnIndex = asBoundedInt(payload.turnIndex, maxTurnIndex, 1, maxTurnIndex);
    const revertFiles = payload.revertFiles === true;
    const forceRevertFiles = payload.forceRevertFiles === true;

    // Partition cold pages: pages strictly before targetTurnIndex stay untouched on disk (O(1) undo),
    // while any page overlapping targetTurnIndex (and hot turns) are loaded strictly so missing pages
    // fail closed and all retained blocks preserve their full texts (F06).
    const untouchedPages = baseColdHistory.coldPages.filter((p) => p.lastTurnIndex < targetTurnIndex);
    const affectedPages = baseColdHistory.coldPages.filter((p) => p.lastTurnIndex >= targetTurnIndex);

    const affectedTurnsByIndex = new Map<number, CliTranscriptTurn>();
    const retainedFullBlockTexts = new Map<string, string>();

    for (const pageMeta of affectedPages) {
      const loaded = await readColdTurnPageStrict(persistCtx, pageMeta.key, {
        firstTurnIndex: pageMeta.firstTurnIndex,
        lastTurnIndex: pageMeta.lastTurnIndex
      });
      for (const turn of loaded.turns) {
        affectedTurnsByIndex.set(turn.turnIndex, turn);
      }
      for (const [blockId, text] of Object.entries(loaded.fullBlockTexts)) {
        retainedFullBlockTexts.set(blockId, text);
      }
    }
    for (const turn of hotTurns) {
      affectedTurnsByIndex.set(turn.turnIndex, cloneTurnsDeep([turn])[0]!);
    }

    const targetTurn = affectedTurnsByIndex.get(targetTurnIndex);
    if (!targetTurn) {
      throw new Error(`未找到 Turn #${targetTurnIndex}。`);
    }

    if (revertFiles && !meta.isWorktree && !forceRevertFiles) {
      throw new Error(
        "安全护栏：当前会话运行在主工作区（非独立 worktree）。如需同步回滚磁盘文件，请显式确认强制回滚（forceRevertFiles=true），或仅撤回对话上下文。"
      );
    }

    const keptAffectedTurns = [...affectedTurnsByIndex.values()]
      .filter((t) => t.turnIndex < targetTurnIndex)
      .sort((a, b) => a.turnIndex - b.turnIndex);

    // Preserve all fullBlockTexts belonging to keptAffectedTurns (from live RAM or existing `bpage:`s — F06).
    if (live) {
      for (const [blockId, text] of live.blockFullText.entries()) {
        retainedFullBlockTexts.set(blockId, text);
      }
    }
    await hydrateExistingBlockPagesForTurns(persistCtx, keptAffectedTurns, baseColdHistory, retainedFullBlockTexts);

    // Filter coldBlockIndex to untouched cold pages + kept affected turns.
    const untouchedPageKeySet = new Set(untouchedPages.map((p) => p.key));
    const keptAffectedBlockIds = new Set<string>();
    for (const turn of keptAffectedTurns) {
      for (const block of turn.blocks) keptAffectedBlockIds.add(block.id);
    }
    const nextBaseColdHistory: CliSessionColdHistoryMeta = {
      totalTurnCount:
        untouchedPages.reduce((sum, p) => sum + p.turnCount, 0) + keptAffectedTurns.length,
      maxTurnIndex: Math.max(
        untouchedPages.reduce((m, p) => Math.max(m, p.lastTurnIndex), 0),
        keptAffectedTurns[keptAffectedTurns.length - 1]?.turnIndex ?? 0
      ),
      nextPageIndex: baseColdHistory.nextPageIndex,
      coldPages: untouchedPages.map((p) => ({ ...p, blockIds: [...p.blockIds] })),
      coldBlockIndex: Object.fromEntries(
        Object.entries(baseColdHistory.coldBlockIndex)
          .filter(([blockId, ref]) => untouchedPageKeySet.has(ref.pageKey) || keptAffectedBlockIds.has(blockId))
          .map(([blockId, ref]) => [blockId, { ...ref }])
      ),
      ...(baseColdHistory.truncation
        ? {
            truncation: {
              ...baseColdHistory.truncation,
              droppedTurnRanges: baseColdHistory.truncation.droppedTurnRanges.map((r) => ({ ...r }))
            }
          }
        : {})
    };

    // Determine previous turn for lastAssistantText / Claude resume (may live in last untouched cold page).
    let prevTurn = keptAffectedTurns[keptAffectedTurns.length - 1];
    if (!prevTurn && untouchedPages.length > 0) {
      const lastUntouched = untouchedPages[untouchedPages.length - 1]!;
      const loadedLast = await readColdTurnPageStrict(persistCtx, lastUntouched.key, {
        firstTurnIndex: lastUntouched.firstTurnIndex,
        lastTurnIndex: lastUntouched.lastTurnIndex
      });
      prevTurn = loadedLast.turns[loadedLast.turns.length - 1];
    }

    const nextLastAssistantText =
      prevTurn?.blocks
        .filter((b) => b.kind === "assistant")
        .map((b) => b.text)
        .join("\n") ?? "";

    const now = new Date().toISOString();
    const baseRecord: CliPersistedSessionRecord = live ? toPersisted(live) : { ...hist! };
    const candidateRecord: CliPersistedSessionRecord = {
      ...baseRecord,
      updatedAt: now,
      lastAssistantText: truncateText(nextLastAssistantText, 4_000),
      turns: keptAffectedTurns,
      coldHistory: nextBaseColdHistory
    };

    // Perform git checkpoint revert if requested BEFORE durable commit? Wait: if git restore fails,
    // fail early before mutating checkpoint; if commit fails after git revert, reject truthfully.
    let filesReverted = false;
    if (revertFiles) {
      if (!targetTurn.checkpoint?.beforeRef) {
        throw new Error(`Turn #${targetTurnIndex} 未捕获到 Git 检查点，无法回滚磁盘文件。`);
      }
      const resolvedCwd = path.resolve(meta.executionWorkspace, meta.cwdRelative);
      const restored = await restoreHiddenGitCheckpoint(
        callContext.process,
        resolvedCwd,
        targetTurn.checkpoint.beforeRef
      );
      if (!restored.ok) {
        throw new Error(restored.error ?? "恢复 Git 检查点失败。");
      }
      filesReverted = true;
    }

    // Sync-Before-Ack (F05 / N48 / N53): commit atomically to SQLite BEFORE updating live/history memory
    // or returning `{ undone: true }`. On EIO / conflict / quota, memory remains completely untouched!
    const committed = await commitSessionAtomically(
      persistCtx,
      cliSessionId,
      candidateRecord,
      retainedFullBlockTexts
    );

    let providerReverted = false;
    if (live && live.engine === "codex" && live.codexHost && live.externalSessionId && targetTurn.turnId) {
      providerReverted = await live.codexHost.revertThread(
        callContext,
        live.externalSessionId,
        targetTurn.turnId
      );
    }

    const remainingTurns = committed.nextColdHistory.totalTurnCount;
    if (live) {
      live.updatedAt = now;
      live.completedTurns = remainingTurns;
      live.lastAssistantText = nextLastAssistantText;
      syncLiveSessionAfterCommit(live, committed, "replace");
      // Re-populate in-memory blockFullText for hot retained blocks that aren't cold-indexed.
      for (const turn of live.turns) {
        for (const block of turn.blocks) {
          const full = retainedFullBlockTexts.get(block.id);
          if (full !== undefined && full.length > block.text.length && !live.coldHistory.coldBlockIndex[block.id]) {
            setBlockFullText(live, block.id, full);
          }
        }
      }

      if (live.engine === "claude" && live.claudeSession && live.externalSessionId && prevTurn?.providerMessageId) {
        await launchEngineProcess(live, callContext, {
          resumeSessionId: live.externalSessionId,
          resumeSessionAt: prevTurn.providerMessageId,
          turnTrigger: "resume"
        }).catch(() => undefined);
        providerReverted = true;
      }

      recordEvent(
        live,
        "turn.undone",
        `已撤回至 Turn #${Math.max(0, targetTurnIndex - 1)}${filesReverted ? "（并还原磁盘文件）" : ""}`,
        { undoneFromTurnIndex: targetTurnIndex, filesReverted, providerReverted }
      );
      pushDelta(live, { kind: "session.status", summary: toRailSummary(live) }, true);
    } else {
      historyRecords.set(cliSessionId, committed.persistedRecord);
    }

    const rollbackStrategy = providerReverted
      ? filesReverted
        ? "native_provider_and_git_checkpoint"
        : "native_provider"
      : filesReverted
        ? "cotree_git_checkpoint"
        : "context_only";

    return {
      undone: true,
      undoneFromTurnIndex: targetTurnIndex,
      remainingTurns,
      filesReverted,
      providerReverted,
      nativeRollbackSupported: ENGINE_CAPABILITIES[meta.engine].nativeRollback,
      rollbackStrategy,
      summary: live ? toSummary(live) : historyToSummary(committed.persistedRecord)
    };
  });
}

async function handleListNativeSessions(
  payload: Record<string, unknown>,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const targetEngine = isCliEngine(payload.engine) ? payload.engine : undefined;
  const limit = asBoundedInt(payload.limit, 25, 1, 100);
  const entries: CliNativeSessionEntry[] = [];

  if (!targetEngine || targetEngine === "codex") {
    let host = codexPool.findWarmHost(callContext.workspace) ?? codexPool.findWarmHost();
    let ephemeral = false;
    if (!host) {
      host = await codexPool.acquireHost(callContext.workspace, ".", [], callContext.process);
      ephemeral = true;
    }
    try {
      await host.ensureReady(callContext);
      const codexThreads = await host.listNativeThreads(callContext, limit);
      entries.push(...codexThreads);
    } catch {
      // Codex unavailable or thread/list unsupported.
    } finally {
      if (ephemeral && host.activeThreadCount === 0) {
        await codexPool.stopHostIfIdle(host, callContext.process).catch(() => undefined);
      }
    }
  }

  for (const session of sessions.values()) {
    if (session.acpSession && !session.acpSession.closed && (!targetEngine || targetEngine === session.engine)) {
      const acpList = await session.acpSession.listSessions(callContext);
      entries.push(...acpList);
    }
  }

  // Deduplicate by (engine, externalSessionId)
  const seen = new Set<string>();
  const deduped = entries.filter((e) => {
    const k = `${e.engine}:${e.externalSessionId}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  return { sessions: deduped };
}

async function handleImportNativeSession(
  payload: Record<string, unknown>,
  callContext: PluginServiceContext,
  caller?: CallerMetadata
): Promise<Record<string, unknown>> {
  const engine = payload.engine;
  if (!isCliEngine(engine)) throw new Error("Valid engine is required.");
  const externalSessionId = asNonEmptyString(payload.externalSessionId);
  if (!externalSessionId) throw new Error("externalSessionId is required.");

  // Reuse if already tracked
  for (const existing of sessions.values()) {
    if (existing.engine === engine && existing.externalSessionId === externalSessionId) {
      focusedCliSessionId = existing.cliSessionId;
      await safeEmitEvent(callContext, "focus.changed", { focusedCliSessionId: existing.cliSessionId });
      return { imported: false, alreadyTracked: true, ...toSummary(existing) };
    }
  }

  const label = asNonEmptyString(payload.title) ?? `${ENGINE_CAPABILITIES[engine].displayName} ${externalSessionId.slice(0, 8)}`;
  const model = asNonEmptyString(payload.model);
  const autoResume = payload.autoResume !== false;

  if (autoResume) {
    const started = await handleStart(
      {
        engine,
        mode: "interactive",
        resumeSessionId: externalSessionId,
        label,
        ...(model ? { model } : {})
      },
      caller ?? { workspace: callContext.workspace },
      callContext,
      { allowEmptyPrompt: true, autoFocus: true }
    );
    const id = asNonEmptyString(started.cliSessionId);
    if (id) {
      await safeEmitEvent(callContext, "focus.changed", { focusedCliSessionId: id });
    }
    return { imported: true, ...started };
  }

  const now = new Date().toISOString();
  const id = `cli_${engine}_${randomUUID().slice(0, 10)}`;
  const record: CliPersistedSessionRecord = {
    cliSessionId: id,
    engine,
    mode: "interactive",
    status: "exited",
    label,
    executionWorkspace: callContext.workspace,
    cwdRelative: ".",
    isWorktree: false,
    externalSessionId,
    ...(model ? { model } : {}),
    permissionMode: enginePreferences[engine]?.permissionMode ?? runtimeSettings.defaultPermissionMode,
    interactionMode: "default",
    serviceTier: enginePreferences[engine]?.serviceTier ?? "default",
    createdAt: now,
    updatedAt: now,
    lastAssistantText: "",
    lastActivitySummary: `已导入原生 ${ENGINE_CAPABILITIES[engine].displayName} 会话 (${externalSessionId.slice(0, 10)})`,
    turns: []
  };
  historyRecords.set(id, record);
  focusedCliSessionId = id;
  schedulePersist({ sessionId: id });
  await safeEmitEvent(callContext, "focus.changed", { focusedCliSessionId: id });
  return { imported: true, ...historyToSummary(record) };
}

async function handleDeleteSession(
  payload: Record<string, unknown>,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(payload.cliSessionId);
  if (!cliSessionId) throw new Error("cliSessionId is required.");

  return withSessionMutationGate(cliSessionId, async () => {
    const live = sessions.get(cliSessionId);
    const historical = historyRecords.get(cliSessionId);
    if (!live && !historical) {
      const fallbackFocus = focusedCliSessionId ?? listAllSessionSummaries()[0]?.cliSessionId ?? null;
      return {
        deleted: false,
        alreadyDeleted: true,
        cliSessionId,
        focusedCliSessionId: fallbackFocus
      };
    }

    if (live) {
      clearInteractiveIdleTimer(live);
      const needsKill =
        !live.executionSettled &&
        !isTerminalCliStatus(live.status) &&
        Boolean(live.codexHost || live.claudeSession || live.acpSession || live.processId);
      if (needsKill) {
        const stopRes = await stopExistingAdapter(live, callContext.process);
        if (!stopRes.executionSettled) {
          throw new Error(
            `Cannot delete session ${cliSessionId}: underlying process stop did not confirm execution settlement (${stopRes.error ?? "unconfirmed"}).`
          );
        }
        live.status = "stopped";
        live.endedAt = live.endedAt ?? new Date().toISOString();
      }
    }

    // Sync-Before-Ack (N45): atomically delete cold pages + session manifest + index entry in SQLite
    // BEFORE removing in-memory state or acknowledging `{ deleted: true }`.
    const persistCtx = lifecycleContext ?? callContext;
    await deleteSessionAtomically(persistCtx, cliSessionId);

    deletedSessionIds.add(cliSessionId);
    quarantinedCorruptSessions.delete(cliSessionId);
    purgeSubscriptionsForSession(cliSessionId);
    dirtySessionIds.delete(cliSessionId);

    const worktreeToRemove =
      payload.removeWorktree !== false
        ? live?.managedWorktreePath ?? historical?.managedWorktreePath
        : undefined;
    const worktreeRepoWs =
      live?.executionWorkspace ?? historical?.executionWorkspace ?? lifecycleContext?.workspace ?? callContext.workspace;
    await detachSessionFromPeerRooms(cliSessionId, callContext, "Session deleted.");
    if (live?.peerMcpRuntime?.tokenId) {
      await (callContext.peerBridge ?? lifecycleContext?.peerBridge)
        ?.revokeToken(live.peerMcpRuntime.tokenId)
        .catch(() => undefined);
      live.peerMcpRuntime = undefined;
    }

    if (live) {
      clearInteractiveIdleTimer(live);
      if (live.emitTimer) {
        clearTimeout(live.emitTimer);
        live.emitTimer = undefined;
      }
      live.waiters.clear();
      clearSessionFullText(live);
      sessions.delete(cliSessionId);
    }
    historyRecords.delete(cliSessionId);
    if (worktreeToRemove) {
      await removeManagedGitWorktree(callContext.process, worktreeRepoWs, worktreeToRemove).catch(() => undefined);
    }

    const remaining = listAllSessionSummaries();
    const focusChanged = focusedCliSessionId === cliSessionId;
    if (focusChanged) {
      focusedCliSessionId = remaining[0]?.cliSessionId;
    }
    const nextFocus = focusedCliSessionId ?? remaining[0]?.cliSessionId ?? null;

    const eventCtx = lifecycleContext ?? callContext;
    await safeEmitEvent(eventCtx, "session.deleted", {
      cliSessionId,
      focusedCliSessionId: nextFocus
    });
    if (focusChanged) {
      await safeEmitEvent(eventCtx, "focus.changed", { focusedCliSessionId: nextFocus });
    }

    return {
      deleted: true,
      cliSessionId,
      focusedCliSessionId: nextFocus,
      remainingCount: remaining.length
    };
  });
}

// ============================================================================
// Transcript / Read Payloads with Windowing, Pagination & Delta Catch-up
// ============================================================================

async function buildTranscriptPayload(
  ctx: PluginServiceContext | undefined,
  cliSessionId: string,
  options: { includeRawTail?: boolean; limitTurns?: number } = {}
): Promise<CliSessionTranscript> {
  const limitTurns = options.limitTurns ?? DEFAULT_TRANSCRIPT_TURN_WINDOW;
  const live = sessions.get(cliSessionId);
  const historical = live ? undefined : historyRecords.get(cliSessionId);
  if (!live && !historical) {
    throw new Error(`Managed CLI session not found: ${cliSessionId}`);
  }

  const hotTurns = live ? live.turns : historical!.turns;
  const coldHistory = live ? live.coldHistory : historical!.coldHistory ?? createEmptyColdHistory(hotTurns);

  let selectedTurns: CliTranscriptTurn[];
  let hasOlderTurns = false;

  if (hotTurns.length >= limitTurns) {
    const startIdx = hotTurns.length - limitTurns;
    selectedTurns = hotTurns.slice(startIdx);
    hasOlderTurns = startIdx > 0 || coldHistory.coldPages.length > 0;
  } else {
    const neededFromCold = limitTurns - hotTurns.length;
    const loadedColdTurns: CliTranscriptTurn[] = [];
    let pagesConsumed = 0;
    for (let i = coldHistory.coldPages.length - 1; i >= 0 && loadedColdTurns.length < neededFromCold; i -= 1) {
      const pageMeta = coldHistory.coldPages[i]!;
      const loaded = await readColdTurnPageStrict(ctx, pageMeta.key, {
        firstTurnIndex: pageMeta.firstTurnIndex,
        lastTurnIndex: pageMeta.lastTurnIndex
      });
      loadedColdTurns.unshift(...loaded.turns);
      pagesConsumed += 1;
    }
    const merged = [...loadedColdTurns, ...hotTurns];
    const startIdx = Math.max(0, merged.length - limitTurns);
    selectedTurns = merged.slice(startIdx);
    hasOlderTurns = startIdx > 0 || pagesConsumed < coldHistory.coldPages.length;
  }

  const wireSlice = selectedTurns.map((t) => projectTurnForWire(live, t));
  if (live) {
    return {
      summary: toSummary(live),
      latestDeltaSeq: live.deltaSeq,
      turns: wireSlice,
      hasOlderTurns,
      ...(wireSlice[0] ? { oldestTurnIndex: wireSlice[0].turnIndex } : {}),
      ...(coldHistory.truncation ? { historyTruncation: coldHistory.truncation } : {}),
      queue: [...live.queue],
      events: live.events.slice(-150),
      ...(options.includeRawTail
        ? { rawTail: { stdout: live.rawStdoutTail, stderr: live.rawStderrTail } }
        : {})
    };
  }
  return {
    summary: historyToSummary(historical!),
    latestDeltaSeq: 0,
    turns: wireSlice,
    hasOlderTurns,
    ...(wireSlice[0] ? { oldestTurnIndex: wireSlice[0].turnIndex } : {}),
    ...(coldHistory.truncation ? { historyTruncation: coldHistory.truncation } : {}),
    queue: [],
    events: []
  };
}

function listCallerSubscriptionsForCliSession(
  cliSessionId: string,
  caller?: CallerMetadata
): Array<{ subscriptionId: string; waitRef: string; until: WaitUntilMode; afterSeq: number }> {
  if (!caller?.runId && !caller?.sessionId) return [];
  const matches: Array<{ subscriptionId: string; waitRef: string; until: WaitUntilMode; afterSeq: number }> = [];
  for (const sub of waitSubscriptions.values()) {
    if (sub.cliSessionId !== cliSessionId) continue;
    const sameCaller =
      (caller.sessionId && sub.sessionId === caller.sessionId) ||
      (caller.runId && sub.runId === caller.runId);
    if (!sameCaller) continue;
    matches.push({
      subscriptionId: sub.subscriptionId,
      waitRef: buildSubscriptionWaitRef(sub.subscriptionId),
      until: sub.until,
      afterSeq: sub.afterSeq
    });
  }
  return matches;
}

async function handleRead(
  input: Record<string, unknown>,
  caller?: CallerMetadata,
  callContext?: PluginServiceContext
): Promise<Record<string, unknown>> {
  const cliSessionId = asNonEmptyString(input.cliSessionId);
  if (!cliSessionId) {
    return {
      focusedCliSessionId: focusedCliSessionId ?? listAllSessionSummaries()[0]?.cliSessionId ?? null,
      sessions: listAllSessionSummaries()
    };
  }
  const live = sessions.get(cliSessionId);
  const includeTranscript = input.includeTranscript === true;
  const includeRawTail = input.includeRawTail === true;

  if (!live) {
    const historical = historyRecords.get(cliSessionId);
    if (!historical) throw new Error(`Managed CLI session not found: ${cliSessionId}`);
    const turns = includeTranscript
      ? (await loadSessionHistoryBundle(lifecycleContext ?? callContext, cliSessionId)).turns
      : undefined;
    return {
      ...historyToSummary(historical),
      afterSeq: 0,
      nextSeq: 0,
      hasMore: false,
      events: [],
      ...(includeTranscript ? { turns: turns ?? historical.turns } : {})
    };
  }

  const afterSeq = asBoundedInt(input.afterSeq, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = asBoundedInt(input.limit, 50, 1, 200);
  const events = live.events.filter((item) => item.seq > afterSeq).slice(0, limit);
  const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq;
  const activeSubscriptions = listCallerSubscriptionsForCliSession(cliSessionId, caller);
  const turns = includeTranscript
    ? (await loadSessionHistoryBundle(lifecycleContext ?? callContext, cliSessionId)).turns
    : undefined;
  return {
    ...toSummary(live),
    afterSeq,
    nextSeq,
    hasMore: live.events.some((item) => item.seq > nextSeq),
    events,
    ...(activeSubscriptions.length > 0 ? { activeSubscriptions } : {}),
    ...(includeTranscript ? { turns: turns ?? live.turns } : {}),
    ...(includeRawTail
      ? { rawTail: { stdout: live.rawStdoutTail, stderr: live.rawStderrTail } }
      : {})
  };
}

// ============================================================================
// Hydration Helpers
// ============================================================================

function normalizeLoadedSessionRecord(
  entry: Record<string, unknown>,
  fallbackWorkspace: string
): CliPersistedSessionRecord | undefined {
  const id = asNonEmptyString(entry.cliSessionId);
  if (!id || !isCliEngine(entry.engine)) return undefined;
  const sanitizedTurns = Array.isArray(entry.turns) ? sanitizePersistedTurns(entry.turns as CliTranscriptTurn[]) : [];
  const coldHistory = normalizeColdHistory(entry.coldHistory, sanitizedTurns);
  const rawPendingInterventions: CliPendingIntervention[] = Array.isArray(entry.pendingInterventions)
    ? entry.pendingInterventions
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
        .map((item) => ({
          id: asNonEmptyString(item.id) ?? `int_${randomUUID().slice(0, 8)}`,
          requestId:
            typeof item.requestId === "string" || typeof item.requestId === "number" ? item.requestId : "recovered",
          kind: (asNonEmptyString(item.kind) as CliPendingIntervention["kind"]) ?? "control_request",
          method: asNonEmptyString(item.method) ?? "recovered",
          title: asNonEmptyString(item.title) ?? "Pending intervention",
          details: asObject(item.details),
          createdAt: asNonEmptyString(item.createdAt) ?? new Date().toISOString()
        }))
    : [];
  const rawStatus = isCliSessionStatus(entry.status) ? entry.status : undefined;
  const explicitUnsettled = entry.executionSettled === false;
  const recoverableIntervention = rawStatus === "needs_intervention" && rawPendingInterventions.length > 0;
  let status: CliSessionStatus;
  let executionSettled: boolean;
  if (recoverableIntervention) {
    status = "needs_intervention";
    executionSettled = false;
  } else if (explicitUnsettled && rawStatus && !isTerminalCliStatus(rawStatus)) {
    status = rawStatus;
    executionSettled = false;
  } else if (rawStatus && isTerminalCliStatus(rawStatus)) {
    status = rawStatus;
    executionSettled = true;
  } else {
    status = "exited";
    executionSettled = true;
  }

  return {
    cliSessionId: id,
    engine: entry.engine,
    mode: entry.mode === "oneshot" ? "oneshot" : "interactive",
    status,
    ...(asNonEmptyString(entry.label) ? { label: asNonEmptyString(entry.label) } : {}),
    executionWorkspace: asNonEmptyString(entry.executionWorkspace) ?? fallbackWorkspace,
    cwdRelative: asNonEmptyString(entry.cwdRelative) ?? ".",
    isWorktree: entry.isWorktree === true,
    ...(asNonEmptyString(entry.ownerSessionId) ? { ownerSessionId: asNonEmptyString(entry.ownerSessionId) } : {}),
    ...(asNonEmptyString(entry.ownerRunId) ? { ownerRunId: asNonEmptyString(entry.ownerRunId) } : {}),
    ...(asNonEmptyString(entry.ownerAgentId) ? { ownerAgentId: asNonEmptyString(entry.ownerAgentId) } : {}),
    ...(asNonEmptyString(entry.externalSessionId) ? { externalSessionId: asNonEmptyString(entry.externalSessionId) } : {}),
    ...(asNonEmptyString(entry.model) ? { model: asNonEmptyString(entry.model) } : {}),
    ...(asNonEmptyString(entry.reasoningEffort) ? { reasoningEffort: asNonEmptyString(entry.reasoningEffort) } : {}),
    ...(asNonEmptyString(entry.approvalPolicy) ? { approvalPolicy: asNonEmptyString(entry.approvalPolicy) } : {}),
    permissionMode: isCliPermissionMode(entry.permissionMode)
      ? entry.permissionMode
      : mapApprovalPolicyToPermissionMode(asNonEmptyString(entry.approvalPolicy)),
    interactionMode: isCliInteractionMode(entry.interactionMode) ? entry.interactionMode : "default",
    serviceTier: isCliServiceTier(entry.serviceTier) ? entry.serviceTier : "default",
    ...(asNonEmptyString(entry.sandbox) ? { sandbox: asNonEmptyString(entry.sandbox) } : {}),
    ...(Array.isArray(entry.extraArgs)
      ? { extraArgs: entry.extraArgs.filter((v): v is string => typeof v === "string") }
      : {}),
    createdAt: asNonEmptyString(entry.createdAt) ?? new Date().toISOString(),
    updatedAt: asNonEmptyString(entry.updatedAt) ?? new Date().toISOString(),
    ...(asNonEmptyString(entry.endedAt) ? { endedAt: asNonEmptyString(entry.endedAt) } : {}),
    ...(typeof entry.exitCode === "number" ? { exitCode: entry.exitCode } : {}),
    ...(asNonEmptyString(entry.signal) ? { signal: asNonEmptyString(entry.signal) } : {}),
    executionSettled,
    ...(!executionSettled && asNonEmptyString(entry.processId) ? { processId: asNonEmptyString(entry.processId) } : {}),
    ...(!executionSettled && asNonEmptyString(entry.activeTurnId) ? { activeTurnId: asNonEmptyString(entry.activeTurnId) } : {}),
    ...(rawPendingInterventions.length > 0 && !executionSettled ? { pendingInterventions: rawPendingInterventions } : {}),
    lastAssistantText: typeof entry.lastAssistantText === "string" ? entry.lastAssistantText : "",
    lastActivitySummary: typeof entry.lastActivitySummary === "string" ? entry.lastActivitySummary : "历史托管会话",
    ...(asNonEmptyString(entry.lastError) ? { lastError: stripAnsi(asNonEmptyString(entry.lastError)!) } : {}),
    ...(entry.totalUsage && typeof entry.totalUsage === "object" && !Array.isArray(entry.totalUsage)
      ? { totalUsage: entry.totalUsage as Record<string, unknown> }
      : {}),
    ...(entry.contextUsage && typeof entry.contextUsage === "object" && !Array.isArray(entry.contextUsage)
      ? { contextUsage: entry.contextUsage as CliContextUsage }
      : {}),
    ...(typeof entry.totalCostUsd === "number" ? { totalCostUsd: entry.totalCostUsd } : {}),
    ...(asNonEmptyString(entry.forkedFromSessionId)
      ? { forkedFromSessionId: asNonEmptyString(entry.forkedFromSessionId) }
      : {}),
    ...(isCliEngine(entry.handoffFromEngine) ? { handoffFromEngine: entry.handoffFromEngine } : {}),
    ...(entry.isolation === "worktree" || entry.isolation === "shared" ? { isolation: entry.isolation } : {}),
    ...(asNonEmptyString(entry.managedWorktreePath)
      ? { managedWorktreePath: asNonEmptyString(entry.managedWorktreePath) }
      : {}),
    ...(asNonEmptyString(entry.worktreeBaseCommit)
      ? { worktreeBaseCommit: asNonEmptyString(entry.worktreeBaseCommit) }
      : {}),
    ...(typeof entry.keepWorktreeOnStop === "boolean" ? { keepWorktreeOnStop: entry.keepWorktreeOnStop } : {}),
    ...(asNonEmptyString(entry.roomId) ? { roomId: asNonEmptyString(entry.roomId) } : {}),
    ...(asNonEmptyString(entry.roomAlias) ? { roomAlias: asNonEmptyString(entry.roomAlias) } : {}),
    ...(asNonEmptyString(entry.roomRole) ? { roomRole: asNonEmptyString(entry.roomRole) } : {}),
    ...(entry.peerTransport === "mcp" || entry.peerTransport === "envelope"
      ? { peerTransport: entry.peerTransport }
      : {}),
    turns: sanitizedTurns,
    turnsColdOnDisk: entry.turnsColdOnDisk === true || (sanitizedTurns.length === 0 && coldHistory.coldPages.length > 0),
    coldHistory
  };
}

function loadPreferencesFromRecord(rawPrefs: Record<string, unknown>): Partial<Record<CliEngine, CliEnginePreference>> {
  const out: Partial<Record<CliEngine, CliEnginePreference>> = {};
  for (const engine of ALL_CLI_ENGINES) {
    const entry = asObject(rawPrefs[engine]);
    const model = asNonEmptyString(entry.model);
    const reasoningEffort = isCliReasoningEffort(entry.reasoningEffort) ? entry.reasoningEffort : undefined;
    const permissionMode = isCliPermissionMode(entry.permissionMode) ? entry.permissionMode : undefined;
    const serviceTier = isCliServiceTier(entry.serviceTier) ? entry.serviceTier : undefined;
    const followUpMode = entry.followUpMode === "steer" || entry.followUpMode === "queue" ? entry.followUpMode : undefined;
    const command = engine === "acp" ? asNonEmptyString(entry.command) : undefined;
    if (model || reasoningEffort || permissionMode || serviceTier || followUpMode || command) {
      out[engine] = {
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...(followUpMode ? { followUpMode } : {}),
        ...(command ? { command } : {})
      };
    }
  }
  return out;
}

function withPrefsMutationGate<T>(fn: () => Promise<T>): Promise<T> {
  const prev = prefsMutationChain.catch(() => undefined);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  prefsMutationChain = prev.then(() => gate);
  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
    }
  });
}

// ============================================================================
// Unified Peer Hub Runtime (Workflow + Envelope + Peer-Bus MCP, v0.10.0)
// ============================================================================

const MAX_PEER_ROOMS = 32;
const MAX_LEDGER_MESSAGES_PER_ROOM = 200;

type PeerRoomMemberRecord = {
  cliSessionId: string;
  alias: string;
  engine: CliEngine;
  role?: string;
  canWrite: boolean;
  transport: PeerMemberTransportMode;
  transportReason?: string;
  isolation: CliWorkspaceIsolation;
  worktreePath?: string;
  done: boolean;
  briefInjected: boolean;
  joinedAt: string;
  tokenId?: string;
};

type PeerRoomSubscription = {
  subscriptionId: string;
  runId: string;
  sessionId?: string;
  toolCallId?: string;
};

type PeerRoomRecord = {
  roomId: string;
  title: string;
  mode: PeerRoomMode;
  preset?: PeerRoomPreset;
  status: PeerRoomStatus;
  statusReason?: string;
  hops: number;
  noDiffRounds: number;
  lastGitFingerprint?: string;
  createdAt: string;
  updatedAt: string;
  convergedAt?: string;
  trippedAt?: string;
  guards: PeerRoomGuards;
  rules: PeerWorkflowRule[];
  members: Map<string, PeerRoomMemberRecord>; // keyed by cliSessionId
  ledger: PeerMessage[];
  recentDedupe: Map<string, number>;
  subscription?: PeerRoomSubscription;
  wallTimer?: ReturnType<typeof setTimeout>;
};

type PendingPeerAsk = {
  askId: string;
  roomId: string;
  msgId: string;
  fromSessionId: string;
  fromAlias: string;
  targetSessionId: string;
  targetAlias: string;
  minCompletedTurns: number;
  resolve: (result: Record<string, unknown>) => void;
  clear: () => void;
};

const peerRooms = new Map<string, PeerRoomRecord>();
const sessionToRoomId = new Map<string, string>();
const peerBridgeSubjects = new Map<string, { roomId: string; cliSessionId: string; alias: string }>();
const pendingPeerAsks = new Map<string, PendingPeerAsk>(); // keyed by askId
const peerAskWaitFor = new Map<string, Set<string>>(); // fromSessionId -> Set<targetSessionId>

function addWaitForEdge(fromId: string, toId: string): void {
  let set = peerAskWaitFor.get(fromId);
  if (!set) {
    set = new Set();
    peerAskWaitFor.set(fromId, set);
  }
  set.add(toId);
}

function removeWaitForEdge(fromId: string, toId: string): void {
  const set = peerAskWaitFor.get(fromId);
  if (!set) return;
  set.delete(toId);
  if (set.size === 0) peerAskWaitFor.delete(fromId);
}

function clearPeerRoomTimer(room: PeerRoomRecord): void {
  if (room.wallTimer) {
    clearTimeout(room.wallTimer);
    room.wallTimer = undefined;
  }
}

function armPeerRoomWallTimer(room: PeerRoomRecord): void {
  clearPeerRoomTimer(room);
  if (room.status !== "active") return;
  const elapsed = Math.max(0, Date.now() - Date.parse(room.createdAt));
  const remaining = Math.max(100, room.guards.maxWallTimeMs - elapsed);
  room.wallTimer = setTimeout(() => {
    room.wallTimer = undefined;
    if (room.status !== "active") return;
    tripPeerRoom(room, `Room wall-time limit reached (${Math.round(room.guards.maxWallTimeMs / 1000)}s).`);
  }, remaining);
  room.wallTimer.unref?.();
}

function findRoomMemberByAlias(room: PeerRoomRecord, alias: string): PeerRoomMemberRecord | undefined {
  const target = alias.trim().toLowerCase();
  for (const m of room.members.values()) {
    if (m.alias.toLowerCase() === target) return m;
  }
  return undefined;
}

function resolveMemberStatus(member: PeerRoomMemberRecord): CliSessionStatus {
  const live = sessions.get(member.cliSessionId);
  if (live) return live.status;
  const hist = historyRecords.get(member.cliSessionId);
  if (hist) return hist.status;
  return "exited";
}

function toPeerRoomSummary(room: PeerRoomRecord): PeerRoomSummary {
  const members: PeerRoomMemberSummary[] = [...room.members.values()].map((m) => ({
    cliSessionId: m.cliSessionId,
    alias: m.alias,
    engine: m.engine,
    ...(m.role ? { role: m.role } : {}),
    canWrite: m.canWrite,
    transport: m.transport,
    ...(m.transportReason ? { transportReason: m.transportReason } : {}),
    status: resolveMemberStatus(m),
    isolation: m.isolation,
    ...(m.worktreePath ? { worktreePath: m.worktreePath } : {}),
    ...(m.done ? { done: true } : {}),
    joinedAt: m.joinedAt
  }));
  let pendingAskCount = 0;
  for (const ask of pendingPeerAsks.values()) {
    if (ask.roomId === room.roomId) pendingAskCount += 1;
  }
  const lastMessage = room.ledger[room.ledger.length - 1];
  return {
    roomId: room.roomId,
    title: room.title,
    mode: room.mode,
    ...(room.preset ? { preset: room.preset } : {}),
    status: room.status,
    ...(room.statusReason ? { statusReason: room.statusReason } : {}),
    hops: room.hops,
    maxHops: room.guards.maxHops,
    noDiffRounds: room.noDiffRounds,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    ...(room.convergedAt ? { convergedAt: room.convergedAt } : {}),
    ...(room.trippedAt ? { trippedAt: room.trippedAt } : {}),
    guards: { ...room.guards },
    rules: room.rules.map((r) => ({ ...r })),
    members,
    messageCount: room.ledger.length,
    ...(lastMessage ? { lastMessage } : {}),
    pendingAskCount,
    ...(room.subscription
      ? {
          subscriptionId: room.subscription.subscriptionId,
          waitRef: buildSubscriptionWaitRef(room.subscription.subscriptionId)
        }
      : {})
  };
}

function listPeerRoomSummaries(): PeerRoomSummary[] {
  return [...peerRooms.values()]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .map(toPeerRoomSummary);
}

function serializePeerRoomsForCheckpoint(): PeerPersistedRoomRecord[] {
  return [...peerRooms.values()]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_PEER_ROOMS)
    .map((room) => ({
      roomId: room.roomId,
      title: room.title,
      mode: room.mode,
      ...(room.preset ? { preset: room.preset } : {}),
      status: room.status,
      ...(room.statusReason ? { statusReason: room.statusReason } : {}),
      hops: room.hops,
      noDiffRounds: room.noDiffRounds,
      ...(room.lastGitFingerprint ? { lastGitFingerprint: room.lastGitFingerprint } : {}),
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      ...(room.convergedAt ? { convergedAt: room.convergedAt } : {}),
      ...(room.trippedAt ? { trippedAt: room.trippedAt } : {}),
      guards: { ...room.guards },
      rules: room.rules.map((r) => ({ ...r })),
      members: [...room.members.values()].map((m) => ({
        cliSessionId: m.cliSessionId,
        alias: m.alias,
        engine: m.engine,
        ...(m.role ? { role: m.role } : {}),
        canWrite: m.canWrite,
        transport: m.transport,
        ...(m.transportReason ? { transportReason: m.transportReason } : {}),
        isolation: m.isolation,
        ...(m.worktreePath ? { worktreePath: m.worktreePath } : {}),
        done: m.done,
        briefInjected: m.briefInjected,
        joinedAt: m.joinedAt
      })),
      ledger: room.ledger.slice(-MAX_LEDGER_MESSAGES_PER_ROOM)
    }));
}

function hydratePeerRoomsFromCheckpoint(rawValue: unknown): void {
  const rawObj = asObject(rawValue);
  const items = Array.isArray(rawObj.rooms) ? rawObj.rooms : [];
  peerRooms.clear();
  sessionToRoomId.clear();
  for (const item of items) {
    const rec = asObject(item);
    const roomId = asNonEmptyString(rec.roomId);
    const title = asNonEmptyString(rec.title);
    if (!roomId || !title) continue;
    const mode: PeerRoomMode = isPeerRoomMode(rec.mode) ? rec.mode : "hybrid";
    const preset = isPeerRoomPreset(rec.preset) ? rec.preset : undefined;
    const rawStatus = asNonEmptyString(rec.status);
    const status: PeerRoomStatus =
      rawStatus === "active" ||
      rawStatus === "paused" ||
      rawStatus === "converged" ||
      rawStatus === "tripped" ||
      rawStatus === "closed"
        ? rawStatus === "active"
          ? "paused" // After service restart, require explicit resume before auto-forwarding.
          : rawStatus
        : "closed";
    const members = new Map<string, PeerRoomMemberRecord>();
    const rawMembers = Array.isArray(rec.members) ? rec.members : [];
    for (const rm of rawMembers) {
      const mr = asObject(rm);
      const cliSessionId = asNonEmptyString(mr.cliSessionId);
      const alias = asNonEmptyString(mr.alias);
      if (!cliSessionId || !alias || !isCliEngine(mr.engine)) continue;
      members.set(cliSessionId, {
        cliSessionId,
        alias,
        engine: mr.engine,
        ...(asNonEmptyString(mr.role) ? { role: asNonEmptyString(mr.role) } : {}),
        canWrite: mr.canWrite !== false,
        transport: mr.transport === "mcp" ? "mcp" : "envelope",
        ...(asNonEmptyString(mr.transportReason) ? { transportReason: asNonEmptyString(mr.transportReason) } : {}),
        isolation: mr.isolation === "worktree" ? "worktree" : "shared",
        ...(asNonEmptyString(mr.worktreePath) ? { worktreePath: asNonEmptyString(mr.worktreePath) } : {}),
        done: mr.done === true,
        briefInjected: mr.briefInjected === true,
        joinedAt: asNonEmptyString(mr.joinedAt) ?? new Date().toISOString()
      });
      if (status !== "closed") {
        sessionToRoomId.set(cliSessionId, roomId);
      }
    }
    const rawRules = Array.isArray(rec.rules) ? rec.rules : [];
    const rules: PeerWorkflowRule[] = rawRules
      .map((rr) => {
        const ro = asObject(rr);
        const from = asNonEmptyString(ro.from);
        const to = asNonEmptyString(ro.to);
        if (!from || !to) return undefined;
        return {
          from,
          to,
          on: isPeerWorkflowTrigger(ro.on) ? ro.on : "turn_completed",
          ...(asNonEmptyString(ro.template) ? { template: asNonEmptyString(ro.template) } : {})
        };
      })
      .filter((x): x is PeerWorkflowRule => Boolean(x));
    const ledger = Array.isArray(rec.ledger)
      ? (rec.ledger as PeerMessage[]).slice(-MAX_LEDGER_MESSAGES_PER_ROOM)
      : [];
    peerRooms.set(roomId, {
      roomId,
      title,
      mode,
      ...(preset ? { preset } : {}),
      status,
      ...(rawStatus === "active"
        ? { statusReason: "Paused after plugin service restart; call room(action='resume') or click Resume to continue." }
        : asNonEmptyString(rec.statusReason)
          ? { statusReason: asNonEmptyString(rec.statusReason) }
          : {}),
      hops: typeof rec.hops === "number" && Number.isFinite(rec.hops) ? Math.max(0, Math.floor(rec.hops)) : 0,
      noDiffRounds:
        typeof rec.noDiffRounds === "number" && Number.isFinite(rec.noDiffRounds)
          ? Math.max(0, Math.floor(rec.noDiffRounds))
          : 0,
      ...(asNonEmptyString(rec.lastGitFingerprint) ? { lastGitFingerprint: asNonEmptyString(rec.lastGitFingerprint) } : {}),
      createdAt: asNonEmptyString(rec.createdAt) ?? new Date().toISOString(),
      updatedAt: asNonEmptyString(rec.updatedAt) ?? new Date().toISOString(),
      ...(asNonEmptyString(rec.convergedAt) ? { convergedAt: asNonEmptyString(rec.convergedAt) } : {}),
      ...(asNonEmptyString(rec.trippedAt) ? { trippedAt: asNonEmptyString(rec.trippedAt) } : {}),
      guards: normalizePeerRoomGuards(rec.guards),
      rules,
      members,
      ledger,
      recentDedupe: new Map()
    });
  }
}

function emitPeerRoomUpdated(room: PeerRoomRecord, latestMessage?: PeerMessage): void {
  const ctx = lifecycleContext;
  if (!ctx) return;
  void safeEmitEvent(
    ctx,
    "room.updated",
    toStrictJsonValue({
      room: toPeerRoomSummary(room),
      ...(latestMessage ? { message: latestMessage } : {}),
      rooms: listPeerRoomSummaries()
    })
  );
}

function wakePeerRoomSubscriber(
  room: PeerRoomRecord,
  reason: "converged" | "tripped" | "needs_intervention" | "member_failed" | "member_exited" | "closed",
  detail: Record<string, unknown> = {}
): void {
  const sub = room.subscription;
  const ctx = lifecycleContext;
  if (!sub || !ctx) return;
  const isClosed = reason === "converged" || reason === "tripped" || reason === "closed";
  if (isClosed) {
    room.subscription = undefined;
  }
  const waitRef = buildSubscriptionWaitRef(sub.subscriptionId);
  const summary = toPeerRoomSummary(room);
  const recentLedger = room.ledger.slice(-8).map((m) => ({
    msgId: m.msgId,
    from: m.fromAlias,
    to: m.toAlias,
    kind: m.kind,
    ...(m.verdict ? { verdict: m.verdict } : {}),
    transport: m.transport,
    hop: m.hop,
    body: truncateText(m.body, 1_200),
    createdAt: m.createdAt
  }));
  const payload = toStrictJsonValue({
    subscriptionId: sub.subscriptionId,
    waitRef,
    roomId: room.roomId,
    title: room.title,
    reason,
    subscriptionClosed: isClosed,
    roomStatus: room.status,
    ...(room.statusReason ? { statusReason: room.statusReason } : {}),
    hops: room.hops,
    maxHops: room.guards.maxHops,
    members: summary.members,
    recentMessages: recentLedger,
    ...detail
  });
  void safeEmitEvent(ctx, "cli.room.updated", payload);
  if (ctx.sessionWake && sub.runId) {
    void ctx.sessionWake
      .wake({
        subscriptionId: sub.subscriptionId,
        runId: sub.runId,
        ...(sub.sessionId ? { sessionId: sub.sessionId } : {}),
        ...(sub.toolCallId ? { toolCallId: sub.toolCallId } : {}),
        topic: "cli.room.updated",
        payload
      })
      .catch(() => undefined);
  }
}

function cancelPendingAsksForSession(cliSessionId: string, reason: string): void {
  for (const [askId, ask] of [...pendingPeerAsks.entries()]) {
    if (ask.targetSessionId === cliSessionId || ask.fromSessionId === cliSessionId) {
      ask.clear();
      pendingPeerAsks.delete(askId);
      removeWaitForEdge(ask.fromSessionId, ask.targetSessionId);
      ask.resolve({ ok: false, error: reason, askId, msgId: ask.msgId });
    }
  }
}

function cancelPendingAsksForRoom(roomId: string, reason: string): void {
  for (const [askId, ask] of [...pendingPeerAsks.entries()]) {
    if (ask.roomId === roomId) {
      ask.clear();
      pendingPeerAsks.delete(askId);
      removeWaitForEdge(ask.fromSessionId, ask.targetSessionId);
      ask.resolve({ ok: false, error: reason, askId, msgId: ask.msgId });
    }
  }
}

function appendPeerMessageBlock(
  session: SessionRecord,
  msg: PeerMessage,
  direction: "outbound" | "inbound",
  peerSessionId: string | undefined,
  maxHops: number
): void {
  const now = msg.createdAt;
  const turn =
    session.turns[session.turns.length - 1] ??
    startTranscriptTurn(session, "peer", `${msg.fromAlias} → ${msg.toAlias}: ${truncateText(msg.body, 160)}`);
  const block: CliTranscriptBlock = {
    id: `blk_${turn.turnIndex}_peer_${msg.msgId}_${direction}`,
    turnIndex: turn.turnIndex,
    kind: "peer_message",
    status: "completed",
    title: `${msg.fromAlias} → ${msg.toAlias}`,
    text: truncateText(msg.body, MAX_BLOCK_TEXT_CHARS),
    meta: {
      roomId: msg.roomId,
      msgId: msg.msgId,
      fromAlias: msg.fromAlias,
      toAlias: msg.toAlias,
      kind: msg.kind,
      ...(msg.verdict ? { verdict: msg.verdict } : {}),
      transport: msg.transport,
      hop: msg.hop,
      maxHops,
      direction,
      ...(peerSessionId ? { peerSessionId } : {}),
      ...(msg.replyToMsgId ? { replyToMsgId: msg.replyToMsgId } : {})
    },
    startedAt: now,
    updatedAt: now
  };
  turn.blocks.push(block);
  pushDelta(session, { kind: "block.upsert", turnIndex: turn.turnIndex, block: projectBlockForWire(session, block) }, true);
  recordEvent(
    session,
    "peer.message",
    `[${direction === "outbound" ? "发出" : "收到"} · ${msg.transport} · Hop ${msg.hop}/${maxHops}] ${msg.fromAlias} → ${msg.toAlias} (${msg.kind}${msg.verdict ? `/${msg.verdict}` : ""}): ${truncateText(msg.body, 160)}`,
    {
      roomId: msg.roomId,
      msgId: msg.msgId,
      fromAlias: msg.fromAlias,
      toAlias: msg.toAlias,
      kind: msg.kind,
      ...(msg.verdict ? { verdict: msg.verdict } : {}),
      transport: msg.transport,
      hop: msg.hop,
      direction
    }
  );
}

function convergePeerRoom(room: PeerRoomRecord, reason: string, finalSummary?: string, verdict?: PeerReviewVerdict): void {
  if (room.status === "converged" || room.status === "closed") return;
  const now = new Date().toISOString();
  room.status = "converged";
  room.statusReason = reason;
  room.convergedAt = now;
  room.updatedAt = now;
  clearPeerRoomTimer(room);
  cancelPendingAsksForRoom(room.roomId, `Room converged: ${reason}`);
  schedulePersist({ rooms: true });
  emitPeerRoomUpdated(room);
  wakePeerRoomSubscriber(room, "converged", {
    ...(finalSummary ? { finalSummary: truncateText(finalSummary, 4_000) } : {}),
    ...(verdict ? { verdict } : {})
  });
}

function tripPeerRoom(room: PeerRoomRecord, reason: string): void {
  if (room.status === "tripped" || room.status === "converged" || room.status === "closed") return;
  const now = new Date().toISOString();
  room.status = "tripped";
  room.statusReason = reason;
  room.trippedAt = now;
  room.updatedAt = now;
  clearPeerRoomTimer(room);
  cancelPendingAsksForRoom(room.roomId, `Room guardrail tripped: ${reason}`);
  schedulePersist({ rooms: true });
  emitPeerRoomUpdated(room);
  wakePeerRoomSubscriber(room, "tripped", { guardrailReason: reason });
}

function pausePeerRoom(room: PeerRoomRecord, reason: string): void {
  if (room.status === "closed" || room.status === "converged" || room.status === "paused") return;
  room.status = "paused";
  room.statusReason = reason;
  room.updatedAt = new Date().toISOString();
  clearPeerRoomTimer(room);
  schedulePersist({ rooms: true });
  emitPeerRoomUpdated(room);
}

function ensureMemberBriefPrefix(room: PeerRoomRecord, member: PeerRoomMemberRecord): string {
  if (member.briefInjected) return "";
  member.briefInjected = true;
  const roster = [...room.members.values()].map((m) => ({
    alias: m.alias,
    engine: m.engine,
    ...(m.role ? { role: m.role } : {}),
    canWrite: m.canWrite
  }));
  return `${buildPeerMemberSystemBrief({
    roomId: room.roomId,
    title: room.title,
    mode: room.mode,
    maxHops: room.guards.maxHops,
    self: {
      alias: member.alias,
      ...(member.role ? { role: member.role } : {}),
      canWrite: member.canWrite,
      transport: member.transport,
      ...(member.worktreePath ? { worktreePath: member.worktreePath } : {})
    },
    members: roster,
    rules: room.rules
  })}\n\n---\n\n`;
}

async function deliverPeerMessage(
  room: PeerRoomRecord,
  input: {
    fromAlias: string;
    fromSessionId?: string;
    toAlias: string;
    kind: PeerMessageKind;
    verdict?: PeerReviewVerdict;
    transport: PeerTransport;
    body: string;
    replyToMsgId?: string;
    ruleTemplate?: string;
    askMode?: boolean;
    countHop?: boolean;
    skipTargetDispatch?: boolean;
  },
  callContext: PluginServiceContext
): Promise<{
  ok: boolean;
  deduped?: boolean;
  tripped?: boolean;
  converged?: boolean;
  error?: string;
  message?: PeerMessage;
  deliveries?: Array<{ alias: string; cliSessionId: string; queued?: boolean; deliveryMode?: string; error?: string }>;
}> {
  if (room.status !== "active" && input.transport !== "human") {
    return {
      ok: false,
      error: `Room ${room.roomId} is '${room.status}' (${room.statusReason ?? "not active"}); peer delivery blocked.`
    };
  }
  const nowMs = Date.now();
  if (input.transport !== "human" && nowMs - Date.parse(room.createdAt) > room.guards.maxWallTimeMs) {
    tripPeerRoom(room, `Room wall-time limit reached (${Math.round(room.guards.maxWallTimeMs / 1000)}s).`);
    return { ok: false, tripped: true, error: room.statusReason };
  }

  const trimmedBody = truncateText(input.body.trim(), 12_000);
  if (!trimmedBody && input.kind !== "done") {
    return { ok: false, error: "Peer message body must be non-empty." };
  }

  // Handle explicit completion (`kind === "done"`) first without wasting a hop.
  if (input.kind === "done") {
    const senderMember = input.fromSessionId ? room.members.get(input.fromSessionId) : findRoomMemberByAlias(room, input.fromAlias);
    if (senderMember) senderMember.done = true;
    const msg: PeerMessage = {
      msgId: `pmsg_${randomUUID().slice(0, 10)}`,
      roomId: room.roomId,
      fromAlias: input.fromAlias,
      ...(input.fromSessionId ? { fromSessionId: input.fromSessionId } : {}),
      toAlias: input.toAlias || "*",
      toSessionIds: [],
      kind: "done",
      ...(input.verdict ? { verdict: input.verdict } : {}),
      transport: input.transport,
      hop: room.hops,
      body: trimmedBody || "Completed.",
      ...(input.replyToMsgId ? { replyToMsgId: input.replyToMsgId } : {}),
      createdAt: new Date(nowMs).toISOString()
    };
    room.ledger.push(msg);
    if (room.ledger.length > MAX_LEDGER_MESSAGES_PER_ROOM) {
      room.ledger.splice(0, room.ledger.length - MAX_LEDGER_MESSAGES_PER_ROOM);
    }
    room.updatedAt = msg.createdAt;
    if (input.fromSessionId) {
      const fromSess = sessions.get(input.fromSessionId);
      if (fromSess) appendPeerMessageBlock(fromSess, msg, "outbound", undefined, room.guards.maxHops);
    }
    convergePeerRoom(
      room,
      `Member '${input.fromAlias}' signalled done${input.verdict ? ` (${input.verdict})` : ""}.`,
      msg.body,
      input.verdict
    );
    return { ok: true, converged: true, message: msg, deliveries: [] };
  }

  // Deduplication window guardrail
  if (room.guards.dedupeWindowMs > 0 && input.transport !== "human" && !input.skipTargetDispatch) {
    for (const [k, ts] of room.recentDedupe.entries()) {
      if (nowMs - ts > room.guards.dedupeWindowMs) room.recentDedupe.delete(k);
    }
    const dedupeKey = buildPeerMessageDedupeKey({
      fromAlias: input.fromAlias,
      toAlias: input.toAlias,
      kind: input.kind,
      ...(input.verdict ? { verdict: input.verdict } : {}),
      body: trimmedBody
    });
    const lastSeen = room.recentDedupe.get(dedupeKey);
    if (lastSeen !== undefined && nowMs - lastSeen <= room.guards.dedupeWindowMs) {
      return { ok: true, deduped: true, deliveries: [] };
    }
    room.recentDedupe.set(dedupeKey, nowMs);
  }

  // Resolve target members
  let targets: PeerRoomMemberRecord[];
  if (input.toAlias === "*") {
    targets = [...room.members.values()].filter((m) => m.cliSessionId !== input.fromSessionId);
  } else {
    const matched = findRoomMemberByAlias(room, input.toAlias);
    if (!matched) {
      const known = [...room.members.values()].map((m) => m.alias).join(", ");
      return { ok: false, error: `Unknown peer alias '${input.toAlias}'. Active aliases: ${known}` };
    }
    if (matched.cliSessionId === input.fromSessionId) {
      return { ok: false, error: `Cannot route a peer message to self ('${matched.alias}').` };
    }
    targets = [matched];
  }
  if (targets.length === 0) {
    return { ok: false, error: "No recipient peers available in this room." };
  }

  const shouldCountHop = input.countHop !== false && input.transport !== "human" && !input.skipTargetDispatch;
  if (shouldCountHop && room.hops >= room.guards.maxHops) {
    tripPeerRoom(room, `Room maxHops limit reached (${room.hops}/${room.guards.maxHops}).`);
    return { ok: false, tripped: true, error: room.statusReason };
  }
  if (shouldCountHop) {
    room.hops += 1;
  }

  const msg: PeerMessage = {
    msgId: `pmsg_${randomUUID().slice(0, 10)}`,
    roomId: room.roomId,
    fromAlias: input.fromAlias,
    ...(input.fromSessionId ? { fromSessionId: input.fromSessionId } : {}),
    toAlias: input.toAlias,
    toSessionIds: targets.map((t) => t.cliSessionId),
    kind: input.kind,
    ...(input.verdict ? { verdict: input.verdict } : {}),
    transport: input.transport,
    hop: room.hops,
    body: trimmedBody,
    ...(input.replyToMsgId ? { replyToMsgId: input.replyToMsgId } : {}),
    createdAt: new Date(nowMs).toISOString()
  };

  room.ledger.push(msg);
  if (room.ledger.length > MAX_LEDGER_MESSAGES_PER_ROOM) {
    room.ledger.splice(0, room.ledger.length - MAX_LEDGER_MESSAGES_PER_ROOM);
  }
  room.updatedAt = msg.createdAt;

  if (input.fromSessionId) {
    const senderSession = sessions.get(input.fromSessionId);
    if (senderSession) {
      appendPeerMessageBlock(senderSession, msg, "outbound", targets[0]?.cliSessionId, room.guards.maxHops);
    }
  }

  const deliveries: Array<{ alias: string; cliSessionId: string; queued?: boolean; deliveryMode?: string; error?: string }> = [];
  if (!input.skipTargetDispatch) {
    const dispatchCtx = lifecycleContext ?? callContext;
    for (const target of targets) {
      try {
        const briefPrefix = ensureMemberBriefPrefix(room, target);
        const promptBody =
          briefPrefix +
          buildForwardedPeerPrompt(msg, room.guards.maxHops, {
            ...(input.ruleTemplate ? { ruleTemplate: input.ruleTemplate } : {}),
            ...(input.askMode ? { askMode: true } : {})
          });
        const steerRes = await handleSteer(
          {
            cliSessionId: target.cliSessionId,
            message: promptBody,
            strategy: "auto",
            autoSubscribe: false,
            _fromPeer: true
          },
          dispatchCtx
        );
        const targetSession = sessions.get(target.cliSessionId);
        if (targetSession) {
          appendPeerMessageBlock(targetSession, msg, "inbound", input.fromSessionId, room.guards.maxHops);
        }
        deliveries.push({
          alias: target.alias,
          cliSessionId: target.cliSessionId,
          queued: steerRes.queued === true,
          ...(typeof steerRes.deliveryMode === "string" ? { deliveryMode: steerRes.deliveryMode } : {})
        });
      } catch (err) {
        deliveries.push({
          alias: target.alias,
          cliSessionId: target.cliSessionId,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  } else {
    for (const target of targets) {
      const targetSession = sessions.get(target.cliSessionId);
      if (targetSession) {
        appendPeerMessageBlock(targetSession, msg, "inbound", input.fromSessionId, room.guards.maxHops);
      }
      deliveries.push({ alias: target.alias, cliSessionId: target.cliSessionId, deliveryMode: "peer_ask.reply" });
    }
  }

  schedulePersist({ rooms: true });
  emitPeerRoomUpdated(room, msg);
  return { ok: true, message: msg, deliveries };
}

async function dispatchPeerMcpTool(
  callerSessionId: string,
  toolName: string,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const roomId = sessionToRoomId.get(callerSessionId);
  const room = roomId ? peerRooms.get(roomId) : undefined;
  const self = room?.members.get(callerSessionId);
  if (!room || !self) {
    return { ok: false, error: "This CLI session is not currently attached to an active CoTree Peer Room." };
  }

  switch (toolName) {
    case "peer_list": {
      const summary = toPeerRoomSummary(room);
      return {
        ok: true,
        roomId: room.roomId,
        title: room.title,
        status: room.status,
        mode: room.mode,
        you: self.alias,
        hops: room.hops,
        maxHops: room.guards.maxHops,
        members: summary.members
      };
    }

    case "peer_inbox": {
      const limit = asBoundedInt(args.limit, 20, 1, 100);
      const onlyForMe = args.onlyForMe === true;
      const filtered = onlyForMe
        ? room.ledger.filter(
            (m) =>
              m.toAlias === "*" ||
              m.toAlias.toLowerCase() === self.alias.toLowerCase() ||
              m.toSessionIds.includes(callerSessionId)
          )
        : room.ledger;
      return {
        ok: true,
        roomId: room.roomId,
        status: room.status,
        hops: room.hops,
        maxHops: room.guards.maxHops,
        messages: filtered.slice(-limit)
      };
    }

    case "peer_send": {
      const to = asNonEmptyString(args.to);
      const message = asNonEmptyString(args.message);
      if (!to || !message) return { ok: false, error: "peer_send requires non-empty 'to' and 'message'." };
      const kind: PeerMessageKind = isPeerMessageKind(args.kind) ? args.kind : "request";
      const verdict = isPeerReviewVerdict(args.verdict) ? args.verdict : undefined;
      const replyToMsgId = asNonEmptyString(args.replyTo);
      const delivered = await deliverPeerMessage(
        room,
        {
          fromAlias: self.alias,
          fromSessionId: callerSessionId,
          toAlias: to,
          kind,
          ...(verdict ? { verdict } : {}),
          transport: "mcp",
          body: message,
          ...(replyToMsgId ? { replyToMsgId } : {})
        },
        callContext
      );
      return {
        ok: delivered.ok,
        ...(delivered.deduped ? { deduped: true } : {}),
        ...(delivered.converged ? { converged: true } : {}),
        ...(delivered.tripped ? { tripped: true } : {}),
        ...(delivered.error ? { error: delivered.error } : {}),
        ...(delivered.message ? { msgId: delivered.message.msgId, hop: delivered.message.hop } : {}),
        maxHops: room.guards.maxHops,
        roomStatus: room.status,
        ...(delivered.deliveries ? { deliveries: delivered.deliveries } : {})
      };
    }

    case "peer_ask": {
      const to = asNonEmptyString(args.to);
      const message = asNonEmptyString(args.message);
      if (!to || !message) return { ok: false, error: "peer_ask requires non-empty 'to' and 'message'." };
      if (to === "*") {
        return { ok: false, error: "peer_ask requires a single target alias (use peer_send for broadcast '*')." };
      }
      const target = findRoomMemberByAlias(room, to);
      if (!target) {
        const known = [...room.members.values()].map((m) => m.alias).join(", ");
        return { ok: false, error: `Unknown peer alias '${to}'. Active aliases: ${known}` };
      }
      const cycleCheck = detectAskDeadlock(peerAskWaitFor, callerSessionId, target.cliSessionId);
      if (cycleCheck.deadlock) {
        const cycleAliases = (cycleCheck.cycle ?? []).map((id) => room.members.get(id)?.alias ?? id);
        return {
          ok: false,
          deadlock: true,
          cycle: cycleAliases,
          error: `Deadlock avoided: blocking peer_ask (${cycleAliases.join(" -> ")}) would form a wait cycle. Reply to the caller first or use asynchronous peer_send instead.`
        };
      }
      const targetSession = sessions.get(target.cliSessionId);
      const baselineCompleted = targetSession?.completedTurns ?? 0;
      const kind: PeerMessageKind =
        args.kind === "review" || args.kind === "handoff" ? args.kind : "request";
      const timeoutSec = asBoundedInt(args.timeoutSec, 180, 5, 540);
      const delivered = await deliverPeerMessage(
        room,
        {
          fromAlias: self.alias,
          fromSessionId: callerSessionId,
          toAlias: target.alias,
          kind,
          transport: "mcp",
          body: message,
          askMode: true
        },
        callContext
      );
      if (!delivered.ok || !delivered.message) {
        return {
          ok: false,
          ...(delivered.tripped ? { tripped: true } : {}),
          error: delivered.error ?? "Failed to deliver peer_ask message."
        };
      }
      const deliveryErr = delivered.deliveries?.[0]?.error;
      if (deliveryErr) {
        return { ok: false, error: `Failed to steer peer '${target.alias}': ${deliveryErr}` };
      }

      const askId = `ask_${randomUUID().slice(0, 10)}`;
      const sentMsg = delivered.message;
      addWaitForEdge(callerSessionId, target.cliSessionId);

      return await new Promise<Record<string, unknown>>((resolve) => {
        let settled = false;
        const finish = (res: Record<string, unknown>) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          pendingPeerAsks.delete(askId);
          removeWaitForEdge(callerSessionId, target.cliSessionId);
          resolve(res);
        };
        const onAbort = () =>
          finish({ ok: false, error: "peer_ask aborted because caller disconnected or cancelled.", askId, msgId: sentMsg.msgId });
        const timer = setTimeout(() => {
          finish({
            ok: false,
            timedOut: true,
            error: `peer_ask to '${target.alias}' timed out after ${timeoutSec}s. Use peer_inbox later to check for a late reply.`,
            askId,
            msgId: sentMsg.msgId
          });
        }, timeoutSec * 1_000);
        timer.unref?.();
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        pendingPeerAsks.set(askId, {
          askId,
          roomId: room.roomId,
          msgId: sentMsg.msgId,
          fromSessionId: callerSessionId,
          fromAlias: self.alias,
          targetSessionId: target.cliSessionId,
          targetAlias: target.alias,
          minCompletedTurns: baselineCompleted + 1,
          resolve: finish,
          clear: () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
          }
        });
      });
    }

    case "peer_done": {
      const summary = asNonEmptyString(args.summary) ?? "Marked complete.";
      const verdict = isPeerReviewVerdict(args.verdict) ? args.verdict : "approved";
      const delivered = await deliverPeerMessage(
        room,
        {
          fromAlias: self.alias,
          fromSessionId: callerSessionId,
          toAlias: "*",
          kind: "done",
          verdict,
          transport: "mcp",
          body: summary
        },
        callContext
      );
      return {
        ok: delivered.ok,
        converged: delivered.converged === true,
        roomStatus: room.status,
        hops: room.hops,
        maxHops: room.guards.maxHops,
        ...(delivered.message ? { msgId: delivered.message.msgId } : {})
      };
    }

    default:
      return { ok: false, error: `Unsupported peer MCP tool: ${toolName}` };
  }
}

async function onSessionTurnCompletedForPeerRoom(
  session: SessionRecord,
  turn: CliTranscriptTurn,
  finalText: string,
  status: "completed" | "failed" | "interrupted"
): Promise<void> {
  const roomId = sessionToRoomId.get(session.cliSessionId);
  if (!roomId) return;
  const room = peerRooms.get(roomId);
  const member = room?.members.get(session.cliSessionId);
  const ctx = lifecycleContext;
  if (!room || !member || !ctx) return;

  // 1. Resolve any pending blocking `peer_ask` targeting this session's turn.
  const matchingAsk = [...pendingPeerAsks.values()].find(
    (ask) =>
      ask.roomId === room.roomId &&
      ask.targetSessionId === session.cliSessionId &&
      (turn.prompt.includes(ask.msgId) || session.completedTurns >= ask.minCompletedTurns)
  );
  if (matchingAsk) {
    matchingAsk.clear();
    pendingPeerAsks.delete(matchingAsk.askId);
    removeWaitForEdge(matchingAsk.fromSessionId, matchingAsk.targetSessionId);
    if (status === "completed") {
      const parsed = parsePeerEnvelopes(finalText);
      const replyBody = parsed.envelopes[0]?.body ?? (parsed.strippedText || finalText || "(empty reply)");
      await deliverPeerMessage(
        room,
        {
          fromAlias: member.alias,
          fromSessionId: session.cliSessionId,
          toAlias: matchingAsk.fromAlias,
          kind: "reply",
          ...(parsed.envelopes[0]?.verdict ? { verdict: parsed.envelopes[0].verdict } : {}),
          transport: "mcp",
          body: replyBody,
          replyToMsgId: matchingAsk.msgId,
          countHop: false,
          skipTargetDispatch: true
        },
        ctx
      );
      matchingAsk.resolve({
        ok: true,
        askId: matchingAsk.askId,
        replyToMsgId: matchingAsk.msgId,
        from: member.alias,
        reply: truncateText(replyBody, 12_000),
        hops: room.hops,
        maxHops: room.guards.maxHops,
        roomStatus: room.status
      });
    } else {
      matchingAsk.resolve({
        ok: false,
        askId: matchingAsk.askId,
        replyToMsgId: matchingAsk.msgId,
        from: member.alias,
        error: `Peer '${member.alias}' turn ended with status '${status}'${session.lastError ? `: ${session.lastError}` : "."}`
      });
    }
    return;
  }

  if (status === "failed") {
    if (room.status === "active") {
      pausePeerRoom(room, `Paused because member '${member.alias}' failed a turn: ${session.lastError ?? "turn failed"}.`);
      wakePeerRoomSubscriber(room, "member_failed", {
        memberAlias: member.alias,
        cliSessionId: session.cliSessionId,
        error: session.lastError ?? "turn failed"
      });
    }
    return;
  }
  if (status !== "completed" || room.status !== "active") return;

  // 2. Optional no-diff loop guardrail for writable members in Git repositories.
  if (room.guards.maxNoDiffRounds > 0 && member.canWrite) {
    const resolvedCwd = path.resolve(session.executionWorkspace, session.cwdRelative);
    const fp = await computeGitWorkingTreeFingerprint(ctx.process, resolvedCwd);
    if (fp) {
      if (room.lastGitFingerprint && room.lastGitFingerprint === fp) {
        room.noDiffRounds += 1;
        if (room.noDiffRounds >= room.guards.maxNoDiffRounds) {
          tripPeerRoom(
            room,
            `No-diff guardrail tripped after ${room.noDiffRounds} consecutive unchanged turns by writable member '${member.alias}'.`
          );
          return;
        }
      } else {
        room.lastGitFingerprint = fp;
        room.noDiffRounds = 0;
      }
    }
  }

  // 3. Universal Envelope routing (Scheme 1): explicit structured `<<<PEER_SEND ...>>>` blocks.
  const { envelopes, strippedText } = parsePeerEnvelopes(finalText);
  let routedExplicitly = false;
  let lastReviewVerdict: PeerReviewVerdict | undefined;

  for (const env of envelopes) {
    if (room.status !== "active") return;
    if (env.kind === "review" && env.verdict) {
      lastReviewVerdict = env.verdict;
    }
    if (env.kind === "done") {
      await deliverPeerMessage(
        room,
        {
          fromAlias: member.alias,
          fromSessionId: session.cliSessionId,
          toAlias: env.to,
          kind: "done",
          ...(env.verdict ? { verdict: env.verdict } : {}),
          transport: "envelope",
          body: env.body,
          ...(env.replyTo ? { replyToMsgId: env.replyTo } : {})
        },
        ctx
      );
      return;
    }
    if (room.mode === "workflow" && env.kind === "review" && env.verdict) {
      // Let declarative workflow rules decide where structured review verdicts go.
      continue;
    }
    const res = await deliverPeerMessage(
      room,
      {
        fromAlias: member.alias,
        fromSessionId: session.cliSessionId,
        toAlias: env.to,
        kind: env.kind,
        ...(env.verdict ? { verdict: env.verdict } : {}),
        transport: "envelope",
        body: env.body,
        ...(env.replyTo ? { replyToMsgId: env.replyTo } : {})
      },
      ctx
    );
    if (res.ok && !res.deduped) routedExplicitly = true;
    if (res.tripped || res.converged) return;
  }

  // 4. Deterministic structured Workflow rules (Scheme 3).
  if (room.mode === "mesh" || room.status !== "active") return;

  if (lastReviewVerdict === "changes_requested") {
    const matched = room.rules.filter(
      (r) => r.from.toLowerCase() === member.alias.toLowerCase() && r.on === "review_changes_requested"
    );
    if (matched.length > 0 && !routedExplicitly) {
      const reviewBody = envelopes.find((e) => e.verdict === "changes_requested")?.body ?? strippedText ?? finalText;
      for (const rule of matched) {
        const res = await deliverPeerMessage(
          room,
          {
            fromAlias: member.alias,
            fromSessionId: session.cliSessionId,
            toAlias: rule.to,
            kind: "review",
            verdict: "changes_requested",
            transport: "workflow",
            body: reviewBody,
            ...(rule.template ? { ruleTemplate: rule.template } : {})
          },
          ctx
        );
        if (res.tripped || res.converged) return;
      }
    }
    return;
  }

  if (lastReviewVerdict === "approved") {
    const matched = room.rules.filter(
      (r) => r.from.toLowerCase() === member.alias.toLowerCase() && r.on === "review_approved"
    );
    const approveBody = envelopes.find((e) => e.verdict === "approved")?.body ?? strippedText ?? finalText;
    if (matched.length > 0) {
      for (const rule of matched) {
        const res = await deliverPeerMessage(
          room,
          {
            fromAlias: member.alias,
            fromSessionId: session.cliSessionId,
            toAlias: rule.to,
            kind: "review",
            verdict: "approved",
            transport: "workflow",
            body: approveBody,
            ...(rule.template ? { ruleTemplate: rule.template } : {})
          },
          ctx
        );
        if (res.tripped || res.converged) return;
      }
    } else if (!routedExplicitly) {
      convergePeerRoom(
        room,
        `Reviewer '${member.alias}' approved with no downstream workflow stage.`,
        approveBody,
        "approved"
      );
    }
    return;
  }

  if (!routedExplicitly) {
    const onCompleteRules = room.rules.filter(
      (r) => r.from.toLowerCase() === member.alias.toLowerCase() && r.on === "turn_completed"
    );
    const forwardBody = (strippedText || finalText).trim();
    if (onCompleteRules.length > 0 && forwardBody) {
      for (const rule of onCompleteRules) {
        const res = await deliverPeerMessage(
          room,
          {
            fromAlias: member.alias,
            fromSessionId: session.cliSessionId,
            toAlias: rule.to,
            kind: "handoff",
            transport: "workflow",
            body: forwardBody,
            ...(rule.template ? { ruleTemplate: rule.template } : {})
          },
          ctx
        );
        if (res.tripped || res.converged) return;
      }
    }
  }
}

function onSessionInterventionForPeerRoom(session: SessionRecord, intervention: CliPendingIntervention): void {
  const roomId = sessionToRoomId.get(session.cliSessionId);
  if (!roomId) return;
  const room = peerRooms.get(roomId);
  const member = room?.members.get(session.cliSessionId);
  if (!room || !member || room.status !== "active") return;
  emitPeerRoomUpdated(room);
  wakePeerRoomSubscriber(room, "needs_intervention", {
    memberAlias: member.alias,
    cliSessionId: session.cliSessionId,
    intervention: {
      id: intervention.id,
      kind: intervention.kind,
      title: intervention.title,
      method: intervention.method
    }
  });
}

function onSessionSettledForPeerRoom(
  session: SessionRecord,
  reason: string,
  exitCode?: number,
  signal?: string
): void {
  cancelPendingAsksForSession(
    session.cliSessionId,
    `Peer session '${session.roomAlias ?? session.cliSessionId}' exited (${reason}).`
  );
  const roomId = sessionToRoomId.get(session.cliSessionId);
  if (!roomId) return;
  const room = peerRooms.get(roomId);
  const member = room?.members.get(session.cliSessionId);
  if (!room || !member) return;
  emitPeerRoomUpdated(room);
  if (room.status === "active" && session.status === "failed") {
    pausePeerRoom(room, `Paused because member '${member.alias}' crashed/exited (${reason}).`);
    wakePeerRoomSubscriber(room, "member_exited", {
      memberAlias: member.alias,
      cliSessionId: session.cliSessionId,
      reason,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(signal ? { signal } : {})
    });
  }
}

async function finalizeSessionKillSideEffects(
  session: SessionRecord,
  callContext: PluginServiceContext
): Promise<void> {
  cancelPendingAsksForSession(session.cliSessionId, `Peer '${session.roomAlias ?? session.cliSessionId}' was stopped.`);
  if (session.peerMcpRuntime?.tokenId) {
    await (callContext.peerBridge ?? lifecycleContext?.peerBridge)
      ?.revokeToken(session.peerMcpRuntime.tokenId)
      .catch(() => undefined);
    session.peerMcpRuntime = undefined;
  }
  if (session.managedWorktreePath && session.keepWorktreeOnStop === false) {
    const wtPath = session.managedWorktreePath;
    const removed = await removeManagedGitWorktree(callContext.process, session.executionWorkspace, wtPath).catch(
      () => ({ ok: false })
    );
    if (removed.ok) {
      session.managedWorktreePath = undefined;
    }
  }
}

async function detachSessionFromPeerRooms(
  cliSessionId: string,
  callContext: PluginServiceContext,
  reason: string
): Promise<void> {
  cancelPendingAsksForSession(cliSessionId, reason);
  const roomId = sessionToRoomId.get(cliSessionId);
  if (!roomId) return;
  sessionToRoomId.delete(cliSessionId);
  const room = peerRooms.get(roomId);
  if (!room) return;
  const member = room.members.get(cliSessionId);
  if (member) {
    room.members.delete(cliSessionId);
    peerBridgeSubjects.delete(`${roomId}:${member.alias}`);
    if (member.tokenId) {
      await (callContext.peerBridge ?? lifecycleContext?.peerBridge)
        ?.revokeToken(member.tokenId)
        .catch(() => undefined);
    }
    room.updatedAt = new Date().toISOString();
    schedulePersist({ rooms: true });
    emitPeerRoomUpdated(room);
  }
}

function maybeAutoPauseRoomOnHumanSteer(cliSessionId: string): void {
  const roomId = sessionToRoomId.get(cliSessionId);
  if (!roomId) return;
  const room = peerRooms.get(roomId);
  if (!room || room.status !== "active" || !room.guards.autoPauseOnHumanSteer) return;
  const alias = room.members.get(cliSessionId)?.alias ?? cliSessionId;
  pausePeerRoom(room, `因人工向 ${alias} 发送指令，已自动暂停房间转发（可随时点击恢复）。`);
}

async function provisionMemberPeerTransport(
  roomId: string,
  alias: string,
  engine: CliEngine,
  preferred: "auto" | "mcp" | "envelope",
  callContext: PluginServiceContext
): Promise<{
  transport: PeerMemberTransportMode;
  transportReason: string;
  mcpRuntime?: SessionRecord["peerMcpRuntime"];
  tokenId?: string;
}> {
  if (preferred === "envelope") {
    return { transport: "envelope", transportReason: "Explicitly configured to use universal envelope transport." };
  }
  const support = describeNativePeerMcpSupport(engine, "interactive");
  if (!support.supported) {
    return { transport: "envelope", transportReason: support.reason };
  }
  if (support.mechanism === "claude_sdk_in_process") {
    return {
      transport: "mcp",
      transportReason: support.reason,
      mcpRuntime: { inProcessClaude: true }
    };
  }
  const bridge = callContext.peerBridge ?? lifecycleContext?.peerBridge;
  if (!bridge) {
    return {
      transport: "envelope",
      transportReason: "Host peer.bridge capability is unavailable; honestly degraded to universal envelope transport."
    };
  }
  try {
    const info = await bridge.open();
    const subject = `${roomId}:${alias}`;
    const issued = await bridge.issueToken(subject);
    const shimPath = path.join(info.packageRoot, "dist", "peer-mcp-shim.mjs");
    return {
      transport: "mcp",
      transportReason: support.reason,
      tokenId: issued.tokenId,
      mcpRuntime: {
        tokenId: issued.tokenId,
        token: issued.token,
        bridgeUrl: info.url,
        shimPath,
        nodeExecPath: info.nodeExecPath
      }
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      transport: "envelope",
      transportReason: `Loopback peer.bridge unavailable (${msg}); honestly degraded to universal envelope transport.`
    };
  }
}

async function handlePeerRoomTool(
  input: Record<string, unknown>,
  caller: CallerMetadata,
  callContext: PluginServiceContext
): Promise<Record<string, unknown>> {
  const action = asNonEmptyString(input.action);
  if (!action) {
    throw new ExternalCliPreDispatchError(
      `room action is required (one of: create, status, send, join, leave, pause, resume, close). Example: ${ROOM_CREATE_EXAMPLE}`
    );
  }

  if (action === "status") {
    const roomId = asNonEmptyString(input.roomId);
    const limit = asBoundedInt(input.limit, 50, 1, 200);
    if (!roomId) {
      return { rooms: listPeerRoomSummaries() };
    }
    const room = peerRooms.get(roomId);
    if (!room) throw new ExternalCliPreDispatchError(`Peer Room not found: ${roomId}`);
    return {
      room: toPeerRoomSummary(room),
      ledger: room.ledger.slice(-limit)
    };
  }

  if (action === "create") {
    const rawMembers = Array.isArray(input.members) ? input.members : [];
    if (rawMembers.length === 0) {
      throw new ExternalCliPreDispatchError(
        `room(action='create') requires at least 1 member in 'members'. Example: ${ROOM_CREATE_EXAMPLE}`
      );
    }
    if (rawMembers.length > 8) {
      throw new ExternalCliPreDispatchError("A Peer Room supports at most 8 members.");
    }
    const mode: PeerRoomMode = isPeerRoomMode(input.mode) ? input.mode : "hybrid";
    const preset = isPeerRoomPreset(input.preset) ? input.preset : undefined;
    const guards = normalizePeerRoomGuards(input.guards);
    const roomId = `room_${randomUUID().slice(0, 10)}`;
    const title = asNonEmptyString(input.title) ?? (preset ? `Peer Room · ${preset}` : `Peer Room ${roomId.slice(-6)}`);

    // Expand shorthand/object members, validate aliases & pre-check write guardrail BEFORE spawning anything!
    let expandedMembers;
    try {
      expandedMembers = expandRoomMembersInput(rawMembers, {
        ...(preset ? { preset } : {}),
        resolveSessionEngine: (sid) => sessions.get(sid)?.engine
      });
    } catch (err) {
      throw new ExternalCliPreDispatchError(err instanceof Error ? err.message : String(err));
    }
    const seenAliases = new Set<string>(expandedMembers.map((m) => m.alias.toLowerCase()));
    type NormalizedMemberSpec = {
      alias: string;
      role?: string;
      canWrite: boolean;
      preferredTransport: "auto" | "mcp" | "envelope";
      existingSessionId?: string;
      raw: Record<string, unknown>;
      plannedResolvedCwd: string;
    };
    const specs: NormalizedMemberSpec[] = [];
    for (const member of expandedMembers) {
      let plannedResolvedCwd: string;
      if (member.existingSessionId) {
        const existing = sessions.get(member.existingSessionId);
        if (!existing) {
          throw new ExternalCliPreDispatchError(`Existing live CLI session not found: ${member.existingSessionId}`);
        }
        if (sessionToRoomId.has(member.existingSessionId)) {
          throw new ExternalCliPreDispatchError(
            `Session ${member.existingSessionId} already belongs to room ${sessionToRoomId.get(member.existingSessionId)}.`
          );
        }
        plannedResolvedCwd = path.resolve(existing.executionWorkspace, existing.cwdRelative);
      } else if (member.isolation === "worktree") {
        plannedResolvedCwd = path.join(caller.workspace, `.pending-worktree-${roomId}-${member.alias}`);
      } else {
        const relCwd = normalizeRelativeCwd(member.raw.cwd, runtimeSettings.allowedWorkspaceRoots);
        plannedResolvedCwd = path.resolve(caller.workspace, relCwd);
      }
      specs.push({
        alias: member.alias,
        ...(member.role ? { role: member.role } : {}),
        canWrite: member.canWrite,
        preferredTransport: member.preferredTransport,
        ...(member.existingSessionId ? { existingSessionId: member.existingSessionId } : {}),
        raw: member.raw,
        plannedResolvedCwd
      });
    }

    validateRoomWriteGuard(
      specs.map((s) => ({ alias: s.alias, canWrite: s.canWrite, resolvedCwd: s.plannedResolvedCwd })),
      guards.allowConcurrentSharedWrites
    );

    // Resolve declarative workflow rules (explicit rules override/extend preset).
    const presetRules = preset ? buildPresetWorkflowRules(preset, specs.map((s) => ({ alias: s.alias, ...(s.role ? { role: s.role } : {}) }))) : [];
    const customRules: PeerWorkflowRule[] = Array.isArray(input.rules)
      ? input.rules.map((rr) => {
          const ro = asObject(rr);
          const from = asNonEmptyString(ro.from);
          const to = asNonEmptyString(ro.to);
          if (!from || !to) throw new ExternalCliPreDispatchError("Each workflow rule requires 'from' and 'to' aliases.");
          if (!seenAliases.has(from.toLowerCase())) {
            throw new ExternalCliPreDispatchError(`Workflow rule 'from' alias '${from}' is not a member of this room.`);
          }
          if (to !== "*" && !seenAliases.has(to.toLowerCase())) {
            throw new ExternalCliPreDispatchError(`Workflow rule 'to' alias '${to}' is not a member of this room.`);
          }
          return {
            from,
            to,
            on: isPeerWorkflowTrigger(ro.on) ? ro.on : "turn_completed",
            ...(asNonEmptyString(ro.template) ? { template: asNonEmptyString(ro.template) } : {})
          };
        })
      : [];
    const rules = customRules.length > 0 ? customRules : presetRules;

    const now = new Date().toISOString();
    const room: PeerRoomRecord = {
      roomId,
      title,
      mode,
      ...(preset ? { preset } : {}),
      status: "active",
      hops: 0,
      noDiffRounds: 0,
      createdAt: now,
      updatedAt: now,
      guards,
      rules,
      members: new Map(),
      ledger: [],
      recentDedupe: new Map()
    };

    if (input.autoSubscribe !== false && caller.runId) {
      room.subscription = {
        subscriptionId: `sub_room_${randomUUID().slice(0, 10)}`,
        runId: caller.runId,
        ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
        ...(caller.toolCallId ? { toolCallId: caller.toolCallId } : {})
      };
    }

    peerRooms.set(roomId, room);
    const provisionalRoster = specs.map((s) => ({
      alias: s.alias,
      engine: (s.existingSessionId ? sessions.get(s.existingSessionId)!.engine : (s.raw.engine as CliEngine)),
      ...(s.role ? { role: s.role } : {}),
      canWrite: s.canWrite
    }));

    const spawnedIdsForRollback: string[] = [];
    try {
      for (const spec of specs) {
        if (spec.existingSessionId) {
          const existing = sessions.get(spec.existingSessionId)!;
          const alreadyHasMcp = Boolean(existing.peerMcpRuntime);
          const transport: PeerMemberTransportMode = alreadyHasMcp ? "mcp" : "envelope";
          const transportReason = alreadyHasMcp
            ? "Reused active peer MCP transport."
            : "Joined existing live session without restarting; using universal envelope transport.";
          existing.roomId = roomId;
          existing.roomAlias = spec.alias;
          existing.roomRole = spec.role;
          existing.peerTransport = transport;
          room.members.set(existing.cliSessionId, {
            cliSessionId: existing.cliSessionId,
            alias: spec.alias,
            engine: existing.engine,
            ...(spec.role ? { role: spec.role } : {}),
            canWrite: spec.canWrite,
            transport,
            transportReason,
            isolation: existing.isolation ?? (existing.isWorktree ? "worktree" : "shared"),
            ...(existing.managedWorktreePath ? { worktreePath: existing.managedWorktreePath } : {}),
            done: false,
            briefInjected: false,
            joinedAt: now
          });
          sessionToRoomId.set(existing.cliSessionId, roomId);
          pushDelta(existing, { kind: "session.status", summary: toRailSummary(existing) }, true);
          schedulePersist({ sessionId: existing.cliSessionId });
        } else {
          const engine = spec.raw.engine as CliEngine;
          const provisioned = await provisionMemberPeerTransport(
            roomId,
            spec.alias,
            engine,
            spec.preferredTransport,
            callContext
          );
          const inlinePrompt = asNonEmptyString(spec.raw.prompt);
          const brief = inlinePrompt
            ? buildPeerMemberSystemBrief({
                roomId,
                title,
                mode,
                maxHops: guards.maxHops,
                self: {
                  alias: spec.alias,
                  ...(spec.role ? { role: spec.role } : {}),
                  canWrite: spec.canWrite,
                  transport: provisioned.transport
                },
                members: provisionalRoster,
                rules
              })
            : undefined;
          const started = await handleStart(
            {
              engine,
              ...(inlinePrompt ? { prompt: inlinePrompt } : {}),
              mode: "interactive",
              ...(spec.raw.model ? { model: spec.raw.model } : {}),
              ...(spec.raw.reasoningEffort ? { reasoningEffort: spec.raw.reasoningEffort } : {}),
              ...(spec.raw.permissionMode ? { permissionMode: spec.raw.permissionMode } : {}),
              ...(spec.raw.interactionMode ? { interactionMode: spec.raw.interactionMode } : {}),
              ...(spec.raw.serviceTier ? { serviceTier: spec.raw.serviceTier } : {}),
              ...(spec.raw.cwd ? { cwd: spec.raw.cwd } : {}),
              ...(spec.raw.isolation ? { isolation: spec.raw.isolation } : {}),
              ...(spec.raw.worktreeBaseRef ? { worktreeBaseRef: spec.raw.worktreeBaseRef } : {}),
              ...(typeof spec.raw.keepWorktreeOnStop === "boolean"
                ? { keepWorktreeOnStop: spec.raw.keepWorktreeOnStop }
                : {}),
              label: asNonEmptyString(spec.raw.label) ?? `${spec.alias}${spec.role ? ` (${spec.role})` : ""}`,
              ...(spec.raw.command ? { command: spec.raw.command } : {}),
              ...(spec.raw.args ? { args: spec.raw.args } : {}),
              ...(spec.raw.extraArgs ? { extraArgs: spec.raw.extraArgs } : {}),
              autoSubscribe: false
            },
            caller,
            callContext,
            {
              allowEmptyPrompt: true,
              autoFocus: false,
              peerAttachment: {
                roomId,
                alias: spec.alias,
                ...(spec.role ? { role: spec.role } : {}),
                transport: provisioned.transport,
                ...(provisioned.mcpRuntime ? { mcpRuntime: provisioned.mcpRuntime } : {}),
                ...(brief ? { initialBriefPrefix: brief } : {})
              }
            }
          );
          const newSessionId = String(started.cliSessionId);
          spawnedIdsForRollback.push(newSessionId);
          const liveSess = sessions.get(newSessionId)!;
          room.members.set(newSessionId, {
            cliSessionId: newSessionId,
            alias: spec.alias,
            engine,
            ...(spec.role ? { role: spec.role } : {}),
            canWrite: spec.canWrite,
            transport: provisioned.transport,
            transportReason: provisioned.transportReason,
            isolation: liveSess.isolation ?? (liveSess.isWorktree ? "worktree" : "shared"),
            ...(liveSess.managedWorktreePath ? { worktreePath: liveSess.managedWorktreePath } : {}),
            done: false,
            briefInjected: Boolean(inlinePrompt),
            joinedAt: now,
            ...(provisioned.tokenId ? { tokenId: provisioned.tokenId } : {})
          });
          sessionToRoomId.set(newSessionId, roomId);
          if (provisioned.tokenId) {
            peerBridgeSubjects.set(`${roomId}:${spec.alias}`, {
              roomId,
              cliSessionId: newSessionId,
              alias: spec.alias
            });
          }
        }
      }
    } catch (err) {
      // Roll back partially created room cleanly.
      for (const m of room.members.values()) {
        sessionToRoomId.delete(m.cliSessionId);
        peerBridgeSubjects.delete(`${roomId}:${m.alias}`);
        if (m.tokenId) {
          await (callContext.peerBridge ?? lifecycleContext?.peerBridge)
            ?.revokeToken(m.tokenId)
            .catch(() => undefined);
        }
        const s = sessions.get(m.cliSessionId);
        if (s && !spawnedIdsForRollback.includes(m.cliSessionId)) {
          s.roomId = undefined;
          s.roomAlias = undefined;
          s.roomRole = undefined;
          s.peerTransport = undefined;
        }
      }
      for (const sid of spawnedIdsForRollback) {
        await handleStop({ cliSessionId: sid, mode: "kill" }, callContext).catch(() => undefined);
      }
      peerRooms.delete(roomId);
      throw err;
    }

    armPeerRoomWallTimer(room);

    // Optional kickoff message (explicit `kickoff` takes precedence over shorthand `task`)
    const kickoffObj = asObject(input.kickoff);
    const explicitKickoffTo = asNonEmptyString(kickoffObj.toAlias);
    const explicitKickoffMsg = asNonEmptyString(kickoffObj.message);
    const shorthandTask = asNonEmptyString(input.task);
    const kickoffTo =
      explicitKickoffTo && explicitKickoffMsg
        ? explicitKickoffTo
        : shorthandTask
          ? resolveRoomTaskKickoffAlias(
              preset,
              specs.map((s) => ({ alias: s.alias, ...(s.role ? { role: s.role } : {}) }))
            )
          : undefined;
    const kickoffMsg = explicitKickoffTo && explicitKickoffMsg ? explicitKickoffMsg : shorthandTask;
    let kickoffResult: Record<string, unknown> | undefined;
    if (kickoffTo && kickoffMsg) {
      kickoffResult = await deliverPeerMessage(
        room,
        {
          fromAlias: "operator",
          toAlias: kickoffTo,
          kind: "request",
          transport: "human",
          body: kickoffMsg,
          countHop: false
        },
        callContext
      );
    }

    schedulePersist({ rooms: true });
    emitPeerRoomUpdated(room);

    const summary = toPeerRoomSummary(room);
    return {
      ok: true,
      room: summary,
      ...(summary.subscriptionId
        ? {
            subscriptionId: summary.subscriptionId,
            waitRef: summary.waitRef,
            taskRef: summary.waitRef,
            wakeMode: "event_push",
            wakeNote:
              "Room auto-subscribed (event_push): intermediate CLI-to-CLI hops execute inside cli-runner with zero CoTree model turns. Park with Task({ action: 'wait', targets: [waitRef] }); CoTree wakes only on convergence, guardrail trip, pending intervention, or member failure."
          }
        : {}),
      ...(kickoffResult ? { kickoff: kickoffResult } : {})
    };
  }

  const roomId = asNonEmptyString(input.roomId);
  if (!roomId) {
    const knownRoomIds = [...peerRooms.keys()].slice(0, 6);
    const hint = knownRoomIds.length > 0 ? ` Existing rooms: ${knownRoomIds.join(", ")}.` : " Call {\"action\":\"status\"} to list rooms.";
    throw new ExternalCliPreDispatchError(`roomId is required for action='${action}'.${hint}`);
  }
  const room = peerRooms.get(roomId);
  if (!room) {
    const knownRoomIds = [...peerRooms.keys()].slice(0, 6);
    const hint = knownRoomIds.length > 0 ? ` Existing rooms: ${knownRoomIds.join(", ")}.` : "";
    throw new ExternalCliPreDispatchError(`Peer Room not found: ${roomId}.${hint}`);
  }

  if (action === "send") {
    const toAlias = asNonEmptyString(input.toAlias);
    const message = asNonEmptyString(input.message);
    if (!toAlias || !message) {
      const aliases = [...room.members.values()].map((m) => m.alias).join(", ");
      throw new ExternalCliPreDispatchError(
        `room(action='send') requires 'toAlias' and 'message'.${aliases ? ` Active aliases: ${aliases}.` : ""} Example: ${ROOM_SEND_EXAMPLE.replace("room_xxx", roomId)}`
      );
    }
    const fromAlias = asNonEmptyString(input.fromAlias) ?? "operator";
    const fromMember = findRoomMemberByAlias(room, fromAlias);
    const kind: PeerMessageKind = isPeerMessageKind(input.kind) ? input.kind : "request";
    const verdict = isPeerReviewVerdict(input.verdict) ? input.verdict : undefined;
    const delivered = await deliverPeerMessage(
      room,
      {
        fromAlias,
        ...(fromMember ? { fromSessionId: fromMember.cliSessionId } : {}),
        toAlias,
        kind,
        ...(verdict ? { verdict } : {}),
        transport: fromMember ? "envelope" : "human",
        body: message
      },
      callContext
    );
    return { ...delivered, room: toPeerRoomSummary(room) };
  }

  if (action === "join") {
    const rawMembers = Array.isArray(input.members) ? input.members : [];
    if (rawMembers.length === 0) {
      throw new ExternalCliPreDispatchError(
        `room(action='join') requires 'members'. Example: {"action":"join","roomId":"${roomId}","members":["claude"]}`
      );
    }
    if (room.members.size + rawMembers.length > 8) {
      throw new ExternalCliPreDispatchError("A Peer Room supports at most 8 members.");
    }
    let expandedJoin;
    try {
      expandedJoin = expandRoomMembersInput(rawMembers, {
        forJoin: true,
        existingAliases: [...room.members.values()].map((m) => m.alias),
        resolveSessionEngine: (sid) => sessions.get(sid)?.engine
      });
    } catch (err) {
      throw new ExternalCliPreDispatchError(err instanceof Error ? err.message : String(err));
    }
    const now = new Date().toISOString();
    for (const memberSpec of expandedJoin) {
      const mr = memberSpec.raw;
      const alias = memberSpec.alias;
      const existingId = memberSpec.existingSessionId;
      const role = memberSpec.role;
      const isolation = memberSpec.isolation;
      const canWrite = memberSpec.canWrite;
      const currentWriters = [...room.members.values()].map((m) => {
        const s = sessions.get(m.cliSessionId);
        return {
          alias: m.alias,
          canWrite: m.canWrite,
          resolvedCwd: s ? path.resolve(s.executionWorkspace, s.cwdRelative) : m.worktreePath ?? caller.workspace
        };
      });
      if (existingId) {
        const existing = sessions.get(existingId);
        if (!existing) throw new ExternalCliPreDispatchError(`Live CLI session not found: ${existingId}`);
        if (sessionToRoomId.has(existingId)) {
          throw new ExternalCliPreDispatchError(`Session ${existingId} already belongs to another room.`);
        }
        validateRoomWriteGuard(
          [...currentWriters, { alias, canWrite, resolvedCwd: path.resolve(existing.executionWorkspace, existing.cwdRelative) }],
          room.guards.allowConcurrentSharedWrites
        );
        existing.roomId = roomId;
        existing.roomAlias = alias;
        existing.roomRole = role;
        existing.peerTransport = "envelope";
        room.members.set(existingId, {
          cliSessionId: existingId,
          alias,
          engine: existing.engine,
          ...(role ? { role } : {}),
          canWrite,
          transport: "envelope",
          transportReason: "Joined existing live session without restarting; using universal envelope transport.",
          isolation: existing.isolation ?? (existing.isWorktree ? "worktree" : "shared"),
          ...(existing.managedWorktreePath ? { worktreePath: existing.managedWorktreePath } : {}),
          done: false,
          briefInjected: false,
          joinedAt: now
        });
        sessionToRoomId.set(existingId, roomId);
        pushDelta(existing, { kind: "session.status", summary: toRailSummary(existing) }, true);
        schedulePersist({ sessionId: existingId });
      } else {
        const joinEngine = memberSpec.engine!;
        const plannedCwd =
          isolation === "worktree"
            ? path.join(caller.workspace, `.pending-worktree-${roomId}-${alias}`)
            : path.resolve(caller.workspace, normalizeRelativeCwd(mr.cwd, runtimeSettings.allowedWorkspaceRoots));
        validateRoomWriteGuard(
          [...currentWriters, { alias, canWrite, resolvedCwd: plannedCwd }],
          room.guards.allowConcurrentSharedWrites
        );
        const provisioned = await provisionMemberPeerTransport(
          roomId,
          alias,
          joinEngine,
          memberSpec.preferredTransport,
          callContext
        );
        const started = await handleStart(
          {
            engine: joinEngine,
            ...(asNonEmptyString(mr.prompt) ? { prompt: asNonEmptyString(mr.prompt) } : {}),
            mode: "interactive",
            ...(mr.model ? { model: mr.model } : {}),
            ...(mr.reasoningEffort ? { reasoningEffort: mr.reasoningEffort } : {}),
            ...(mr.permissionMode ? { permissionMode: mr.permissionMode } : {}),
            ...(mr.interactionMode ? { interactionMode: mr.interactionMode } : {}),
            ...(mr.serviceTier ? { serviceTier: mr.serviceTier } : {}),
            ...(mr.cwd ? { cwd: mr.cwd } : {}),
            ...(mr.isolation ? { isolation: mr.isolation } : {}),
            ...(mr.worktreeBaseRef ? { worktreeBaseRef: mr.worktreeBaseRef } : {}),
            ...(typeof mr.keepWorktreeOnStop === "boolean" ? { keepWorktreeOnStop: mr.keepWorktreeOnStop } : {}),
            ...(mr.command ? { command: mr.command } : {}),
            ...(mr.args ? { args: mr.args } : {}),
            ...(mr.extraArgs ? { extraArgs: mr.extraArgs } : {}),
            label: asNonEmptyString(mr.label) ?? `${alias}${role ? ` (${role})` : ""}`,
            autoSubscribe: false
          },
          caller,
          callContext,
          {
            allowEmptyPrompt: true,
            autoFocus: false,
            peerAttachment: {
              roomId,
              alias,
              ...(role ? { role } : {}),
              transport: provisioned.transport,
              ...(provisioned.mcpRuntime ? { mcpRuntime: provisioned.mcpRuntime } : {})
            }
          }
        );
        const newId = String(started.cliSessionId);
        const liveSess = sessions.get(newId)!;
        room.members.set(newId, {
          cliSessionId: newId,
          alias,
          engine: joinEngine,
          ...(role ? { role } : {}),
          canWrite,
          transport: provisioned.transport,
          transportReason: provisioned.transportReason,
          isolation: liveSess.isolation ?? (liveSess.isWorktree ? "worktree" : "shared"),
          ...(liveSess.managedWorktreePath ? { worktreePath: liveSess.managedWorktreePath } : {}),
          done: false,
          briefInjected: false,
          joinedAt: now,
          ...(provisioned.tokenId ? { tokenId: provisioned.tokenId } : {})
        });
        sessionToRoomId.set(newId, roomId);
        if (provisioned.tokenId) {
          peerBridgeSubjects.set(`${roomId}:${alias}`, { roomId, cliSessionId: newId, alias });
        }
      }
    }
    room.updatedAt = now;
    schedulePersist({ rooms: true });
    emitPeerRoomUpdated(room);
    return { ok: true, room: toPeerRoomSummary(room) };
  }

  if (action === "leave") {
    const alias = asNonEmptyString(input.alias);
    if (!alias) {
      const aliases = [...room.members.values()].map((m) => m.alias).join(", ");
      throw new ExternalCliPreDispatchError(
        `room(action='leave') requires 'alias'.${aliases ? ` Active aliases: ${aliases}.` : ""} Example: ${ROOM_LEAVE_EXAMPLE.replace("room_xxx", roomId)}`
      );
    }
    const member = findRoomMemberByAlias(room, alias);
    if (!member) {
      const aliases = [...room.members.values()].map((m) => m.alias).join(", ");
      throw new ExternalCliPreDispatchError(
        `Member alias '${alias}' not found in room ${roomId}.${aliases ? ` Active aliases: ${aliases}.` : ""}`
      );
    }
    const sess = sessions.get(member.cliSessionId);
    if (sess) {
      sess.roomId = undefined;
      sess.roomAlias = undefined;
      sess.roomRole = undefined;
      sess.peerTransport = undefined;
      pushDelta(sess, { kind: "session.status", summary: toRailSummary(sess) }, true);
      schedulePersist({ sessionId: sess.cliSessionId });
    }
    await detachSessionFromPeerRooms(member.cliSessionId, callContext, `Member '${alias}' left room ${roomId}.`);
    return { ok: true, removedAlias: alias, room: toPeerRoomSummary(room) };
  }

  if (action === "pause") {
    pausePeerRoom(room, asNonEmptyString(input.message) ?? "Paused by operator.");
    return { ok: true, room: toPeerRoomSummary(room) };
  }

  if (action === "resume") {
    if (room.status === "closed") {
      throw new ExternalCliPreDispatchError(`Room ${roomId} is already closed.`);
    }
    if (room.status === "tripped" && room.hops >= room.guards.maxHops) {
      const bonus = asObject(input.guards).maxHops;
      if (typeof bonus === "number" && Number.isFinite(bonus) && bonus > room.hops) {
        room.guards.maxHops = Math.min(32, Math.floor(bonus));
      } else {
        throw new ExternalCliPreDispatchError(
          `Room ${roomId} tripped maxHops (${room.hops}/${room.guards.maxHops}). Pass guards.maxHops > ${room.hops} (up to 32) to resume.`
        );
      }
    }
    room.status = "active";
    room.statusReason = undefined;
    room.noDiffRounds = 0;
    room.updatedAt = new Date().toISOString();
    if (input.autoSubscribe !== false && caller.runId && !room.subscription) {
      room.subscription = {
        subscriptionId: `sub_room_${randomUUID().slice(0, 10)}`,
        runId: caller.runId,
        ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
        ...(caller.toolCallId ? { toolCallId: caller.toolCallId } : {})
      };
    }
    armPeerRoomWallTimer(room);
    schedulePersist({ rooms: true });
    emitPeerRoomUpdated(room);
    const summary = toPeerRoomSummary(room);
    return {
      ok: true,
      room: summary,
      ...(summary.subscriptionId ? { subscriptionId: summary.subscriptionId, waitRef: summary.waitRef, taskRef: summary.waitRef } : {})
    };
  }

  if (action === "close") {
    const stopMembers = input.stopMembers === true;
    const removeWorktrees = input.removeWorktrees === true;
    const purgedSubscriptionIds = room.subscription ? [room.subscription.subscriptionId] : [];
    room.status = "closed";
    room.statusReason = "Closed by operator.";
    room.updatedAt = new Date().toISOString();
    clearPeerRoomTimer(room);
    cancelPendingAsksForRoom(roomId, "Room closed.");
    room.subscription = undefined;

    for (const member of [...room.members.values()]) {
      sessionToRoomId.delete(member.cliSessionId);
      peerBridgeSubjects.delete(`${roomId}:${member.alias}`);
      if (member.tokenId) {
        await (callContext.peerBridge ?? lifecycleContext?.peerBridge)
          ?.revokeToken(member.tokenId)
          .catch(() => undefined);
      }
      const sess = sessions.get(member.cliSessionId);
      if (sess) {
        if (stopMembers && !sess.executionSettled && !isTerminalCliStatus(sess.status)) {
          if (removeWorktrees) sess.keepWorktreeOnStop = false;
          await handleStop({ cliSessionId: sess.cliSessionId, mode: "kill" }, callContext).catch(() => undefined);
        } else if (removeWorktrees && sess.managedWorktreePath && sess.executionSettled) {
          await removeManagedGitWorktree(callContext.process, sess.executionWorkspace, sess.managedWorktreePath).catch(
            () => undefined
          );
          sess.managedWorktreePath = undefined;
        }
        sess.roomId = undefined;
        sess.roomAlias = undefined;
        sess.roomRole = undefined;
        sess.peerTransport = undefined;
        pushDelta(sess, { kind: "session.status", summary: toRailSummary(sess) }, true);
        schedulePersist({ sessionId: sess.cliSessionId });
      }
    }
    schedulePersist({ rooms: true });
    emitPeerRoomUpdated(room);
    return {
      ok: true,
      closed: true,
      ...(purgedSubscriptionIds.length > 0 ? { purgedSubscriptionIds } : {}),
      room: toPeerRoomSummary(room)
    };
  }

  throw new ExternalCliPreDispatchError(`Unsupported room action: ${action}`);
}

// ============================================================================
// Service Definition
// ============================================================================

export default defineService({
  async start(context) {
    lifecycleContext = context;
    quarantinedCorruptSessions.clear();
    deletedSessionIds.clear();
    await refreshRuntimeSettings(context);
    try {
      const cp = context.checkpoints;
      if (cp) {
        const preloadedSessions = new Map<string, { value: unknown; revision: number } | null>();
        const indexCp = await cp.get(CHECKPOINT_INDEX_KEY);
        if (indexCp) {
          checkpointRevisions.set(CHECKPOINT_INDEX_KEY, indexCp.revision);
          const idxObj = asObject(indexCp.value);
          const activeIds = Array.isArray(idxObj.activeSessionIds)
            ? idxObj.activeSessionIds.filter((s): s is string => typeof s === "string" && s.length > 0)
            : [];
          const regularIds = Array.isArray(idxObj.sessionIds)
            ? idxObj.sessionIds.filter((s): s is string => typeof s === "string" && s.length > 0)
            : [];
          // F29: Always preserve ALL active/unsettled session IDs regardless of maxSessions cap.
          const loadIds: string[] = [];
          const seenLoad = new Set<string>();
          for (const id of activeIds) {
            if (!seenLoad.has(id)) {
              seenLoad.add(id);
              loadIds.push(id);
            }
          }
          let nonActiveLoaded = 0;
          for (const id of regularIds) {
            if (seenLoad.has(id)) continue;
            if (nonActiveLoaded >= runtimeSettings.historyLimits.maxSessions) break;
            seenLoad.add(id);
            loadIds.push(id);
            nonActiveLoaded += 1;
          }

          const loaded = await Promise.all(loadIds.map((id) => cp.get(`${CHECKPOINT_SESSION_PREFIX}${id}`)));
          loaded.forEach((item, i) => {
            const id = loadIds[i]!;
            const sessionKey = `${CHECKPOINT_SESSION_PREFIX}${id}`;
            preloadedSessions.set(sessionKey, item ?? null);
            if (!item) return;
            checkpointRevisions.set(sessionKey, item.revision);
            const strict = extractStrictColdPageRefsFromRawManifest(item.value, sessionKey);
            if (!strict.ok) {
              quarantinedCorruptSessions.add(id);
              return;
            }
            const normalized = normalizeLoadedSessionRecord(asObject(item.value), context.workspace);
            if (normalized) {
              historyRecords.set(normalized.cliSessionId, normalized);
              if (isUnsettledRecoverablePersistedRecord(normalized)) {
                promoteHistorySession(normalized);
              }
            }
          });
        } else {
          // Transparent one-time migration from legacy v0.3 single-key checkpoint.
          const legacy = await cp.get();
          if (legacy) {
            const record = asObject(legacy.value);
            if (Array.isArray(record.sessions)) {
              for (const item of record.sessions) {
                const normalized = normalizeLoadedSessionRecord(asObject(item), context.workspace);
                if (normalized) {
                  historyRecords.set(normalized.cliSessionId, normalized);
                  dirtySessionIds.add(normalized.cliSessionId);
                }
              }
              dirtyIndex = true;
            }
            if (record.enginePreferences) {
              enginePreferences = loadPreferencesFromRecord(asObject(record.enginePreferences));
              dirtyPrefs = true;
            }
          }
        }

        const prefsCp = await cp.get(CHECKPOINT_PREFS_KEY);
        if (prefsCp) {
          checkpointRevisions.set(CHECKPOINT_PREFS_KEY, prefsCp.revision);
          enginePreferences = loadPreferencesFromRecord(asObject(asObject(prefsCp.value).enginePreferences));
        }

        const roomsCp = await cp.get(CHECKPOINT_ROOMS_KEY);
        if (roomsCp) {
          checkpointRevisions.set(CHECKPOINT_ROOMS_KEY, roomsCp.revision);
          hydratePeerRoomsFromCheckpoint(roomsCp.value);
        }

        const providerCacheCp = await cp.get(CHECKPOINT_PROVIDER_CACHE_KEY);
        if (providerCacheCp) {
          checkpointRevisions.set(CHECKPOINT_PROVIDER_CACHE_KEY, providerCacheCp.revision);
          const rawEngines = asObject(asObject(providerCacheCp.value).engines);
          if (Object.keys(rawEngines).length > 0) {
            cachedEngineSnapshot = rawEngines as Record<string, Record<string, unknown>>;
            cachedEngineHydratedFromDisk = true;
            for (const engine of ALL_CLI_ENGINES) {
              const cat = asObject(rawEngines[engine]).modelCatalog as CliEngineModelCatalog | undefined;
              if (cat && Array.isArray(cat.models)) {
                modelCatalogCache.set(engine, { expiresAt: Date.now() + 60_000, catalog: cat });
              }
            }
          }
        }

        await reconcileLegacyOrphanPagesOnStartup(context, {
          indexEntry: indexCp ?? null,
          sessionEntries: preloadedSessions
        });
      }
    } catch {
      // Starting with empty history on first run is expected.
    }

    await safeEmitEvent(context, "service.ready", {
      pluginId: PLUGIN_ID,
      version: PLUGIN_VERSION,
      controlWorkspace: context.workspace
    });
  },

  async call(method, rawInput, context) {
    const payload = asObject(rawInput);

    if (method === "tool") {
      const toolName = asNonEmptyString(payload.toolName);
      const toolInput = asObject(payload.input);
      const ctxRecord = asObject(payload.context);
      const caller: CallerMetadata = {
        workspace: asNonEmptyString(ctxRecord.workspace) ?? context.workspace,
        ...(asNonEmptyString(ctxRecord.runId) ? { runId: asNonEmptyString(ctxRecord.runId) } : {}),
        ...(asNonEmptyString(ctxRecord.agentId) ? { agentId: asNonEmptyString(ctxRecord.agentId) } : {}),
        ...(asNonEmptyString(ctxRecord.sessionId) ? { sessionId: asNonEmptyString(ctxRecord.sessionId) } : {}),
        ...(asNonEmptyString(ctxRecord.toolCallId) ? { toolCallId: asNonEmptyString(ctxRecord.toolCallId) } : {})
      };

      try {
        let output: Record<string, unknown>;
        switch (toolName) {
          case "inspect":
            output = toolInput.view === "nativeSessions"
              ? await handleListNativeSessions(toolInput, context)
              : await handleInspect(toolInput, context, { allowStale: false });
            break;
          case "start":
            output = await handleStart(toolInput, caller, context);
            break;
          case "wait":
            output = await handleWait(toolInput, caller, context);
            break;
          case "steer":
            output = await handleSteer(toolInput, context, caller);
            break;
          case "respond":
            output = await handleRespond(toolInput, context, caller);
            break;
          case "stop":
            output = await handleStop(toolInput, context);
            break;
          case "read":
            output = await handleRead(toolInput, caller, context);
            break;
          case "handoff":
            output = await handleHandoff(toolInput, context, caller);
            break;
          case "fork":
            output = await handleFork(toolInput, context, caller);
            break;
          case "compact":
            output = await handleCompact(toolInput, context);
            break;
          case "undoTurn":
            output = await handleUndoTurn(toolInput, context);
            break;
          case "queue":
            output = await handleQueueAction(toolInput, context);
            break;
          case "listNativeSessions":
            output = await handleListNativeSessions(toolInput, context);
            break;
          case "importNative":
            output = await handleImportNativeSession(toolInput, context, caller);
            break;
          case "room":
            output = await handlePeerRoomTool(toolInput, caller, context);
            break;
          default:
            return makeToolError("EXTERNAL_CLI_TOOL_UNSUPPORTED", `Unsupported tool name: ${toolName ?? "<missing>"}`, false, {
              execution: "not_started",
              executionSettled: true
            });
        }
        return toStrictJsonValue({ ok: true, output });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return makeToolError(
          "EXTERNAL_CLI_OPERATION_FAILED",
          message,
          true,
          error instanceof ExternalCliPreDispatchError ? { execution: "not_started", executionSettled: true } : undefined
        );
      }
    }

    // Direct Custom View RPC methods (Sidecar + Primary Transcript Surface)
    if (method === "peer.bridge.rpc") {
      const subject = asNonEmptyString(payload.subject) ?? "";
      const rpcMethod = asNonEmptyString(payload.method) ?? "";
      const rpcParams = asObject(payload.params);
      const binding = peerBridgeSubjects.get(subject);
      if (!binding) {
        return toStrictJsonValue({ ok: false, error: `Unknown or revoked peer bridge subject: ${subject}` });
      }
      const result = await dispatchPeerMcpTool(
        binding.cliSessionId,
        rpcMethod,
        rpcParams,
        context.signal,
        lifecycleContext ?? context
      );
      return toStrictJsonValue(result);
    }

    switch (method) {
      case "view.inspect":
        return toStrictJsonValue(
          await handleInspect({ ...payload, includeHistory: true }, context, {
            allowStale: payload.refreshModels !== true
          })
        );
      case "view.models": {
        const targetEngine = isCliEngine(payload.engine) ? payload.engine : undefined;
        const engines = await inspectEngines(context, {
          includeModels: true,
          refreshModels: payload.refresh === true,
          allowStale: false,
          ...(targetEngine ? { targetEngine } : {})
        });
        return toStrictJsonValue({ engines, enginePreferences });
      }
      case "view.setPreference": {
        const targetEngine = payload.engine;
        if (!isCliEngine(targetEngine)) {
          throw new Error(`engine must be one of: ${ALL_CLI_ENGINES.join(", ")}.`);
        }
        const model = asNonEmptyString(payload.model);
        const reasoningEffort = isCliReasoningEffort(payload.reasoningEffort) ? payload.reasoningEffort : undefined;
        const permissionMode = isCliPermissionMode(payload.permissionMode) ? payload.permissionMode : undefined;
        const serviceTier = isCliServiceTier(payload.serviceTier) ? payload.serviceTier : undefined;
        const followUpMode =
          payload.followUpMode === "steer" || payload.followUpMode === "queue"
            ? payload.followUpMode
            : undefined;
        const command = targetEngine === "acp" ? asNonEmptyString(payload.command) : undefined;
        if (command) {
          await refreshRuntimeSettings(context);
          resolveAcpCommandExecutable(command, {
            customCliAllowlist: runtimeSettings.customCliAllowlist
          });
        }

        const hasValues = Boolean(model || reasoningEffort || permissionMode || serviceTier || followUpMode || command);
        const nextEntry: CliEnginePreference | undefined = hasValues
          ? {
              ...(model ? { model } : {}),
              ...(reasoningEffort ? { reasoningEffort } : {}),
              ...(permissionMode ? { permissionMode } : {}),
              ...(serviceTier ? { serviceTier } : {}),
              ...(followUpMode ? { followUpMode } : {}),
              ...(command ? { command } : {})
            }
          : undefined;

        const updatedPrefs = await withPrefsMutationGate(async () => {
          const persistCtx = lifecycleContext ?? context;
          const cp = persistCtx.checkpoints;
          if (!cp) {
            const next = { ...enginePreferences };
            if (nextEntry) next[targetEngine] = nextEntry;
            else delete next[targetEngine];
            enginePreferences = next;
            return next;
          }

          // Sync-Before-Ack (N35 / N44): read latest disk prefs, patch ONLY targetEngine,
          // commit via CAS (retrying on conflict), and reject without mutating RAM on EIO/quota.
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const diskCp = await cp.get(CHECKPOINT_PREFS_KEY);
            const base = diskCp
              ? loadPreferencesFromRecord(asObject(asObject(diskCp.value).enginePreferences))
              : { ...enginePreferences };
            if (nextEntry) base[targetEngine] = nextEntry;
            else delete base[targetEngine];
            const expectedRev = diskCp ? diskCp.revision : 0;
            try {
              const nextRev = await cp.set(
                toStrictJsonValue({ enginePreferences: base }),
                expectedRev,
                CHECKPOINT_PREFS_KEY
              );
              checkpointRevisions.set(CHECKPOINT_PREFS_KEY, nextRev);
              enginePreferences = base;
              return base;
            } catch (err) {
              if (isControlStateConflictError(err) && attempt < 3) {
                continue;
              }
              throw err;
            }
          }
          throw makeConflictError("Exhausted retries updating engine preferences.");
        });

        await safeEmitEvent(context, "preferences.updated", { enginePreferences: updatedPrefs });
        return toStrictJsonValue({ enginePreferences: updatedPrefs });
      }
      case "view.list":
        return toStrictJsonValue(await handleRead({}, undefined, context));
      case "view.read":
        return toStrictJsonValue(await handleRead(payload, undefined, context));
      case "view.focus": {
        const targetId = asNonEmptyString(payload.cliSessionId);
        if (targetId && (sessions.has(targetId) || historyRecords.has(targetId))) {
          focusedCliSessionId = targetId;
          lastExplicitFocusAt = Date.now();
          await safeEmitEvent(context, "focus.changed", { focusedCliSessionId: targetId, explicit: true });
        }
        return toStrictJsonValue({ focusedCliSessionId: focusedCliSessionId ?? null });
      }
      case "view.transcript": {
        await refreshRuntimeSettings(context);
        const all = listAllSessionSummaries();
        const engines = await inspectEngines(context, {
          includeModels: true,
          refreshModels: payload.refreshModels === true,
          allowStale: payload.refreshModels !== true
        });
        const requestedId = asNonEmptyString(payload.cliSessionId) ?? focusedCliSessionId ?? all[0]?.cliSessionId;
        if (requestedId && (sessions.has(requestedId) || historyRecords.has(requestedId))) {
          const changedFocus = focusedCliSessionId !== requestedId;
          focusedCliSessionId = requestedId;
          if (payload.focus === true && changedFocus) {
            await safeEmitEvent(context, "focus.changed", { focusedCliSessionId: requestedId });
          }
        }

        const afterDeltaSeq = asNumber(payload.afterDeltaSeq);
        const liveSession = requestedId ? sessions.get(requestedId) : undefined;
        // Flush any buffered streaming deltas before snapshotting or catching up so
        // the returned latestDeltaSeq matches liveSession.turns with zero SSE overlap.
        if (liveSession && liveSession.pendingDeltas.length > 0) {
          flushSessionEmit(liveSession);
        }
        if (afterDeltaSeq !== undefined && afterDeltaSeq >= 0 && liveSession) {
          if (afterDeltaSeq === liveSession.deltaSeq) {
            return toStrictJsonValue({
              controlWorkspace: lifecycleContext?.workspace ?? context.workspace,
              focusedCliSessionId: focusedCliSessionId ?? null,
              engines,
              enginePreferences,
              defaultPermissionMode: runtimeSettings.defaultPermissionMode,
              pluginSlashCommands: PLUGIN_SLASH_COMMANDS,
              sessions: all,
              rooms: listPeerRoomSummaries(),
              incremental: true,
              latestSeq: liveSession.nextSeq - 1,
              latestDeltaSeq: liveSession.deltaSeq,
              summary: toSummary(liveSession),
              deltas: []
            });
          }
          if (
            liveSession.recentDeltas.length > 0 &&
            liveSession.recentDeltas[0]!.seq <= afterDeltaSeq + 1
          ) {
            // Fast incremental catch-up on warm session switch or focus reconcile!
            const missed = liveSession.recentDeltas.filter((d) => d.seq > afterDeltaSeq).map((d) => d.delta);
            return toStrictJsonValue({
              controlWorkspace: lifecycleContext?.workspace ?? context.workspace,
              focusedCliSessionId: focusedCliSessionId ?? null,
              engines,
              enginePreferences,
              defaultPermissionMode: runtimeSettings.defaultPermissionMode,
              pluginSlashCommands: PLUGIN_SLASH_COMMANDS,
              sessions: all,
              rooms: listPeerRoomSummaries(),
              incremental: true,
              latestSeq: liveSession.nextSeq - 1,
              latestDeltaSeq: liveSession.deltaSeq,
              summary: toSummary(liveSession),
              deltas: missed
            });
          }
        }

        const includeRawTail = payload.includeRawTail === true;
        const limitTurns = asBoundedInt(payload.limitTurns, DEFAULT_TRANSCRIPT_TURN_WINDOW, 1, 200);
        const transcript =
          requestedId && (sessions.has(requestedId) || historyRecords.has(requestedId))
            ? await buildTranscriptPayload(lifecycleContext ?? context, requestedId, { includeRawTail, limitTurns })
            : null;
        return toStrictJsonValue({
          controlWorkspace: lifecycleContext?.workspace ?? context.workspace,
          focusedCliSessionId: focusedCliSessionId ?? null,
          engines,
          enginePreferences,
          defaultPermissionMode: runtimeSettings.defaultPermissionMode,
          pluginSlashCommands: PLUGIN_SLASH_COMMANDS,
          sessions: all,
          rooms: listPeerRoomSummaries(),
          transcript
        });
      }
      case "view.transcriptPage": {
        const cliSessionId = asNonEmptyString(payload.cliSessionId);
        if (!cliSessionId) throw new Error("cliSessionId is required.");
        const beforeTurnIndex = asBoundedInt(payload.beforeTurnIndex, Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER);
        const limit = asBoundedInt(payload.limit, DEFAULT_TRANSCRIPT_TURN_WINDOW, 1, 100);
        const live = sessions.get(cliSessionId);
        const hist = live ? undefined : historyRecords.get(cliSessionId);
        if (!live && !hist) throw new Error(`Managed CLI session not found: ${cliSessionId}`);
        const hotTurns = live ? live.turns : hist!.turns;
        const coldHistory = live ? live.coldHistory : hist!.coldHistory ?? createEmptyColdHistory(hotTurns);

        const olderHot = hotTurns.filter((t) => t.turnIndex < beforeTurnIndex);
        let selected: CliTranscriptTurn[];
        let hasOlderTurns = false;

        if (olderHot.length >= limit) {
          const startIdx = olderHot.length - limit;
          selected = olderHot.slice(startIdx);
          hasOlderTurns =
            startIdx > 0 || coldHistory.coldPages.some((p) => p.firstTurnIndex < beforeTurnIndex);
        } else {
          const neededFromCold = limit - olderHot.length;
          const matchingPages = coldHistory.coldPages.filter((p) => p.firstTurnIndex < beforeTurnIndex);
          const loadedCold: CliTranscriptTurn[] = [];
          let pagesRead = 0;
          for (let i = matchingPages.length - 1; i >= 0 && loadedCold.length < neededFromCold; i -= 1) {
            const pageMeta = matchingPages[i]!;
            const loaded = await readColdTurnPageStrict(lifecycleContext ?? context, pageMeta.key, {
              firstTurnIndex: pageMeta.firstTurnIndex,
              lastTurnIndex: pageMeta.lastTurnIndex
            });
            const filtered = loaded.turns.filter((t) => t.turnIndex < beforeTurnIndex);
            loadedCold.unshift(...filtered);
            pagesRead += 1;
          }
          const combined = [...loadedCold, ...olderHot];
          const startIdx = Math.max(0, combined.length - limit);
          selected = combined.slice(startIdx);
          hasOlderTurns = startIdx > 0 || pagesRead < matchingPages.length;
        }

        const wireSlice = selected.map((t) => projectTurnForWire(live, t));
        return toStrictJsonValue({
          cliSessionId,
          turns: wireSlice,
          hasOlderTurns,
          ...(wireSlice[0] ? { oldestTurnIndex: wireSlice[0].turnIndex } : {}),
          ...(coldHistory.truncation ? { historyTruncation: coldHistory.truncation } : {})
        });
      }
      case "view.blockDetail": {
        const cliSessionId = asNonEmptyString(payload.cliSessionId);
        const blockId = asNonEmptyString(payload.blockId);
        if (!cliSessionId || !blockId) throw new Error("cliSessionId and blockId are required.");
        const live = sessions.get(cliSessionId);
        const hist = historyRecords.get(cliSessionId);
        if (live) {
          const full = live.blockFullText.get(blockId);
          if (full !== undefined) {
            return toStrictJsonValue({ cliSessionId, blockId, text: full, totalTextChars: full.length });
          }
        }
        const coldRef =
          live?.coldHistory.coldBlockIndex[blockId] ?? hist?.coldHistory?.coldBlockIndex[blockId];
        if (coldRef) {
          const readCtx = lifecycleContext ?? context;
          if (coldRef.pageKey.startsWith(CHECKPOINT_BLOCK_PAGE_PREFIX)) {
            const text = await readColdBlockPageStrict(readCtx, coldRef.pageKey);
            return toStrictJsonValue({ cliSessionId, blockId, text, totalTextChars: text.length });
          }
          const loaded = await readColdTurnPageStrict(readCtx, coldRef.pageKey);
          const embedded = loaded.fullBlockTexts[blockId];
          if (embedded !== undefined) {
            return toStrictJsonValue({ cliSessionId, blockId, text: embedded, totalTextChars: embedded.length });
          }
          for (const turn of loaded.turns) {
            const blk = turn.blocks.find((b) => b.id === blockId);
            if (blk) {
              return toStrictJsonValue({ cliSessionId, blockId, text: blk.text, totalTextChars: blk.text.length });
            }
          }
        }
        if (live) {
          for (const turn of live.turns) {
            const blk = turn.blocks.find((b) => b.id === blockId);
            if (blk) {
              return toStrictJsonValue({ cliSessionId, blockId, text: blk.text, totalTextChars: blk.text.length });
            }
          }
        }
        if (hist) {
          for (const turn of hist.turns) {
            const blk = turn.blocks.find((b) => b.id === blockId);
            if (blk) {
              return toStrictJsonValue({ cliSessionId, blockId, text: blk.text, totalTextChars: blk.text.length });
            }
          }
        }
        throw new Error(`Transcript block not found: ${blockId}`);
      }
      case "view.start": {
        const started = await handleStart(payload, { workspace: context.workspace }, context, {
          allowEmptyPrompt: true,
          autoFocus: true
        });
        const startedId = asNonEmptyString(started.cliSessionId);
        if (startedId) {
          await safeEmitEvent(context, "focus.changed", { focusedCliSessionId: startedId });
        }
        return toStrictJsonValue(started);
      }
      case "view.steer": {
        const steerTargetId = asNonEmptyString(payload.cliSessionId);
        if (steerTargetId) maybeAutoPauseRoomOnHumanSteer(steerTargetId);
        return toStrictJsonValue(await handleSteer(payload, context));
      }
      case "view.room.list":
        return toStrictJsonValue({ rooms: listPeerRoomSummaries() });
      case "view.room.create":
        return toStrictJsonValue(await handlePeerRoomTool({ ...payload, action: "create", autoSubscribe: false }, { workspace: context.workspace }, context));
      case "view.room.status":
        return toStrictJsonValue(await handlePeerRoomTool({ ...payload, action: "status" }, { workspace: context.workspace }, context));
      case "view.room.send":
        return toStrictJsonValue(await handlePeerRoomTool({ ...payload, action: "send" }, { workspace: context.workspace }, context));
      case "view.room.pause":
        return toStrictJsonValue(await handlePeerRoomTool({ ...payload, action: "pause" }, { workspace: context.workspace }, context));
      case "view.room.resume":
        return toStrictJsonValue(await handlePeerRoomTool({ ...payload, action: "resume", autoSubscribe: false }, { workspace: context.workspace }, context));
      case "view.room.close":
        return toStrictJsonValue(await handlePeerRoomTool({ ...payload, action: "close" }, { workspace: context.workspace }, context));
      case "view.respond":
        return toStrictJsonValue(await handleRespond(payload, context));
      case "view.stop":
        return toStrictJsonValue(await handleStop(payload, context));
      case "view.delete":
        return toStrictJsonValue(await handleDeleteSession(payload, context));
      case "view.queue":
        return toStrictJsonValue(await handleQueueAction(payload, context));
      case "view.setModes":
        return toStrictJsonValue(await handleSetModes(payload, context));
      case "view.compact":
        return toStrictJsonValue(await handleCompact(payload, context));
      case "view.fork":
        return toStrictJsonValue(await handleFork(payload, context));
      case "view.handoff":
        return toStrictJsonValue(await handleHandoff(payload, context));
      case "view.undoTurn":
        return toStrictJsonValue(await handleUndoTurn(payload, context));
      case "view.listNativeSessions":
        return toStrictJsonValue(await handleListNativeSessions(payload, context));
      case "view.importNative":
        return toStrictJsonValue(await handleImportNativeSession(payload, context));
      case "view.listFiles": {
        const cliSessionId = asNonEmptyString(payload.cliSessionId);
        const session = cliSessionId ? sessions.get(cliSessionId) ?? historyRecords.get(cliSessionId) : undefined;
        const resolvedCwd = path.resolve(
          session?.executionWorkspace ?? context.workspace,
          session?.cwdRelative ?? "."
        );
        const query = asNonEmptyString(payload.query) ?? "";
        const limit = asBoundedInt(payload.limit, 150, 1, 500);
        const files = await listWorkspaceGitFiles(context.process, resolvedCwd, query, limit);
        return toStrictJsonValue({ files });
      }
      default:
        throw new Error(`Unsupported service method: ${method}`);
    }
  },

  async stop(context) {
    waitSubscriptions.clear();
    for (const room of peerRooms.values()) {
      clearPeerRoomTimer(room);
      cancelPendingAsksForRoom(room.roomId, "Plugin service is stopping.");
    }
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    for (const session of sessions.values()) {
      clearInteractiveIdleTimer(session);
      if (session.emitTimer) {
        clearTimeout(session.emitTimer);
        session.emitTimer = undefined;
      }
    }

    await drainActiveSessionMutationGates(5_000);

    for (const session of sessions.values()) {
      const hadCodex = Boolean(session.codexHost);
      let settled = session.executionSettled;
      if (session.claudeSession) {
        const res = await session.claudeSession.stop(context.process).catch((err) => ({
          executionSettled: false,
          error: err instanceof Error ? err.message : String(err)
        }));
        settled = res.executionSettled;
        if (settled) session.claudeSession = undefined;
      } else if (session.acpSession) {
        const res = await session.acpSession.stop(context.process).catch((err) => ({
          executionSettled: false,
          error: err instanceof Error ? err.message : String(err)
        }));
        settled = res.executionSettled;
        if (settled) session.acpSession = undefined;
      } else if (!hadCodex && session.processId && !session.executionSettled) {
        const res = await context.process.stop(session.processId).catch(() => ({ executionSettled: false }));
        settled = res.executionSettled === true;
      }
      if (!hadCodex) {
        session.executionSettled = settled;
        if (settled && !isTerminalCliStatus(session.status)) {
          session.status = "stopped";
          session.endedAt = session.endedAt ?? new Date().toISOString();
        }
      }
    }

    const codexResults = await codexPool.stopAll(context.process).catch(() => []);
    const settledHostMap = new Map<CodexSharedHost, boolean>();
    for (const entry of codexResults) {
      settledHostMap.set(entry.host, entry.executionSettled);
    }
    for (const session of sessions.values()) {
      if (session.codexHost) {
        const hostSettled = settledHostMap.get(session.codexHost) ?? session.codexHost.settled;
        session.executionSettled = hostSettled;
        if (hostSettled) {
          session.codexHost = undefined;
          if (!isTerminalCliStatus(session.status)) {
            session.status = "stopped";
            session.endedAt = session.endedAt ?? new Date().toISOString();
          }
        }
      }
    }

    await flushDirtyPersistence(context, true).catch(() => undefined);

    for (const session of sessions.values()) {
      clearInteractiveIdleTimer(session);
      if (session.emitTimer) {
        clearTimeout(session.emitTimer);
        session.emitTimer = undefined;
      }
      session.waiters.clear();
      clearSessionFullText(session);
    }
    sessions.clear();
    historyRecords.clear();
    dirtySessionIds.clear();
    deletedSessionIds.clear();
    checkpointRevisions.clear();
    quarantinedCorruptSessions.clear();
    globalFullTextOrder.clear();
    globalFullTextBytes = 0;
    modelCatalogCache.clear();
    observedEngineModels.clear();
    providerSlashCommands.clear();
    cachedEngineSnapshot = {};
    cachedEngineProbedAt = 0;
    cachedEngineHydratedFromDisk = false;
    inFlightEngineProbe = undefined;
    inFlightTargetEngineProbes.clear();
    focusedCliSessionId = undefined;
    enginePreferences = {};
    dirtyIndex = false;
    dirtyPrefs = false;
    dirtyRooms = false;
    dirtyProviderCache = false;
    peerRooms.clear();
    sessionToRoomId.clear();
    peerBridgeSubjects.clear();
    pendingPeerAsks.clear();
    peerAskWaitFor.clear();
    lifecycleContext = undefined;
  }
});
