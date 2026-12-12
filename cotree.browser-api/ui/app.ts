/// <reference lib="dom" />
import { createPluginViewClient, applyPluginViewAppearance } from "../../../packages/plugin-sdk/src/ui.js";
import type { PluginJsonValue } from "../../../packages/plugin-sdk/src/index.js";
import {
  API_SCENARIO_PRESETS,
  browserApiAgentPrompt,
  browserApiBatchAgentPrompt
} from "./agent-prompt.js";
import { icon } from "./icons.js";
import {
  buildQueryOverrides,
  buildUrlWithParams,
  extractPathname,
  formatBytes,
  formatDuration,
  formatRelativeTime,
  generateCurlSnippet,
  generateFetchSnippet,
  methodTone,
  newRequestId,
  parseUrlParts,
  REDACTED_MARKER,
  statusTone,
  type QueryParamRow
} from "./snippets.js";
import { createWorkflowPanel } from "./workflows.js";
import "@cotree/plugin-sdk/theme.css";
import "./style.css";

type Entry = {
  id: string;
  name: string;
  description: string;
  method: string;
  origin: string;
  url: string;
  favorite: boolean;
  headers: Record<string, string>;
  body?: unknown;
  contentType?: string;
  status?: number;
  seen: number;
  replayable: boolean;
  updatedAt?: string;
  authentication?: { usesBrowserSession?: boolean; required?: boolean; capturedHeaders?: string[] };
};

type Summary = {
  id: string;
  name: string;
  description?: string;
  method: string;
  origin: string;
  pathname?: string;
  queryKeys?: string[];
  favorite: boolean;
  seen?: number;
  replayable: boolean;
  status?: number;
  contentType?: string;
  updatedAt?: string;
  authRequired?: boolean;
};

type Receipt = {
  operationId?: string;
  ok?: boolean;
  status?: number | null;
  authRequired?: boolean;
  redirectBlocked?: boolean;
  effect?: string;
  truncated?: boolean;
  elapsedMs?: number;
  contentType?: string;
  responseBytes?: number;
  data?: unknown;
  message?: string;
};

const view = createPluginViewClient();
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const field = (id: string) => el<HTMLInputElement>(id);

let entries: Summary[] = [];
let selected: Entry | undefined;
let dirty = false;
let busy = false;
let profile = "managed";
let recording = false;
let ready = false;
let visible = false;
let profiles = ["managed"];
let guidePreference: boolean | undefined;
let lastHandoff = "";
let methodFilter: "ALL" | "GET" | "POST" | "WRITE" = "ALL";
let originFilter = "";
let batchMode = false;
const batchSelected = new Set<string>();
let queryRows: QueryParamRow[] = [];
let queryOverrideDirty = false;
let activeReqTab: "query" | "body" | "headers" = "query";
let lastReceipt: Receipt | undefined;
let showFullReceipt = false;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

function notice(message: string, error = false) {
  const node = el("notice");
  node.textContent = message;
  node.dataset.error = String(error);
}

async function copyClipboard(text: string, successMessage: string) {
  try {
    await navigator.clipboard.writeText(text);
    notice(successMessage);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    try {
      document.execCommand("copy");
      notice(successMessage);
    } catch {
      notice("无法访问剪贴板，请展开下方代码预览手动复制。", true);
    } finally {
      area.remove();
    }
  }
}

async function command<T = unknown>(input: Record<string, unknown>): Promise<T> {
  let result: PluginJsonValue = await view.commands.execute(
    "cotree.browser-api.manage",
    JSON.parse(JSON.stringify({ profile, ...input })) as PluginJsonValue
  );
  for (let i = 0; i < 5; i++) {
    if (!result || typeof result !== "object" || Array.isArray(result) || result.effect !== undefined) break;
    if (result.ok === false && result.output === undefined) {
      const error = result.error;
      throw new Error(
        String(
          error && typeof error === "object" && !Array.isArray(error)
            ? error.message || result.summary || "操作失败"
            : result.summary || "操作失败"
        )
      );
    }
    if (result.output !== undefined) result = result.output;
    else if (result.result !== undefined) result = result.result;
    else break;
  }
  return result as T;
}

function handoffKey() {
  return JSON.stringify([profile, selected?.id, field("objective").value.trim()]);
}

function decorateStaticIcons() {
  el("open-browser").prepend(icon("globe", 13));
  el("help").prepend(icon("help", 13));
  el("dismiss-guide").append(icon("x", 13));
  el("search-icon-slot").append(icon("search", 13));
  el("search-clear").append(icon("x", 12));
  el("refresh").prepend(icon("refresh", 12));
  el("back").prepend(icon("arrowLeft", 13));
  el("copy-curl").prepend(icon("copy", 11));
  el("copy-fetch").prepend(icon("code", 11));
  el("call").prepend(icon("play", 12));
  el("fav-and-call").prepend(icon("star", 12));
  el("agent").prepend(icon("send", 12));
  el("delete").prepend(icon("trash", 12));
  el("empty-icon").append(icon("globe", 18));
  el("guide-open-browser").prepend(icon("globe", 12));
  el("guide-open-workflows").prepend(icon("record", 12));
  el("toggle-batch").prepend(icon("checkSquare", 12));
  el("clear-unfavorited").prepend(icon("trash", 12));
}

function renderPresets(container: HTMLElement, target: HTMLTextAreaElement, onPick?: () => void) {
  container.replaceChildren();
  for (const preset of API_SCENARIO_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "wb-preset-chip";
    btn.append(icon("sparkles", 11), document.createTextNode(preset.label));
    btn.onclick = () => {
      target.value = preset.objective;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.focus();
      onPick?.();
    };
    container.append(btn);
  }
}

