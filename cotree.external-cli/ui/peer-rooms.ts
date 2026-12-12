/// <reference lib="dom" />
import type { PeerMessage, PeerRoomStatus, PeerRoomSummary } from "../src/shared.js";
import { createProviderIcon, createUiIcon, setIconAndText, setOnlyIcon } from "./icons.js";

export function roomStatusDisplay(status: PeerRoomStatus): { label: string; tone: "run" | "warn" | "ok" | "err" | "idle" } {
  switch (status) {
    case "active":
      return { label: "协作中", tone: "run" };
    case "paused":
      return { label: "已暂停", tone: "warn" };
    case "converged":
      return { label: "已收敛", tone: "ok" };
    case "tripped":
      return { label: "已熔断", tone: "err" };
    case "closed":
    default:
      return { label: "已关闭", tone: "idle" };
  }
}

export function peerTransportLabel(transport: string): string {
  switch (transport) {
    case "mcp":
      return "MCP";
    case "workflow":
      return "Workflow";
    case "human":
      return "人工";
    case "envelope":
    default:
      return "信封";
  }
}

export function peerKindLabel(kind: string, verdict?: string): string {
  const base =
    kind === "review"
      ? "审查"
      : kind === "reply"
        ? "回复"
        : kind === "handoff"
          ? "交棒"
          : kind === "done"
            ? "完成"
            : "请求";
  if (verdict === "approved") return `${base} · 通过`;
  if (verdict === "changes_requested") return `${base} · 需修改`;
  return base;
}

export type RoomStripCallbacks = {
  onSelectSession: (cliSessionId: string) => void;
  onPause: (roomId: string) => void;
  onResume: (roomId: string) => void;
  onOpenFeed: (roomId: string) => void;
  onClose: (roomId: string, stopMembers: boolean) => void;
};

export function renderPeerRoomsStrip(
  container: HTMLElement,
  rooms: readonly PeerRoomSummary[],
  callbacks: RoomStripCallbacks,
  options: { compact?: boolean; activeSessionId?: string } = {}
): void {
  const visible = rooms.filter((r) => r.status !== "closed");
  container.replaceChildren();
  container.hidden = visible.length === 0;
  if (visible.length === 0) return;

  const heading = document.createElement("div");
  heading.className = "rooms-strip-head cli-row cli-between";
  const left = document.createElement("span");
  left.className = "cli-row rooms-strip-title";
  left.append(createUiIcon("arrowLeftRight", 12), document.createTextNode(`自治协作房间 (${visible.length})`));
  heading.append(left);
  container.append(heading);

  for (const room of visible) {
    const card = document.createElement("div");
    card.className = `room-card status-${room.status}${options.compact ? " compact" : ""}`;
    card.dataset.roomId = room.roomId;

    const top = document.createElement("div");
    top.className = "cli-row cli-between room-card-top";
    const titleWrap = document.createElement("div");
    titleWrap.className = "cli-row room-card-title-wrap";
    const titleEl = document.createElement("span");
    titleEl.className = "room-card-title";
    titleEl.textContent = room.title;
    titleEl.title = `${room.title} (${room.roomId} · mode=${room.mode}${room.preset ? ` · ${room.preset}` : ""})`;
    const st = roomStatusDisplay(room.status);
    const pill = document.createElement("span");
    pill.className = `cli-pill ${st.tone} room-pill`;
    pill.textContent = st.label;
    titleWrap.append(titleEl, pill);

    const hopBadge = document.createElement("span");
    hopBadge.className = "room-hop-badge tabular-nums";
    hopBadge.textContent = `Hop ${room.hops}/${room.maxHops}`;
    top.append(titleWrap, hopBadge);

    const membersRow = document.createElement("div");
    membersRow.className = "room-members-row";
    for (const m of room.members) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `room-member-chip${options.activeSessionId === m.cliSessionId ? " active" : ""}`;
      chip.title = [
        `${m.alias} (${m.engine}${m.role ? ` · ${m.role}` : ""})`,
        `传输: ${peerTransportLabel(m.transport)}${m.transportReason ? ` — ${m.transportReason}` : ""}`,
        `写入: ${m.canWrite ? "可写" : "只读"} · 隔离: ${m.isolation === "worktree" ? "Worktree" : "共享"}`,
        m.worktreePath ? `目录: ${m.worktreePath}` : ""
      ]
        .filter(Boolean)
        .join("\n");
      const dot = document.createElement("span");
      const dotTone =
        m.status === "running" || m.status === "starting"
          ? "run"
          : m.status === "needs_intervention"
            ? "warn"
            : m.status === "failed"
              ? "err"
              : m.status === "idle"
                ? "ok"
                : "idle";
      dot.className = `status-dot ${dotTone}`;
      const label = document.createElement("span");
      label.textContent = m.alias;
      const tr = document.createElement("span");
      tr.className = "room-member-transport";
      tr.textContent = m.transport === "mcp" ? "MCP" : "信封";
      chip.append(dot, createProviderIcon(m.engine, 11), label, tr);
      chip.addEventListener("click", () => callbacks.onSelectSession(m.cliSessionId));
      membersRow.append(chip);
    }

    const actions = document.createElement("div");
    actions.className = "cli-row cli-between room-card-actions";
    const meta = document.createElement("span");
    meta.className = "cli-muted room-card-meta";
    meta.textContent = room.statusReason
      ? room.statusReason
      : `${room.messageCount} 条互传${room.pendingAskCount > 0 ? ` · ${room.pendingAskCount} 等待回复` : ""}`;
    meta.title = room.statusReason ?? "";

    const btns = document.createElement("div");
    btns.className = "cli-row room-btn-group";

    if (room.status === "active") {
      const pauseBtn = document.createElement("button");
      pauseBtn.type = "button";
      pauseBtn.className = "mini-link-btn";
      pauseBtn.title = "暂停自动转发";
      setIconAndText(pauseBtn, "pause", "暂停", 11);
      pauseBtn.addEventListener("click", () => callbacks.onPause(room.roomId));
      btns.append(pauseBtn);
    } else if (room.status === "paused") {
      const resumeBtn = document.createElement("button");
      resumeBtn.type = "button";
      resumeBtn.className = "mini-link-btn";
      resumeBtn.title = "恢复自动转发";
      setIconAndText(resumeBtn, "play", "恢复", 11);
      resumeBtn.addEventListener("click", () => callbacks.onResume(room.roomId));
      btns.append(resumeBtn);
    }

    const feedBtn = document.createElement("button");
    feedBtn.type = "button";
    feedBtn.className = "mini-link-btn";
    feedBtn.title = "查看跨会话消息流";
    setIconAndText(feedBtn, "messageSquare", "消息流", 11);
    feedBtn.addEventListener("click", () => callbacks.onOpenFeed(room.roomId));
    btns.append(feedBtn);

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "mini-link-btn danger-link-btn";
    stopBtn.title = "停止全部成员并关闭协作房间";
    setOnlyIcon(stopBtn, "stopCircle", 12);
    stopBtn.setAttribute("aria-label", "停止并关闭房间");
    stopBtn.addEventListener("click", () => callbacks.onClose(room.roomId, true));
    btns.append(stopBtn);

    actions.append(meta, btns);
    card.append(top, membersRow, actions);
    container.append(card);
  }
}

