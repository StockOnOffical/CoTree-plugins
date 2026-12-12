import { createHash } from "node:crypto";
import path from "node:path";
import {
  ALL_CLI_ENGINES,
  DEFAULT_PEER_ROOM_GUARDS,
  isCliEngine,
  truncateText,
  type CliEngine,
  type CliWorkspaceIsolation,
  type PeerMemberTransportMode,
  type PeerMessage,
  type PeerMessageKind,
  type PeerReviewVerdict,
  type PeerRoomGuards,
  type PeerRoomMode,
  type PeerRoomPreset,
  type PeerWorkflowRule,
  type PeerWorkflowTrigger
} from "./shared.js";

export const START_TOOL_EXAMPLE = '{"engine":"codex","prompt":"Implement feature X"}';
export const ROOM_CREATE_EXAMPLE =
  '{"action":"create","preset":"dev_review","members":["codex","claude"],"task":"Implement and review feature X"}';
export const ROOM_SEND_EXAMPLE =
  '{"action":"send","roomId":"room_xxx","toAlias":"dev","message":"Please focus on edge cases"}';
export const ROOM_LEAVE_EXAMPLE = '{"action":"leave","roomId":"room_xxx","alias":"reviewer"}';

const VALID_MEMBER_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const READ_ONLY_ROLES = new Set(["reviewer", "review", "tester", "qa", "observer", "architect"]);

/**
 * Flattens an optional `advanced` object beneath top-level fields so both layered
 * tool calls (`{ engine, prompt, advanced: { waitMs } }`) and legacy flat RPC/UI
 * calls (`{ engine, prompt, waitMs }`) are accepted. Explicit top-level keys win.
 */
export function mergeAdvancedFields(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const adv = rec.advanced && typeof rec.advanced === "object" && !Array.isArray(rec.advanced)
    ? (rec.advanced as Record<string, unknown>)
    : undefined;
  const merged: Record<string, unknown> = adv ? { ...adv } : {};
  for (const [key, value] of Object.entries(rec)) {
    if (key === "advanced" || value === undefined) continue;
    merged[key] = value;
  }
  return merged;
}

export type ExpandedRoomMemberInput = {
  alias: string;
  role?: string;
  canWrite: boolean;
  preferredTransport: "auto" | "mcp" | "envelope";
  existingSessionId?: string;
  engine?: CliEngine;
  isolation: CliWorkspaceIsolation;
  raw: Record<string, unknown>;
};

function sanitizeAliasBase(candidate: string): string {
  const cleaned = candidate.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 40);
  return cleaned || "peer";
}

function defaultPresetRoleAndAlias(
  preset: PeerRoomPreset | undefined,
  index: number,
  total: number
): { role?: string; alias?: string } {
  if (preset === "dev_review") {
    if (index === 0) return { role: "developer", alias: "dev" };
    if (index === 1) return { role: "reviewer", alias: "reviewer" };
    return { role: "reviewer" };
  }
  if (preset === "dev_test_fix") {
    if (index === 0) return { role: "developer", alias: "dev" };
    if (total === 2 && index === 1) return { role: "tester", alias: "tester" };
    if (total >= 3 && index === 1) return { role: "reviewer", alias: "reviewer" };
    if (total >= 3 && index === 2) return { role: "tester", alias: "tester" };
    return {};
  }
  return {};
}

/**
 * Deterministically expands room `members` entries for `create` and `join`.
 * Supports shorthand engine names (`"codex"`), existing session IDs (`"cli_..."`),
 * and member objects (with optional `alias` and optional `advanced` overrides).
 * Never uses free-form prose/keyword routing.
 */