function filteredEntries(): Summary[] {
  return entries.filter((entry) => {
    if (originFilter && entry.origin !== originFilter) return false;
    const m = (entry.method || "").toUpperCase();
    if (methodFilter === "GET" && m !== "GET") return false;
    if (methodFilter === "POST" && m !== "POST") return false;
    if (methodFilter === "WRITE" && !["PUT", "PATCH", "DELETE"].includes(m)) return false;
    return true;
  });
}

function updateControls() {
  document
    .querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      "button,input,textarea,select"
    )
    .forEach((control) => {
      if (!control.closest("#workflows")) control.disabled = busy;
    });

  el<HTMLButtonElement>("create-environment").disabled =
    busy || !ready || !field("environment-input").value.trim();

  const reusable = !!selected?.favorite && selected.replayable && !dirty;
  const canQuickFavCall = !!selected && !selected.favorite && selected.replayable && !dirty;
  el<HTMLButtonElement>("call").disabled = busy || !reusable;
  el("fav-and-call").hidden = !canQuickFavCall;
  el<HTMLButtonElement>("fav-and-call").disabled = busy || !canQuickFavCall;
  el("quick-favorite-btn").hidden = !canQuickFavCall;
  el<HTMLButtonElement>("quick-favorite-btn").disabled = busy || !canQuickFavCall;
  el("reset-overrides").hidden = !queryOverrideDirty;
  el("override-badge").hidden = !queryOverrideDirty;

  el<HTMLButtonElement>("agent").disabled =
    busy || !reusable || !field("objective").value.trim() || lastHandoff === handoffKey();
  el<HTMLButtonElement>("save").disabled = busy || !dirty;

  field("recording").checked = recording;
  el("recording-label").textContent = !ready ? "连接中…" : recording ? "正在自动记录" : "已暂停记录";
  field("recording").disabled = busy || !ready;

  const hasUnfavorited = entries.some((item) => !item.favorite);
  el<HTMLButtonElement>("clear-unfavorited").disabled = busy || !ready || !hasUnfavorited;
  el<HTMLButtonElement>("toggle-batch").disabled = busy || !ready || entries.length === 0;
  el("search-clear").hidden = !field("search").value;

  // Body disabled hint for GET / HEAD
  const bodySupported = !selected || !["GET", "HEAD"].includes(selected.method.toUpperCase());
  el<HTMLTextAreaElement>("body").disabled = busy || !bodySupported;
  el<HTMLButtonElement>("format-body").disabled = busy || !bodySupported;
  el("body-hint").textContent = bodySupported
    ? "JSON / 表单请求体；认证字段请保留 [REDACTED]。"
    : `${selected?.method} 请求不支持请求体，请在「Query 参数」中调整参数。`;

  const reason = !selected?.replayable
    ? "该请求仅可查看（上传或二进制接口暂不能直接复用）。"
    : selected.authentication?.required
      ? "检测到登录态已失效（401/403），请先在内置浏览器重新登录并触发一次请求。"
      : dirty
        ? "有未保存的修改，请先点击「保存定义」。"
        : !selected.favorite
          ? "勾选收藏并保存（或点击「收藏并试发」），即可直接调试或交给 Agent。"
          : queryOverrideDirty
            ? "已启用临时 Query 参数覆写：点击「调用已保存接口」将用当前参数试发，不改已保存定义。"
            : "已可复用 · 浏览器会自动附带当前登录态 Cookie 与私有认证头。";
  el("request-note").textContent = reason;

  el("agent-note").textContent =
    lastHandoff === handoffKey()
      ? "已填入对话草稿。请检查并发送，Agent 才会执行。"
      : "填入接口引用和任务目标，保留原草稿；由你确认后发送。";

  updateBatchBar();
}

function updateBatchBar() {
  el("batch-bar").hidden = !batchMode;
  el("toggle-batch").setAttribute("aria-pressed", String(batchMode));
  if (!batchMode) return;
  const visibleEntries = filteredEntries();
  const visibleIds = new Set(visibleEntries.map((item) => item.id));
  for (const id of [...batchSelected]) {
    if (!visibleIds.has(id)) batchSelected.delete(id);
  }
  const picked = visibleEntries.filter((item) => batchSelected.has(item.id));
  const favReusableCount = picked.filter((item) => item.favorite && item.replayable).length;
  el("batch-summary").textContent = `已选 ${picked.length} 个接口${picked.length ? `（${favReusableCount} 个可复用）` : ""}`;
  el<HTMLButtonElement>("batch-favorite").disabled = busy || !picked.some((item) => !item.favorite);
  el<HTMLButtonElement>("batch-delete").disabled = busy || picked.length === 0;
  el<HTMLButtonElement>("batch-handoff-toggle").disabled = busy || picked.length === 0;
  el<HTMLButtonElement>("batch-send-agent").disabled =
    busy || favReusableCount === 0 || !field("batch-objective").value.trim();
}

async function run(action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  updateControls();
  try {
    await action();
  } catch (error) {
    notice(error instanceof Error ? error.message : String(error), true);
  } finally {
    busy = false;
    updateControls();
  }
}

function setGuide(open: boolean) {
  el("guide").hidden = !open;
  el("help").setAttribute("aria-expanded", String(open));
  el("guide-step-1").classList.toggle("done", entries.length > 0);
  el("guide-step-2").classList.toggle("done", entries.some((item) => item.favorite));
}