export function renderPeerRoomFeed(
  container: HTMLElement,
  room: PeerRoomSummary,
  ledger: readonly PeerMessage[],
  onSelectSession: (cliSessionId: string) => void
): void {
  container.replaceChildren();
  if (ledger.length === 0) {
    const empty = document.createElement("p");
    empty.className = "cli-muted";
    empty.textContent = "该协作房间尚未产生跨会话消息。";
    container.append(empty);
    return;
  }

  for (const msg of ledger) {
    const item = document.createElement("article");
    item.className = `peer-feed-item kind-${msg.kind}${msg.verdict ? ` verdict-${msg.verdict}` : ""}`;

    const head = document.createElement("div");
    head.className = "cli-row cli-between peer-feed-head";

    const route = document.createElement("div");
    route.className = "cli-row peer-feed-route";
    route.append(createUiIcon("arrowLeftRight", 12));
    const strong = document.createElement("strong");
    strong.textContent = `${msg.fromAlias} → ${msg.toAlias}`;
    const kindBadge = document.createElement("span");
    kindBadge.className = `cli-pill ${msg.verdict === "approved" || msg.kind === "done" ? "ok" : msg.verdict === "changes_requested" ? "warn" : "idle"}`;
    kindBadge.textContent = peerKindLabel(msg.kind, msg.verdict);
    const trBadge = document.createElement("span");
    trBadge.className = "room-hop-badge";
    trBadge.textContent = `${peerTransportLabel(msg.transport)} · Hop ${msg.hop}/${room.maxHops}`;
    route.append(strong, kindBadge, trBadge);

    const right = document.createElement("div");
    right.className = "cli-row";
    const time = document.createElement("span");
    time.className = "cli-muted tabular-nums";
    const dt = new Date(msg.createdAt);
    time.textContent = Number.isNaN(dt.getTime())
      ? ""
      : `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}:${String(dt.getSeconds()).padStart(2, "0")}`;
    right.append(time);
    if (msg.fromSessionId) {
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "mini-link-btn";
      jump.textContent = `看 ${msg.fromAlias}`;
      jump.addEventListener("click", () => onSelectSession(msg.fromSessionId!));
      right.append(jump);
    }
    head.append(route, right);

    const body = document.createElement("pre");
    body.className = "cli-pre compact peer-feed-body";
    body.textContent = msg.body;

    item.append(head, body);
    container.append(item);
  }
}