export function expandRoomMembersInput(
  rawMembers: ReadonlyArray<unknown>,
  options: {
    preset?: PeerRoomPreset;
    existingAliases?: Iterable<string>;
    forJoin?: boolean;
    resolveSessionEngine?: (cliSessionId: string) => CliEngine | undefined;
  } = {}
): ExpandedRoomMemberInput[] {
  const total = rawMembers.length;
  const parsed: Array<{
    raw: Record<string, unknown>;
    explicitAlias?: string;
    existingSessionId?: string;
    engine?: CliEngine;
    role?: string;
    baseAlias: string;
  }> = [];

  const reservedAliases = new Set<string>();
  for (const existing of options.existingAliases ?? []) {
    reservedAliases.add(existing.toLowerCase());
  }
  const seenExplicit = new Set<string>();

  for (let i = 0; i < total; i += 1) {
    const entry = rawMembers[i];
    let mr: Record<string, unknown>;
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (!trimmed) {
        throw new Error(`Empty member shorthand at index ${i}. Example: ${ROOM_CREATE_EXAMPLE}`);
      }
      if (isCliEngine(trimmed)) {
        mr = { engine: trimmed };
      } else if (trimmed.startsWith("cli_")) {
        mr = { cliSessionId: trimmed };
      } else {
        throw new Error(
          `Invalid member shorthand '${trimmed}' at index ${i}. Use an engine (${ALL_CLI_ENGINES.join(", ")}), an existing 'cli_...' session ID, or a member object. Example: ${ROOM_CREATE_EXAMPLE}`
        );
      }
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      mr = mergeAdvancedFields(entry);
    } else {
      throw new Error(`Invalid member entry at index ${i}. Pass an engine string or object. Example: ${ROOM_CREATE_EXAMPLE}`);
    }

    const explicitAlias = typeof mr.alias === "string" && mr.alias.trim() ? mr.alias.trim() : undefined;
    if (explicitAlias !== undefined) {
      if (!VALID_MEMBER_ALIAS_RE.test(explicitAlias)) {
        throw new Error(
          `Invalid member alias '${explicitAlias}' at index ${i} (use 1-48 chars matching [A-Za-z0-9._-], starting with letter/digit).`
        );
      }
      const lower = explicitAlias.toLowerCase();
      if (seenExplicit.has(lower)) {
        throw new Error(`Duplicate member alias in room: '${explicitAlias}'.`);
      }
      if (reservedAliases.has(lower)) {
        throw new Error(`Alias '${explicitAlias}' already exists in room.`);
      }
      seenExplicit.add(lower);
      reservedAliases.add(lower);
    }

    const existingSessionId =
      typeof mr.cliSessionId === "string" && mr.cliSessionId.trim() ? mr.cliSessionId.trim() : undefined;
    const engine = isCliEngine(mr.engine) ? mr.engine : undefined;
    if (!existingSessionId && !engine) {
      const label = explicitAlias ? `'${explicitAlias}'` : `at index ${i}`;
      throw new Error(
        `Member ${label} must provide either an existing 'cliSessionId' or a valid 'engine' (${ALL_CLI_ENGINES.join(", ")}). Example: ${ROOM_CREATE_EXAMPLE}`
      );
    }

    const presetDefault = options.forJoin ? {} : defaultPresetRoleAndAlias(options.preset, i, total);
    const explicitRole = typeof mr.role === "string" && mr.role.trim() ? mr.role.trim() : undefined;
    const role = explicitRole ?? presetDefault.role;
    const inferredEngine = engine ?? (existingSessionId ? options.resolveSessionEngine?.(existingSessionId) : undefined);
    const baseAlias = sanitizeAliasBase(presetDefault.alias ?? inferredEngine ?? "peer");

    parsed.push({
      raw: mr,
      ...(explicitAlias ? { explicitAlias } : {}),
      ...(existingSessionId ? { existingSessionId } : {}),
      ...(engine ? { engine } : {}),
      ...(role ? { role } : {}),
      baseAlias
    });
  }

  const unaliasedBaseCounts = new Map<string, number>();
  for (const item of parsed) {
    if (!item.explicitAlias) {
      const key = item.baseAlias.toLowerCase();
      unaliasedBaseCounts.set(key, (unaliasedBaseCounts.get(key) ?? 0) + 1);
    }
  }

  const usedAliases = new Set<string>(reservedAliases);
  const autoSeq = new Map<string, number>();

  return parsed.map((item, i) => {
    let alias = item.explicitAlias;
    if (!alias) {
      const baseKey = item.baseAlias.toLowerCase();
      const needsIndex = (unaliasedBaseCounts.get(baseKey) ?? 0) > 1 || usedAliases.has(baseKey);
      if (!needsIndex) {
        alias = item.baseAlias;
      } else {
        let n = autoSeq.get(baseKey) ?? (usedAliases.has(baseKey) && (unaliasedBaseCounts.get(baseKey) ?? 0) === 1 ? 2 : 1);
        let candidate = `${item.baseAlias}-${n}`;
        while (usedAliases.has(candidate.toLowerCase())) {
          n += 1;
          candidate = `${item.baseAlias}-${n}`;
        }
        autoSeq.set(baseKey, n + 1);
        alias = candidate;
      }
      usedAliases.add(alias.toLowerCase());
    }

    const mr = item.raw;
    const isolation: CliWorkspaceIsolation = mr.isolation === "worktree" ? "worktree" : "shared";
    const defaultReadOnly = READ_ONLY_ROLES.has((item.role ?? "").toLowerCase());
    const canWrite =
      typeof mr.canWrite === "boolean"
        ? mr.canWrite
        : isolation === "worktree"
          ? true
          : options.forJoin
            ? false
            : options.preset === "debate"
              ? false
              : !defaultReadOnly && i === 0;
    const preferredTransport: "auto" | "mcp" | "envelope" =
      mr.transport === "mcp" || mr.transport === "envelope" ? mr.transport : "auto";

    return {
      alias,
      ...(item.role ? { role: item.role } : {}),
      canWrite,
      preferredTransport,
      ...(item.existingSessionId ? { existingSessionId: item.existingSessionId } : {}),
      ...(item.engine ? { engine: item.engine } : {}),
      isolation,
      raw: mr
    };
  });
}