function setReqTab(tab: "query" | "body" | "headers") {
  activeReqTab = tab;
  document.querySelectorAll<HTMLButtonElement>("[data-req-tab]").forEach((btn) => {
    const active = btn.dataset.reqTab === tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  el("req-pane-query").hidden = tab !== "query";
  el("req-pane-body").hidden = tab !== "body";
  el("req-pane-headers").hidden = tab !== "headers";
}

function showDirectory() {
  document.body.classList.remove("detail-mode");
  selected = undefined;
  dirty = false;
  queryOverrideDirty = false;
  lastHandoff = "";
  lastReceipt = undefined;
  el("editor").hidden = true;
  el("directory").hidden = false;
  field("objective").value = "";
  el("snippet-preview").hidden = true;
  updateControls();
}

function renderQueryEditor() {
  const container = el("query-rows");
  container.replaceChildren();
  const activeCount = queryRows.filter((row) => row.enabled && row.key.trim()).length;
  el("query-count").textContent = String(activeCount);
  if (!queryRows.length) {
    const empty = document.createElement("div");
    empty.className = "wb-kv-empty";
    empty.textContent = "该接口暂无 Query 参数，点右上角「+ 参数」可添加临时试发参数。";
    container.append(empty);
    return;
  }
  queryRows.forEach((row, index) => {
    const line = document.createElement("div");
    line.className = "wb-kv-row";

    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = row.enabled;
    enabled.disabled = row.sensitive;
    enabled.setAttribute("aria-label", `启用参数 ${row.key || index + 1}`);
    enabled.onchange = () => {
      row.enabled = enabled.checked;
      queryOverrideDirty = true;
      updateControls();
    };

    const keyInput = document.createElement("input");
    keyInput.className = "wb-input";
    keyInput.placeholder = "参数名";
    keyInput.value = row.key;
    keyInput.readOnly = row.sensitive;
    keyInput.setAttribute("aria-label", `参数名 ${index + 1}`);
    keyInput.oninput = () => {
      row.key = keyInput.value;
      queryOverrideDirty = true;
      el("query-count").textContent = String(queryRows.filter((item) => item.enabled && item.key.trim()).length);
      updateControls();
    };

    const valInput = document.createElement("input");
    valInput.className = "wb-input wb-kv-val";
    valInput.placeholder = row.sensitive ? REDACTED_MARKER : "参数值";
    valInput.value = row.value;
    valInput.readOnly = row.sensitive;
    valInput.setAttribute("aria-label", `参数值 ${row.key || index + 1}`);
    valInput.oninput = () => {
      row.value = valInput.value;
      queryOverrideDirty = true;
      updateControls();
    };

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "wb-icon-btn";
    remove.title = row.sensitive ? "认证参数由浏览器保管" : "移除参数";
    remove.setAttribute("aria-label", row.sensitive ? "已受保护参数" : `移除参数 ${row.key || index + 1}`);
    remove.disabled = row.sensitive;
    remove.append(icon(row.sensitive ? "lock" : "x", 12));
    remove.onclick = () => {
      queryRows.splice(index, 1);
      queryOverrideDirty = true;
      renderQueryEditor();
      updateControls();
    };

    line.append(enabled, keyInput, valInput, remove);
    container.append(line);
  });
}

function renderReceipt(receipt: Receipt | undefined) {
  lastReceipt = receipt;
  const statusEl = el("resp-status");
  const timeEl = el("resp-time");
  const sizeEl = el("resp-size");
  const truncEl = el("resp-truncated");
  const toggleEl = el("resp-view-toggle");
  const copyEl = el("copy-response");

  if (!receipt) {
    statusEl.textContent = "未调用";
    statusEl.dataset.tone = "muted";
    timeEl.hidden = true;
    sizeEl.hidden = true;
    truncEl.hidden = true;
    toggleEl.hidden = true;
    copyEl.hidden = true;
    el("result").textContent = "尚未调用接口。";
    return;
  }

  if (receipt.authRequired) {
    statusEl.textContent = `HTTP ${receipt.status ?? 401} · 需重新登录`;
    statusEl.dataset.tone = "warn";
  } else if (receipt.redirectBlocked) {
    statusEl.textContent = "已拦截跳转";
    statusEl.dataset.tone = "warn";
  } else if (receipt.effect === "unknown") {
    statusEl.textContent = "结果待确认";
    statusEl.dataset.tone = "err";
  } else if (typeof receipt.status === "number") {
    statusEl.textContent = `HTTP ${receipt.status}${receipt.ok ? " OK" : ""}`;
    statusEl.dataset.tone = statusTone(receipt.status);
  } else {
    statusEl.textContent = receipt.ok ? "调用完成" : "调用失败";
    statusEl.dataset.tone = receipt.ok ? "ok" : "err";
  }

  const duration = formatDuration(receipt.elapsedMs);
  timeEl.hidden = !duration;
  timeEl.textContent = duration;

  const size = formatBytes(receipt.responseBytes);
  sizeEl.hidden = !size;
  sizeEl.textContent = size;

  truncEl.hidden = !receipt.truncated;
  toggleEl.hidden = receipt.data === undefined;
  toggleEl.textContent = showFullReceipt ? "仅看响应数据" : "完整回执";
  copyEl.hidden = false;

  const displayPayload =
    !showFullReceipt && receipt.data !== undefined ? receipt.data : receipt;
  el("result").textContent =
    typeof displayPayload === "string"
      ? displayPayload
      : JSON.stringify(displayPayload, null, 2);
}

function choose(entry: Entry) {
  document.body.classList.add("detail-mode");
  const changed = selected?.id !== entry.id;
  selected = entry;
  dirty = false;
  queryOverrideDirty = false;
  el("directory").hidden = true;
  el("editor").hidden = false;

  for (const key of ["name", "description", "url"] as const) field(key).value = entry[key] || "";
  field("headers").value = JSON.stringify(entry.headers || {}, null, 2);
  field("body").value = entry.body === undefined ? "" : JSON.stringify(entry.body, null, 2);
  field("favorite").checked = entry.favorite;
  el("body-error").hidden = true;

  const methodBadge = el("method");
  methodBadge.textContent = entry.method;
  methodBadge.dataset.method = methodTone(entry.method);

  const parsed = parseUrlParts(entry.url);
  el("detail-path").textContent = parsed.pathname || entry.url;
  el("detail-path").title = entry.url;
  el("origin").textContent = entry.origin;
  el("seen").textContent = `记录 ${entry.seen} 次`;

  const authPill = el("auth-pill");
  const capturedCount = entry.authentication?.capturedHeaders?.length ?? 0;
  if (entry.authentication?.required) {
    authPill.textContent = "登录已失效 · 需重登";
    authPill.dataset.tone = "warn";
  } else {
    authPill.textContent = capturedCount
      ? `浏览器登录态 + ${capturedCount} 私有头`
      : "浏览器登录态";
    authPill.dataset.tone = "ok";
  }

  queryRows = parsed.params.map((row) => ({ ...row }));
  renderQueryEditor();
  el("headers-count").textContent = String(Object.keys(entry.headers || {}).length);
  el("headers-auth-note").textContent = capturedCount
    ? `已捕获 ${capturedCount} 个私有认证头（显示为 ${REDACTED_MARKER}），由浏览器自动保管与刷新，请勿覆盖占位符。`
    : `认证字段显示为 ${REDACTED_MARKER}，请保留占位符。`;

  if (changed) {
    field("objective").value = "";
    lastHandoff = "";
    showFullReceipt = false;
    el<HTMLDetailsElement>("advanced").open = false;
    el("snippet-preview").hidden = true;
    renderReceipt(undefined);
    setReqTab(
      !["GET", "HEAD"].includes(entry.method.toUpperCase()) && entry.body !== undefined
        ? "body"
        : "query"
    );
  }
  updateControls();
}

function renderOriginFilter() {
  const select = el<HTMLSelectElement>("origin-filter");
  const origins = [...new Set(entries.map((item) => item.origin).filter(Boolean))].sort();
  if (origins.length < 2) {
    originFilter = "";
    select.hidden = true;
    return;
  }
  select.hidden = false;
  if (originFilter && !origins.includes(originFilter)) originFilter = "";
  select.replaceChildren(
    Object.assign(document.createElement("option"), { value: "", textContent: `全部站点 (${origins.length})` }),
    ...origins.map((origin) => {
      const option = document.createElement("option");
      option.value = origin;
      try {
        option.textContent = new URL(origin).host;
      } catch {
        option.textContent = origin;
      }
      return option;
    })
  );
  select.value = originFilter;
}

function renderList() {
  renderOriginFilter();
  const shown = filteredEntries();
  el("list").replaceChildren();
  el("tab-api-count").textContent = String(entries.length);
  el("count").textContent =
    shown.length === entries.length ? `${entries.length} 个` : `${shown.length} / ${entries.length} 个`;
  el("empty").hidden = shown.length > 0;
  el("welcome").hidden = shown.length === 0;

  const filtered =
    !!field("search").value.trim() ||
    field("favorites").checked ||
    methodFilter !== "ALL" ||
    !!originFilter;

  el("empty-title").textContent = filtered
    ? "没有符合筛选条件的接口"
    : recording
      ? "还没有记录到接口"
      : "自动记录已暂停";
  el("empty-note").textContent = filtered
    ? "尝试清空搜索词、切换请求方法或取消“只看收藏”。"
    : recording
      ? "在内置浏览器操作网站后返回此面板即可看到抓包记录。查询、筛选或翻页更容易触发接口请求。"
      : "打开上方自动记录开关，再操作网站。已有接口和登录态会保留。";

  const emptyPrimary = el<HTMLButtonElement>("empty-primary");
  const emptySecondary = el<HTMLButtonElement>("empty-secondary");
  if (filtered) {
    emptyPrimary.textContent = "重置所有筛选";
    emptyPrimary.onclick = () => {
      field("search").value = "";
      field("favorites").checked = false;
      methodFilter = "ALL";
      originFilter = "";
      syncMethodPills();
      void run(refresh);
    };
    emptySecondary.hidden = true;
  } else if (!recording) {
    emptyPrimary.textContent = "开启自动记录";
    emptyPrimary.onclick = () => {
      field("recording").checked = true;
      field("recording").dispatchEvent(new Event("change", { bubbles: true }));
    };
    emptySecondary.hidden = false;
    emptySecondary.textContent = "打开浏览器";
    emptySecondary.onclick = () => el("open-browser").click();
  } else {
    emptyPrimary.textContent = "打开浏览器去抓包";
    emptyPrimary.onclick = () => el("open-browser").click();
    emptySecondary.hidden = false;
    emptySecondary.textContent = "去录制操作流程";
    emptySecondary.onclick = () => el("show-workflows").click();
  }

  setGuide(guidePreference ?? (entries.length === 0 && !filtered));

  for (const entry of shown) {
    const row = document.createElement("div");
    row.className = "wb-entry-row";
    row.setAttribute("role", "listitem");

    if (batchMode) {
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.className = "wb-entry-check";
      cb.checked = batchSelected.has(entry.id);
      cb.setAttribute("aria-label", `选择接口 ${entry.name}`);
      cb.onchange = () => {
        if (cb.checked) batchSelected.add(entry.id);
        else batchSelected.delete(entry.id);
        updateBatchBar();
      };
      row.append(cb);
    }

    // Main row button MUST stay the first <button> inside each #list row
    // so keyboard navigation and existing smoke tests open the editor directly.
    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "entry";

    const topLine = document.createElement("div");
    topLine.className = "wb-entry-top";

    const mBadge = document.createElement("span");
    mBadge.className = "wb-method-badge";
    mBadge.dataset.method = methodTone(entry.method);
    mBadge.textContent = entry.method;

    const nameEl = document.createElement("span");
    nameEl.className = "wb-entry-name";
    nameEl.textContent = entry.name;
    nameEl.title = entry.description ? `${entry.name}\n${entry.description}` : entry.name;

    topLine.append(mBadge, nameEl);

    if (entry.authRequired) {
      const authWarn = document.createElement("span");
      authWarn.className = "wb-status-pill";
      authWarn.dataset.tone = "warn";
      authWarn.textContent = "需重登";
      topLine.append(authWarn);
    } else if (typeof entry.status === "number") {
      const st = document.createElement("span");
      st.className = "wb-status-pill tabular-nums";
      st.dataset.tone = statusTone(entry.status);
      st.textContent = String(entry.status);
      topLine.append(st);
    }

    const subLine = document.createElement("div");
    subLine.className = "wb-entry-sub";

    const pathEl = document.createElement("span");
    pathEl.className = "wb-entry-path wb-mono";
    let host = entry.origin;
    try {
      host = new URL(entry.origin).host;
    } catch {
      // Keep origin string
    }
    const pathText = entry.pathname || extractPathname("", entry.name);
    pathEl.textContent = pathText && pathText !== entry.name ? `${host}${pathText}` : entry.origin;
    pathEl.title = `${entry.origin}${pathText || ""}`;

    const metaParts: string[] = [];
    if (entry.seen && entry.seen > 1) metaParts.push(`×${entry.seen}`);
    const rel = formatRelativeTime(entry.updatedAt);
    if (rel) metaParts.push(rel);
    if (!entry.replayable) metaParts.push("仅查看");

    const metaEl = document.createElement("span");
    metaEl.className = "wb-entry-meta tabular-nums";
    metaEl.textContent = metaParts.join(" · ");

    subLine.append(pathEl, ...(metaParts.length ? [metaEl] : []));
    mainBtn.append(topLine, subLine);
    mainBtn.onclick = () =>
      void run(async () => {
        choose(await command<Entry>({ action: "get", id: entry.id }));
        notice("");
      });

    const actions = document.createElement("div");
    actions.className = "wb-entry-actions";

    const starBtn = document.createElement("button");
    starBtn.type = "button";
    starBtn.className = "wb-icon-btn wb-star-btn";
    starBtn.dataset.starred = String(entry.favorite);
    starBtn.title = entry.favorite ? "取消收藏" : "一键星标收藏，允许试发与 Agent 复用";
    starBtn.setAttribute("aria-label", entry.favorite ? `取消收藏 ${entry.name}` : `收藏 ${entry.name}`);
    starBtn.append(icon(entry.favorite ? "starFilled" : "star", 13));
    starBtn.onclick = (event) => {
      event.stopPropagation();
      void run(async () => {
        await command({ action: "update", id: entry.id, patch: { favorite: !entry.favorite } });
        await refresh();
        notice(entry.favorite ? `已取消收藏「${entry.name}」。` : `已收藏「${entry.name}」，现在可直接试发或交给 Agent。`);
      });
    };

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "wb-icon-btn";
    copyBtn.title = "复制脱敏 cURL";
    copyBtn.setAttribute("aria-label", `复制 ${entry.name} 的 cURL`);
    copyBtn.append(icon("copy", 12));
    copyBtn.onclick = (event) => {
      event.stopPropagation();
      void run(async () => {
        const full = await command<Entry>({ action: "get", id: entry.id });
        await copyClipboard(generateCurlSnippet(full), `已复制「${full.name}」的脱敏 cURL。`);
      });
    };

    actions.append(starBtn, copyBtn);
    row.append(mainBtn, actions);
    el("list").append(row);
  }
  updateBatchBar();
}

function syncMethodPills() {
  document.querySelectorAll<HTMLButtonElement>("[data-method-filter]").forEach((btn) => {
    const active = btn.dataset.methodFilter === methodFilter;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}

async function refresh() {
  const status = await command<{
    recording: boolean;
    persistent: boolean;
    storageError?: string;
    profiles: string[];
  }>({ action: "status" });
  recording = status.recording;
  ready = true;
  profiles = [...new Set(["managed", ...(status.profiles || []), profile])];
  renderEnvironments();
  el("storage").textContent = status.persistent ? "跨工作目录共享 · 加密保存" : "仅当前运行保存";
  if (status.storageError) notice(status.storageError, true);
  const list = await command<{ entries: Summary[] }>({
    action: "list",
    search: field("search").value,
    favoritesOnly: field("favorites").checked
  });
  entries = list.entries || [];
  renderList();
}

function environmentLabel(value: string) {
  return value === "managed" ? "默认浏览器" : value;
}

function renderEnvironments() {
  el("environment-name").textContent = environmentLabel(profile);
  const envCaption = el("environment");
  envCaption.hidden = profile === "managed";
  envCaption.textContent = profile === "managed" ? "" : "独立账号环境";
  const select = el<HTMLSelectElement>("profile");
  select.replaceChildren(
    ...profiles.map((value) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = environmentLabel(value);
      return option;
    })
  );
  select.value = profile;
}

async function openEnvironment(next: string) {
  if (dirty && !confirm("当前修改尚未保存，切换浏览器环境？")) {
    renderEnvironments();
    return;
  }
  // Commit the selection only after the owning Desktop has opened that session.
  // A failed host action keeps the previous environment and its API records.
  try {
    await view.commands.execute("cotree.browser-api.browser", { profile: next });
  } catch (error) {
    renderEnvironments();
    throw error;
  }
  profile = next;
  profiles = [...new Set([...profiles, next])];
  renderEnvironments();
  entries = [];
  batchSelected.clear();
  showDirectory();
  renderList();
  await refresh();
  notice(`已打开${environmentLabel(profile)}。请在该浏览器登录并操作网站，再返回查看接口。`);
}

function switchTab(mode: "apis" | "workflows") {
  const isWf = mode === "workflows";
  document.body.classList.toggle("workflow-mode", isWf);
  el("api-sections").hidden = isWf;
  el("show-workflows").setAttribute("aria-pressed", String(isWf));
  el("show-workflows").setAttribute("aria-selected", String(isWf));
  el("show-apis").setAttribute("aria-pressed", String(!isWf));
  el("show-apis").setAttribute("aria-selected", String(!isWf));
  void workflows.show(isWf);
}

async function executeSelectedCall() {
  if (!selected || dirty || !selected.favorite || !selected.replayable) return;
  if (
    !["GET", "HEAD"].includes(selected.method.toUpperCase()) &&
    !confirm(`执行 ${selected.method} ${selected.name}？这可能修改网站数据。`)
  ) {
    return;
  }
  const overrides = buildQueryOverrides(selected.url, queryRows);
  const payload: Record<string, unknown> = {
    action: "call",
    id: selected.id,
    operationId: newRequestId(),
    ...(overrides ? { query: overrides } : {})
  };
  const result = await command<Receipt>(payload);
  showFullReceipt = false;
  renderReceipt(result);
  notice(
    result.authRequired
      ? "登录已失效，请在内置浏览器重新登录后再使用。"
      : result.redirectBlocked
        ? "已阻止接口跳转，请在浏览器检查登录或目标地址。"
        : result.effect === "unknown"
          ? "请求结果未知，请先核对网站状态，不要重复提交。"
          : result.ok
            ? `接口调用完成（HTTP ${result.status ?? 200}${result.elapsedMs !== undefined ? ` · ${formatDuration(result.elapsedMs)}` : ""}）。`
            : `接口返回 HTTP ${result.status}。`,
    !result.ok
  );
}

// --- Event Bindings ---
decorateStaticIcons();
renderPresets(el("api-presets"), el<HTMLTextAreaElement>("objective"));
renderPresets(el("batch-presets"), el<HTMLTextAreaElement>("batch-objective"), () => updateBatchBar());

el("env-pill").onclick = () => {
  if (workflows.isShown()) switchTab("apis");
  if (selected) showDirectory();
  const details = el<HTMLDetailsElement>("environments");
  details.open = !details.open;
  if (details.open) details.scrollIntoView({ block: "nearest" });
};

el("refresh").onclick = () =>
  void run(async () => {
    notice("");
    await refresh();
  });

el("help").onclick = () => {
  if (workflows.isShown()) {
    switchTab("apis");
    guidePreference = true;
    setGuide(true);
    return;
  }
  if (selected && dirty && !confirm("当前修改尚未保存，返回使用指南？")) return;
  const fromDetail = !!selected;
  showDirectory();
  guidePreference = fromDetail || el("guide").hidden;
  setGuide(guidePreference);
};

el("dismiss-guide").onclick = () => {
  guidePreference = false;
  setGuide(false);
};

el("guide-open-browser").onclick = () => el("open-browser").click();
el("guide-open-workflows").onclick = () => switchTab("workflows");

el("back").onclick = () => {
  if (dirty && !confirm("当前修改尚未保存，返回目录？")) return;
  showDirectory();
  notice("");
};

el("open-browser").onclick = () =>
  void run(async () => {
    await view.commands.execute("cotree.browser-api.browser", { profile });
  });

field("search").oninput = () => {
  el("search-clear").hidden = !field("search").value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void run(refresh), 220);
};
field("search").onchange = () => {
  clearTimeout(searchTimer);
  void run(refresh);
};
el("search-clear").onclick = () => {
  field("search").value = "";
  el("search-clear").hidden = true;
  void run(refresh);
};

field("favorites").onchange = () => void run(refresh);

document.querySelectorAll<HTMLButtonElement>("[data-method-filter]").forEach((btn) => {
  btn.onclick = () => {
    methodFilter = (btn.dataset.methodFilter as typeof methodFilter) || "ALL";
    syncMethodPills();
    renderList();
  };
});

el<HTMLSelectElement>("origin-filter").onchange = () => {
  originFilter = el<HTMLSelectElement>("origin-filter").value;
  renderList();
};

el("toggle-batch").onclick = () => {
  batchMode = !batchMode;
  if (!batchMode) {
    batchSelected.clear();
    el("batch-handoff-panel").hidden = true;
  }
  renderList();
  updateControls();
};

el("clear-unfavorited").onclick = () =>
  void run(async () => {
    const unfavorited = entries.filter((item) => !item.favorite);
    if (!unfavorited.length) return;
    if (!confirm(`清理当前环境下 ${unfavorited.length} 个未收藏的接口记录？已收藏接口和登录态不受影响。`)) return;
    try {
      const res = await command<{ cleared: number }>({ action: "clear" });
      notice(`已清理 ${res.cleared} 个未收藏接口。`);
    } catch {
      // Fallback for older host runtimes without the atomic clear action
      let removed = 0;
      for (const item of unfavorited.slice(0, 20)) {
        await command({ action: "delete", id: item.id });
        removed++;
      }
      notice(`已清理 ${removed} 个未收藏接口。`);
    }
    batchSelected.clear();
    await refresh();
  });

el("batch-select-all").onclick = () => {
  const shown = filteredEntries();
  const allPicked = shown.length > 0 && shown.every((item) => batchSelected.has(item.id));
  if (allPicked) batchSelected.clear();
  else shown.forEach((item) => batchSelected.add(item.id));
  renderList();
};

el("batch-favorite").onclick = () =>
  void run(async () => {
    const targets = filteredEntries().filter((item) => batchSelected.has(item.id) && !item.favorite).slice(0, 20);
    if (!targets.length) return;
    for (const item of targets) {
      await command({ action: "update", id: item.id, patch: { favorite: true } });
    }
    await refresh();
    notice(`已批量收藏 ${targets.length} 个接口。`);
  });

el("batch-delete").onclick = () =>
  void run(async () => {
    const targets = filteredEntries().filter((item) => batchSelected.has(item.id)).slice(0, 20);
    if (!targets.length) return;
    if (!confirm(`删除选中的 ${targets.length} 个接口记录？浏览器登录态不受影响。`)) return;
    for (const item of targets) {
      await command({ action: "delete", id: item.id });
      batchSelected.delete(item.id);
    }
    await refresh();
    notice(`已删除 ${targets.length} 个接口。`);
  });

el("batch-handoff-toggle").onclick = () => {
  const panel = el("batch-handoff-panel");
  panel.hidden = !panel.hidden;
  if (!panel.hidden && !field("batch-objective").value.trim()) {
    field("batch-objective").value = API_SCENARIO_PRESETS[0]!.objective;
  }
  updateBatchBar();
};

field("batch-objective").oninput = () => updateBatchBar();

el("batch-send-agent").onclick = () =>
  void run(async () => {
    const picked = filteredEntries().filter(
      (item) => batchSelected.has(item.id) && item.favorite && item.replayable
    );
    if (!picked.length) throw new Error("请先将选中接口加入收藏（仅已收藏且可复用接口可交给 Agent）。");
    const text = browserApiBatchAgentPrompt(
      profile,
      picked.map((item) => ({ id: item.id, name: item.name, method: item.method })),
      field("batch-objective").value
    );
    await view.commands.execute("cotree.browser-api.agent", { text });
    notice(`已将 ${picked.length} 个接口引用和任务目标填入当前对话草稿，请检查后发送。`);
  });

el<HTMLSelectElement>("profile").onchange = () =>
  void run(async () => {
    const next = el<HTMLSelectElement>("profile").value;
    if (!profiles.includes(next)) {
      renderEnvironments();
      throw new Error("请选择已有浏览器环境。");
    }
    await openEnvironment(next);
  });

field("environment-input").oninput = updateControls;

el("create-environment").onclick = () =>
  void run(async () => {
    const next = field("environment-input").value.trim();
    if (
      !next ||
      next.length > 64 ||
      /[\u0000-\u001f\u007f]/.test(next) ||
      ["__proto__", "constructor", "prototype"].includes(next)
    ) {
      throw new Error("请输入 1–64 个字符的环境名称。");
    }
    if (profiles.includes(next)) throw new Error("该环境已存在，请从上方列表选择。");
    await openEnvironment(next);
    field("environment-input").value = "";
    el<HTMLDetailsElement>("new-environment").open = false;
  });

field("recording").onchange = () => {
  const next = field("recording").checked;
  void run(async () => {
    const result = await command<{ recording: boolean }>({ action: "configure", recording: next });
    recording = result.recording;
    renderList();
    notice(recording ? "已开启自动记录。操作网站后，回到此面板即可看到新抓包接口。" : "已暂停记录，已有接口仍可使用。");
  });
};

// Detail View Controls
document.querySelectorAll<HTMLButtonElement>("[data-req-tab]").forEach((btn) => {
  btn.onclick = () => setReqTab((btn.dataset.reqTab as typeof activeReqTab) || "query");
});

el("add-query-param").onclick = () => {
  queryRows.push({ key: "", value: "", sensitive: false, enabled: true });
  queryOverrideDirty = true;
  renderQueryEditor();
  updateControls();
};

el("sync-query-url").onclick = () => {
  if (!selected) return;
  try {
    field("url").value = buildUrlWithParams(field("url").value || selected.url, queryRows);
    dirty = true;
    queryOverrideDirty = false;
    lastHandoff = "";
    updateControls();
    notice("已将当前 Query 参数写入请求地址，点击「保存定义」即可持久化。");
  } catch (error) {
    notice(error instanceof Error ? error.message : "请求地址格式无效。", true);
  }
};

el("reset-overrides").onclick = () => {
  if (!selected) return;
  queryRows = parseUrlParts(selected.url).params.map((row) => ({ ...row }));
  queryOverrideDirty = false;
  renderQueryEditor();
  updateControls();
  notice("已恢复为接口保存的默认参数。");
};

el("format-body").onclick = () => {
  const raw = field("body").value.trim();
  if (!raw) return;
  try {
    field("body").value = JSON.stringify(JSON.parse(raw), null, 2);
    el("body-error").hidden = true;
  } catch (error) {
    el("body-error").hidden = false;
    el("body-error").textContent = `JSON 格式错误：${error instanceof Error ? error.message : String(error)}`;
  }
};

for (const id of ["name", "description", "url", "headers", "body", "favorite"]) {
  field(id).oninput = () => {
    dirty = true;
    lastHandoff = "";
    if (id === "url") {
      const parsed = parseUrlParts(field("url").value);
      if (parsed.valid) {
        queryRows = parsed.params.map((row) => ({ ...row }));
        queryOverrideDirty = false;
        renderQueryEditor();
      }
    }
    if (id === "body") el("body-error").hidden = true;
    updateControls();
  };
}
field("objective").oninput = updateControls;

el("save").onclick = () =>
  void run(async () => {
    if (!selected) return;
    let parsedHeaders: Record<string, string>;
    try {
      parsedHeaders = JSON.parse(field("headers").value || "{}");
    } catch {
      setReqTab("headers");
      throw new Error("请求头不是有效的 JSON 格式。");
    }
    let parsedBody: unknown = undefined;
    const rawBody = field("body").value.trim();
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        setReqTab("body");
        el("body-error").hidden = false;
        el("body-error").textContent = "请求体不是有效的 JSON 格式。";
        throw new Error("请求体不是有效的 JSON 格式。");
      }
    }
    const patch = {
      name: field("name").value,
      description: field("description").value,
      url: field("url").value,
      headers: parsedHeaders,
      ...(rawBody ? { body: parsedBody } : {}),
      favorite: field("favorite").checked
    };
    choose(await command<Entry>({ action: "update", id: selected.id, patch }));
    await refresh();
    notice("接口定义已保存，所有工作目录均可使用。");
  });

el("quick-favorite-btn").onclick = () =>
  void run(async () => {
    if (!selected || dirty) return;
    const savedOverrides = queryOverrideDirty ? queryRows.map((row) => ({ ...row })) : undefined;
    choose(await command<Entry>({ action: "update", id: selected.id, patch: { favorite: true } }));
    if (savedOverrides) {
      queryRows = savedOverrides;
      queryOverrideDirty = true;
      renderQueryEditor();
    }
    await refresh();
    notice("已收藏此接口，现在可以直接试发或交给 Agent。");
  });

el("fav-and-call").onclick = () =>
  void run(async () => {
    if (!selected || dirty || !selected.replayable) return;
    const savedOverrides = queryOverrideDirty ? queryRows.map((row) => ({ ...row })) : undefined;
    choose(await command<Entry>({ action: "update", id: selected.id, patch: { favorite: true } }));
    if (savedOverrides) {
      queryRows = savedOverrides;
      queryOverrideDirty = true;
      renderQueryEditor();
    }
    await refresh();
    await executeSelectedCall();
  });

el("call").onclick = () => void run(executeSelectedCall);

el("resp-view-toggle").onclick = () => {
  showFullReceipt = !showFullReceipt;
  renderReceipt(lastReceipt);
};

el("copy-response").onclick = () => {
  const text = el("result").textContent || "";
  if (text) void copyClipboard(text, "已复制接口返回结果。");
};