/**
 * Picks the deterministic kickoff recipient alias when `room(action='create')` uses
 * the shorthand `task` parameter instead of an explicit `kickoff: { toAlias, message }`.
 */
export function resolveRoomTaskKickoffAlias(
  preset: PeerRoomPreset | undefined,
  members: ReadonlyArray<{ alias: string; role?: string }>
): string | undefined {
  if (members.length === 0) return undefined;
  if (preset === "dev_review" || preset === "dev_test_fix") {
    const dev = members.find((m) => {
      const r = (m.role ?? "").trim().toLowerCase();
      return r === "developer" || r === "dev" || r === "implementer";
    });
    if (dev) return dev.alias;
  }
  return members[0]!.alias;
}

export type ParsedPeerEnvelope = {
  to: string;
  kind: PeerMessageKind;
  verdict?: PeerReviewVerdict;
  replyTo?: string;
  body: string;
  raw: string;
};

const VALID_KINDS = new Set<PeerMessageKind>(["request", "reply", "handoff", "review", "done"]);
const VALID_VERDICTS = new Set<PeerReviewVerdict>(["approved", "changes_requested"]);
const VALID_TRIGGERS = new Set<PeerWorkflowTrigger>([
  "turn_completed",
  "review_changes_requested",
  "review_approved"
]);

export function isPeerRoomMode(value: unknown): value is PeerRoomMode {
  return value === "workflow" || value === "mesh" || value === "hybrid";
}

export function isPeerRoomPreset(value: unknown): value is PeerRoomPreset {
  return value === "dev_review" || value === "dev_test_fix" || value === "debate";
}

export function isPeerMessageKind(value: unknown): value is PeerMessageKind {
  return typeof value === "string" && VALID_KINDS.has(value as PeerMessageKind);
}

export function isPeerReviewVerdict(value: unknown): value is PeerReviewVerdict {
  return typeof value === "string" && VALID_VERDICTS.has(value as PeerReviewVerdict);
}

export function isPeerWorkflowTrigger(value: unknown): value is PeerWorkflowTrigger {
  return typeof value === "string" && VALID_TRIGGERS.has(value as PeerWorkflowTrigger);
}

export function normalizePeerRoomGuards(raw: unknown): PeerRoomGuards {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const clampInt = (v: unknown, fallback: number, min: number, max: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.floor(v))) : fallback;
  return {
    maxHops: clampInt(rec.maxHops, DEFAULT_PEER_ROOM_GUARDS.maxHops, 1, 32),
    maxWallTimeMs: clampInt(rec.maxWallTimeMs, DEFAULT_PEER_ROOM_GUARDS.maxWallTimeMs, 10_000, 14_400_000),
    maxNoDiffRounds: clampInt(rec.maxNoDiffRounds, DEFAULT_PEER_ROOM_GUARDS.maxNoDiffRounds, 0, 16),
    dedupeWindowMs: clampInt(rec.dedupeWindowMs, DEFAULT_PEER_ROOM_GUARDS.dedupeWindowMs, 0, 600_000),
    allowConcurrentSharedWrites: rec.allowConcurrentSharedWrites === true,
    autoPauseOnHumanSteer: rec.autoPauseOnHumanSteer !== false
  };
}