function currentSnippetSource(): Entry | undefined {
  if (!selected) return undefined;
  let effectiveUrl = selected.url;
  try {
    if (queryOverrideDirty) effectiveUrl = buildUrlWithParams(selected.url, queryRows);
  } catch {
    // Keep saved url
  }
  return { ...selected, url: effectiveUrl };
}

el("copy-curl").onclick = () => {
  const src = currentSnippetSource();
  if (src) void copyClipboard(generateCurlSnippet(src), "已复制脱敏 cURL 命令。");
};

el("copy-fetch").onclick = () => {
  const src = currentSnippetSource();
  if (src) void copyClipboard(generateFetchSnippet(src), "已复制脱敏 fetch 代码。");
};

el("preview-curl").onclick = () => {
  const src = currentSnippetSource();
  if (!src) return;
  el("snippet-preview").textContent = generateCurlSnippet(src);
  el("snippet-preview").hidden = false;
};

el("preview-fetch").onclick = () => {
  const src = currentSnippetSource();
  if (!src) return;
  el("snippet-preview").textContent = generateFetchSnippet(src);
  el("snippet-preview").hidden = false;
};

el("agent").onclick = () =>
  void run(async () => {
    if (!selected || dirty || !selected.favorite || !selected.replayable) return;
    const text = browserApiAgentPrompt(profile, selected.id, field("objective").value);
    await view.commands.execute("cotree.browser-api.agent", { text });
    lastHandoff = handoffKey();
    notice("已填入当前对话草稿，请检查任务目标后发送。");
  });

el("delete").onclick = () =>
  void run(async () => {
    if (!selected || !confirm(`删除接口“${selected.name}”？浏览器登录态不受影响。`)) return;
    await command({ action: "delete", id: selected.id });
    showDirectory();
    await refresh();
    notice("接口已删除。");
  });

function contextChanged(context: Parameters<typeof applyPluginViewAppearance>[0]) {
  applyPluginViewAppearance(context);
  const returning = context.visible && !visible;
  visible = context.visible;
  workflows.setHostVisible(context.visible);
  workflows.setHandoffSupported(
    context.hostActions?.version === 1 && context.hostActions.kinds.includes("composer.attach")
  );
  if (returning && ready && !busy && !workflows.isShown()) void run(refresh);
  if (returning) workflows.refreshOnReturn();
}

const workflows = createWorkflowPanel({
  root: el("workflows"),
  command,
  notice,
  host: async <T>(id: string, input?: Record<string, unknown>) =>
    (await view.commands.execute(id, input as PluginJsonValue)) as T,
  onBadgeChange(info) {
    const badge = el("tab-wf-badge");
    if (!info.text) {
      badge.hidden = true;
      badge.textContent = "";
      badge.dataset.live = "false";
    } else {
      badge.hidden = false;
      badge.textContent = info.text;
      badge.dataset.live = String(Boolean(info.live));
    }
  }
});

el("show-workflows").onclick = () => switchTab("workflows");
el("show-apis").onclick = () => switchTab("apis");

void view.context.get().then(contextChanged).catch(() => {});
const unsubscribe = view.context.subscribe(contextChanged);
window.addEventListener("unload", unsubscribe, { once: true });
void run(refresh);