/**
 * Parses explicit, structured `<<<PEER_SEND ...>>> ... <<<END_PEER_SEND>>>` protocol blocks
 * emitted by CLI members using the universal envelope transport (Scheme 1).
 * Never uses free-form prose/keyword guessing.
 */
export function parsePeerEnvelopes(text: string): { envelopes: ParsedPeerEnvelope[]; strippedText: string } {
  if (!text || !text.includes("<<<PEER_SEND")) {
    return { envelopes: [], strippedText: text };
  }
  const blockPattern = /<<<PEER_SEND\s+([^>\n]{1,512})>>>([\s\S]*?)<<<END_PEER_SEND>>>/g;
  const attrPattern = /([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;
  const envelopes: ParsedPeerEnvelope[] = [];
  let stripped = text;

  for (const match of text.matchAll(blockPattern)) {
    const raw = match[0] ?? "";
    const attrText = match[1] ?? "";
    const body = (match[2] ?? "").trim();
    const attrs: Record<string, string> = {};
    for (const am of attrText.matchAll(attrPattern)) {
      const key = (am[1] ?? "").toLowerCase();
      const val = (am[2] ?? am[3] ?? am[4] ?? "").trim();
      if (key && val) attrs[key] = val;
    }
    const to = attrs.to ?? (attrs.kind === "done" ? "*" : "");
    if (!to) continue;
    const rawKind = (attrs.kind ?? "request").toLowerCase();
    const kind: PeerMessageKind = isPeerMessageKind(rawKind) ? rawKind : "request";
    const rawVerdict = attrs.verdict?.toLowerCase();
    const verdict = isPeerReviewVerdict(rawVerdict) ? rawVerdict : undefined;
    const replyTo = attrs.replyto ?? attrs.reply_to;
    if (!body && kind !== "done") continue;
    envelopes.push({
      to,
      kind,
      ...(verdict ? { verdict } : {}),
      ...(replyTo ? { replyTo } : {}),
      body: truncateText(body || "Marked room task done.", 12_000),
      raw
    });
  }

  if (envelopes.length > 0) {
    stripped = text.replace(blockPattern, "").replace(/\n{3,}/g, "\n\n").trim();
  }
  return { envelopes, strippedText: stripped };
}

/**
 * Generates deterministic structured workflow rules for starter presets (Scheme 3).
 */
export function buildPresetWorkflowRules(
  preset: PeerRoomPreset,
  members: ReadonlyArray<{ alias: string; role?: string }>
): PeerWorkflowRule[] {
  if (members.length < 2) return [];
  const aliases = members.map((m) => m.alias);
  const byRole = (target: string) =>
    members.find((m) => (m.role ?? "").trim().toLowerCase() === target)?.alias;

  if (preset === "dev_review") {
    const dev = byRole("developer") ?? byRole("dev") ?? byRole("implementer") ?? aliases[0]!;
    const reviewer =
      byRole("reviewer") ?? byRole("review") ?? aliases.find((a) => a !== dev) ?? aliases[1]!;
    return [
      {
        from: dev,
        to: reviewer,
        on: "turn_completed",
        template:
          "Review the implementation update from the developer. If changes are needed, reply with kind='review' verdict='changes_requested'. If everything passes, reply with kind='done' verdict='approved'."
      },
      {
        from: reviewer,
        to: dev,
        on: "review_changes_requested",
        template: "Address the reviewer's requested changes, verify your updates, and report back."
      }
    ];
  }

  if (preset === "dev_test_fix") {
    const dev = byRole("developer") ?? byRole("dev") ?? aliases[0]!;
    const tester =
      byRole("tester") ?? byRole("qa") ?? aliases.find((a) => a !== dev) ?? aliases[1]!;
    const reviewer = members.length >= 3
      ? (byRole("reviewer") ?? aliases.find((a) => a !== dev && a !== tester))
      : undefined;
    if (reviewer) {
      return [
        {
          from: dev,
          to: reviewer,
          on: "turn_completed",
          template: "Review the developer's changes. Emit verdict='approved' to pass to tester or verdict='changes_requested' to return to developer."
        },
        {
          from: reviewer,
          to: dev,
          on: "review_changes_requested",
          template: "Fix the issues reported by the reviewer."
        },
        {
          from: reviewer,
          to: tester,
          on: "review_approved",
          template: "Run tests and verify the reviewed changes. Emit kind='done' verdict='approved' if green, or kind='review' verdict='changes_requested' on failure."
        },
        {
          from: tester,
          to: dev,
          on: "review_changes_requested",
          template: "Fix the failing tests or verification gaps reported by the tester."
        }
      ];
    }
    return [
      {
        from: dev,
        to: tester,
        on: "turn_completed",
        template: "Verify and test the developer's update. Emit kind='done' verdict='approved' if verified, or kind='review' verdict='changes_requested' with exact failures."
      },
      {
        from: tester,
        to: dev,
        on: "review_changes_requested",
        template: "Fix the failures reported by the tester and re-verify."
      }
    ];
  }

  // "debate": round-robin turn handoff until a member signals kind='done' or maxHops trips.
  const rules: PeerWorkflowRule[] = [];
  for (let i = 0; i < aliases.length; i += 1) {
    rules.push({
      from: aliases[i]!,
      to: aliases[(i + 1) % aliases.length]!,
      on: "turn_completed",
      template: "Respond to your peer's point directly. When consensus is reached, emit kind='done' with the agreed conclusion."
    });
  }
  return rules;
}

/**
 * Builds the concise one-time Peer Room briefing prepended to a member's first room prompt.
 */
export function buildPeerMemberSystemBrief(input: {
  roomId: string;
  title: string;
  mode: PeerRoomMode;
  maxHops: number;
  self: { alias: string; role?: string; canWrite: boolean; transport: PeerMemberTransportMode; worktreePath?: string };
  members: ReadonlyArray<{ alias: string; engine: CliEngine; role?: string; canWrite: boolean }>;
  rules: ReadonlyArray<PeerWorkflowRule>;
}): string {
  const roster = input.members
    .map((m) => {
      const tags = [m.engine, m.role, m.canWrite ? "writable" : "read-only"].filter(Boolean).join(", ");
      return `- ${m.alias}${m.alias === input.self.alias ? " (YOU)" : ""}: ${tags}`;
    })
    .join("\n");

  const ruleLines =
    input.rules.length > 0
      ? `\nWorkflow edges:\n${input.rules.map((r) => `- ${r.from} --[${r.on}]--> ${r.to}`).join("\n")}`
      : "";

  const writePolicy = input.self.canWrite
    ? input.self.worktreePath
      ? `Write policy: writable in your isolated git worktree (${input.self.worktreePath}).`
      : "Write policy: writable in the assigned workspace."
    : "Write policy: READ-ONLY role in this room. Do NOT modify workspace files; inspect, run non-destructive checks, and send structured feedback to a writable peer.";

  const protocolGuide =
    input.self.transport === "mcp"
      ? [
          "Peer communication (Native MCP server `cotree_peer` attached):",
          "- Call `peer_list()` to check live peer statuses.",
          "- Call `peer_send({ to, message, kind, verdict? })` to message a peer asynchronously (`to='*'` broadcasts).",
          "- Call `peer_ask({ to, message, timeoutSec? })` to ask a peer mid-turn and wait for their reply.",
          "- Call `peer_inbox()` to read recent room messages.",
          "- Call `peer_done({ summary, verdict? })` when the room objective is complete/approved.",
          "- Fallback: `<<<PEER_SEND to=\"<alias>\" kind=\"request|reply|review|done\" verdict=\"approved|changes_requested\">>>...<<<END_PEER_SEND>>>` also works."
        ].join("\n")
      : [
          "Peer communication (Universal Envelope protocol):",
          "- To send a structured message to a peer at the end of your turn, include:",
          '  <<<PEER_SEND to="<alias>" kind="request|reply|handoff|review|done" verdict="approved|changes_requested">>>',
          "  <concise message or review findings>",
          "  <<<END_PEER_SEND>>>",
          "- Use `to=\"*\"` to broadcast. Use `kind=\"done\"` (with `verdict=\"approved\"` for reviews) when complete to converge the room."
        ].join("\n");

  return [
    `[CoTree Peer Room: ${input.title} (${input.roomId}) | mode=${input.mode} | maxHops=${input.maxHops}]`,
    `You are \`${input.self.alias}\`${input.self.role ? ` (role: ${input.self.role})` : ""}. Messages route directly inside cli-runner without CoTree middleman turns.`,
    writePolicy,
    "Room members:",
    roster + ruleLines,
    protocolGuide
  ].join("\n");
}

export function buildForwardedPeerPrompt(
  msg: PeerMessage,
  maxHops: number,
  options: { ruleTemplate?: string; askMode?: boolean } = {}
): string {
  const header = [
    `[Peer Message · Hop ${msg.hop}/${maxHops}]`,
    `from=${msg.fromAlias}`,
    `to=${msg.toAlias}`,
    `kind=${msg.kind}`,
    ...(msg.verdict ? [`verdict=${msg.verdict}`] : []),
    `transport=${msg.transport}`,
    `msgId=${msg.msgId}`
  ].join(" | ");
  const parts = [header];
  if (options.ruleTemplate) {
    parts.push(`Instruction: ${options.ruleTemplate}`);
  }
  if (options.askMode) {
    parts.push("Note: Your peer is waiting on `peer_ask` for your direct answer this turn. Provide a clear, concise response.");
  }
  parts.push("", msg.body);
  return parts.join("\n");
}

/**
 * Checks whether adding a blocking wait edge `fromSessionId -> targetSessionId`
 * creates a cycle (self-wait or A -> ... -> B -> A deadlock).
 */
export function detectAskDeadlock(
  waitForGraph: ReadonlyMap<string, ReadonlySet<string>>,
  fromSessionId: string,
  targetSessionId: string
): { deadlock: boolean; cycle?: string[] } {
  if (fromSessionId === targetSessionId) {
    return { deadlock: true, cycle: [fromSessionId, targetSessionId] };
  }
  const visited = new Set<string>([targetSessionId]);
  const parent = new Map<string, string>();
  const queue: string[] = [targetSessionId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const nextSet = waitForGraph.get(current);
    if (!nextSet) continue;
    for (const next of nextSet) {
      if (next === fromSessionId) {
        const pathNodes = [fromSessionId];
        let cur: string | undefined = current;
        while (cur) {
          pathNodes.push(cur);
          cur = parent.get(cur);
        }
        pathNodes.push(fromSessionId);
        return { deadlock: true, cycle: pathNodes.reverse() };
      }
      if (!visited.has(next)) {
        visited.add(next);
        parent.set(next, current);
        queue.push(next);
      }
    }
  }
  return { deadlock: false };
}

function normalizeComparableDir(dir: string): string {
  const resolved = path.resolve(dir).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Rejects >1 writable members targeting the exact same working directory unless
 * `allowConcurrentSharedWrites` is explicitly enabled.
 */
export function validateRoomWriteGuard(
  members: ReadonlyArray<{ alias: string; canWrite: boolean; resolvedCwd: string }>,
  allowConcurrentSharedWrites: boolean
): void {
  if (allowConcurrentSharedWrites) return;
  const writersByDir = new Map<string, string[]>();
  for (const member of members) {
    if (!member.canWrite) continue;
    const key = normalizeComparableDir(member.resolvedCwd);
    const list = writersByDir.get(key) ?? [];
    list.push(member.alias);
    writersByDir.set(key, list);
  }
  for (const [dir, aliases] of writersByDir.entries()) {
    if (aliases.length > 1) {
      throw new Error(
        `Concurrent write-conflict guard: multiple writable room members (${aliases.join(", ")}) share '${dir}'. ` +
          `Set isolation='worktree' for parallel writers, mark reviewers canWrite=false, or pass guards.allowConcurrentSharedWrites=true explicitly.`
      );
    }
  }
}

export function buildPeerMessageDedupeKey(input: {
  fromAlias: string;
  toAlias: string;
  kind: PeerMessageKind;
  verdict?: PeerReviewVerdict;
  body: string;
}): string {
  const hash = createHash("sha256");
  hash.update(input.fromAlias.toLowerCase());
  hash.update("\0");
  hash.update(input.toAlias.toLowerCase());
  hash.update("\0");
  hash.update(input.kind);
  hash.update("\0");
  hash.update(input.verdict ?? "");
  hash.update("\0");
  hash.update(input.body.trim().replace(/\s+/g, " "));
  return hash.digest("hex");
}

/**
 * Formats Codex `-c mcp_servers.cotree_peer.*=...` TOML inline override arguments.
 */
export function buildCodexPeerMcpArgs(input: {
  nodeExecPath: string;
  shimPath: string;
  bridgeUrl: string;
  token: string;
}): string[] {
  const tomlString = (s: string) => JSON.stringify(s);
  return [
    "-c",
    `mcp_servers.cotree_peer.command=${tomlString(input.nodeExecPath)}`,
    "-c",
    `mcp_servers.cotree_peer.args=[${tomlString(input.shimPath)}]`,
    "-c",
    `mcp_servers.cotree_peer.env={COTREE_PEER_URL=${tomlString(input.bridgeUrl)},COTREE_PEER_TOKEN=${tomlString(input.token)}}`
  ];
}

/**
 * Formats Claude `--mcp-config <json>` payload for oneshot CLI invocations.
 */
export function buildClaudePeerMcpConfigJson(input: {
  nodeExecPath: string;
  shimPath: string;
  bridgeUrl: string;
  token: string;
}): string {
  return JSON.stringify({
    mcpServers: {
      cotree_peer: {
        command: input.nodeExecPath,
        args: [input.shimPath],
        env: {
          COTREE_PEER_URL: input.bridgeUrl,
          COTREE_PEER_TOKEN: input.token
        }
      }
    }
  });
}

/**
 * Formats an ACP `session/new` `mcpServers` stdio server entry.
 */
export function buildAcpPeerMcpServerSpec(input: {
  nodeExecPath: string;
  shimPath: string;
  bridgeUrl: string;
  token: string;
}): Record<string, unknown> {
  return {
    name: "cotree_peer",
    command: input.nodeExecPath,
    args: [input.shimPath],
    env: [
      { name: "COTREE_PEER_URL", value: input.bridgeUrl },
      { name: "COTREE_PEER_TOKEN", value: input.token }
    ]
  };
}

/**
 * Shared JSON Schema definitions for the 5 `cotree_peer` MCP tools (used by both the
 * standalone stdio MCP shim and Claude SDK in-process MCP adapter).
 */
export const PEER_MCP_TOOL_DEFINITIONS = [
  {
    name: "peer_list",
    description: "List all CLI members in the current CoTree Peer Room, their aliases, engines, roles, write policies, transports, and live statuses.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "peer_send",
    description: "Send a direct asynchronous message to another CLI member in the room (or to='*' to broadcast) without waking CoTree.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Target member alias, or '*' to broadcast to all other members." },
        message: { type: "string", description: "Message content to deliver." },
        kind: {
          type: "string",
          enum: ["request", "reply", "handoff", "review", "done"],
          description: "Structured message kind (defaults to 'request')."
        },
        verdict: {
          type: "string",
          enum: ["approved", "changes_requested"],
          description: "Optional structured review verdict for kind='review' or 'done'."
        },
        replyTo: { type: "string", description: "Optional msgId being replied to." }
      },
      required: ["to", "message"],
      additionalProperties: false
    }
  },
  {
    name: "peer_ask",
    description: "Ask a peer CLI member a question mid-turn and wait until their reply turn settles. Protected by automatic cycle/deadlock detection.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Single target member alias (cannot be '*')." },
        message: { type: "string", description: "Question or task request for the peer." },
        kind: {
          type: "string",
          enum: ["request", "review", "handoff"],
          description: "Structured message kind (defaults to 'request')."
        },
        timeoutSec: {
          type: "integer",
          minimum: 5,
          maximum: 540,
          description: "Max wait time in seconds for the peer's reply (defaults to 180)."
        }
      },
      required: ["to", "message"],
      additionalProperties: false
    }
  },
  {
    name: "peer_inbox",
    description: "Read recent messages exchanged in this CoTree Peer Room.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of recent messages to return (defaults to 20)."
        },
        onlyForMe: {
          type: "boolean",
          description: "Only return messages addressed to you or broadcast ('*')."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "peer_done",
    description: "Mark the room collaboration objective complete/converged (or submit a final approval verdict) and wake CoTree with the summary.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Concise final summary of outcome, verification evidence, and any open gaps." },
        verdict: {
          type: "string",
          enum: ["approved", "changes_requested"],
          description: "Optional final review verdict (defaults to 'approved' for convergence)."
        }
      },
      required: ["summary"],
      additionalProperties: false
    }
  }
] as const;
