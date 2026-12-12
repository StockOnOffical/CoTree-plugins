/// <reference lib="dom" />
import {
  applyPluginViewAppearance,
  createPluginViewClient,
  type PluginJsonValue,
  type PluginViewClient,
  type PluginViewContext
} from "@cotree/plugin-sdk";
import "@cotree/plugin-sdk/theme.css";
import "./style.css";
import type {
  ArticleStatus,
  AuditFinding,
  AuditSeverity,
  AuditSummary,
  CwvSnapshotRow,
  IndexingReceipt,
  PublishReceipt,
  SeoDirectoryName,
  SeoSettings,
  SiteStackProfile,
  WorkbenchArticleItem,
  WorkbenchSnapshot
} from "../src/types.js";

export type WorkbenchTabId = "overview" | "articles" | "ledger" | "settings";

export type SeoWorkbenchHandle = {
  refresh: () => Promise<void>;
  getActiveTab: () => WorkbenchTabId;
  setActiveTab: (tab: WorkbenchTabId) => void;
  dispose: () => void;
};

type PillTone = "danger" | "warn" | "info" | "ok" | "muted" | "accent";
type ArticleFilterId =
  | "all"
  | "pending_review"
  | "approved"
  | "scheduled"
  | "publish_unconfirmed"
  | "published_group"
  | "needs_refresh";
type LedgerSubFilter = "all" | "publish" | "indexing";

type SettingsFormDraft = {
  seoDir: SeoDirectoryName;
  siteId: string;
  primaryDomain: string;
  defaultLocale: string;
  timezone: string;
  maxPostsPerDay: string;
  maxKeywordDensityPct: string;
  blockerKeywordDensityPct: string;
  similarityBlockerThreshold: string;
  approvalWindowHours: string;
  dryRunDefault: boolean;
};

type ScheduledRow = {
  articleId: string;
  title: string;
  publishAt: string;
  timezone: string;
  adapterId: string;
  automationJobId: string;
  status: ArticleStatus;
};

const SVG_NS = "http://www.w3.org/2000/svg";
const STORAGE_ACTIVE_TAB_KEY = "seo.workbench.activeTab";

const CMD_WORKBENCH_SNAPSHOT = "cotree.seo.workbench-snapshot";
const CMD_INSERT_PROMPT = "cotree.seo.insert-prompt";
const CMD_OPEN_FILE = "cotree.seo.open-file";
const CMD_OPEN_AUTOMATION_SETTINGS = "cotree.seo.open-automation-settings";

const DEFAULT_SETTINGS_FALLBACK: SeoSettings = {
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

const ARTICLE_STATUS_META: Record<ArticleStatus, { label: string; tone: PillTone }> = {
  idea: { label: "选题", tone: "muted" },
  briefed: { label: "已定纲", tone: "info" },
  drafting: { label: "撰稿中", tone: "info" },
  lint_failed: { label: "质检未过", tone: "danger" },
  pending_review: { label: "待审核", tone: "warn" },
  changes_requested: { label: "待修改", tone: "warn" },
  approved: { label: "已批准", tone: "ok" },
  scheduled: { label: "已排期", tone: "info" },
  publishing: { label: "发布中", tone: "info" },
  publish_unconfirmed: { label: "发布未确认", tone: "danger" },
  published_pending_verify: { label: "待线上核对", tone: "warn" },
  published: { label: "已发布", tone: "ok" },
  indexing_submitted: { label: "已提交索引", tone: "ok" },
  needs_refresh: { label: "待刷新", tone: "warn" },
  archived: { label: "已归档", tone: "muted" }
};

const PUBLISH_RECEIPT_STATUS_META: Record<PublishReceipt["status"], { label: string; tone: PillTone }> = {
  dispatch_intent: { label: "派发意图", tone: "muted" },
  handoff_ready: { label: "待交接", tone: "info" },
  published_pending_verify: { label: "待线上核对", tone: "warn" },
  published: { label: "已发布", tone: "ok" },
  publish_failed: { label: "发布失败", tone: "danger" },
  publish_unconfirmed: { label: "发布未确认", tone: "danger" },
  reconciled_to_approved: { label: "已对账回退", tone: "info" }
};

const INDEXING_STATUS_META: Record<IndexingReceipt["status"], { label: string; tone: PillTone }> = {
  accepted: { label: "已受理", tone: "ok" },
  accepted_pending_verification: { label: "已受理待核验", tone: "info" },
  handoff_ready: { label: "待交接", tone: "info" },
  rejected: { label: "已拒绝", tone: "danger" },
  rate_limited: { label: "触发限流", tone: "warn" },
  unconfirmed: { label: "未确认", tone: "danger" },
  dry_run: { label: "演练", tone: "muted" }
};

const INDEXING_CHANNEL_LABEL: Record<IndexingReceipt["channel"], string> = {
  indexnow: "IndexNow",
  gsc_sitemap: "GSC Sitemap",
  gsc_inspect: "GSC URL 检查",
  google_indexing: "Google Indexing API",
  baidu_handoff: "百度交接",
  baidu_recorded: "百度回执"
};

const SSR_META: Record<SiteStackProfile["ssrCapability"], { label: string; tone: PillTone }> = {
  ssr: { label: "SSR", tone: "ok" },
  ssg: { label: "SSG", tone: "ok" },
  hybrid: { label: "Hybrid", tone: "ok" },
  server_templates: { label: "服务端模板", tone: "info" },
  csr_only: { label: "CSR 仅客户端", tone: "danger" },
  unclassified: { label: "待确认", tone: "warn" }
};

const SEVERITY_TONE: Record<AuditSeverity, PillTone> = {
  P0: "danger",
  P1: "warn",
  P2: "info",
  P3: "muted"
};

const SEVERITY_ORDER: Record<AuditSeverity, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3
};

export function unwrapCommandResult<T>(raw: PluginJsonValue): T {
  let current: PluginJsonValue = raw;
  for (let depth = 0; depth < 6; depth += 1) {
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      break;
    }
    const record = current as Record<string, PluginJsonValue>;
    if (record.ok === false) {
      const err = record.error;
      const errMessage =
        err && typeof err === "object" && !Array.isArray(err) && typeof err.message === "string" && err.message.trim()
          ? err.message.trim()
          : typeof record.summary === "string" && record.summary.trim()
            ? record.summary.trim()
            : "命令执行失败，请检查工作区状态或权限。";
      throw new Error(errMessage);
    }
    if (record.disposition === "tool_result") {
      if (record.result !== undefined) {
        current = record.result;
        continue;
      }
      if (record.status === "error") {
        const message =
          typeof record.message === "string" && record.message.trim()
            ? record.message.trim()
            : "工具命令执行返回错误状态。";
        throw new Error(message);
      }
      break;
    }
    if (record.output !== undefined) {
      current = record.output;
      continue;
    }
    if (record.result !== undefined) {
      current = record.result;
      continue;
    }
    break;
  }
  return current as unknown as T;
}

type IconName =
  | "refresh"
  | "alert"
  | "search"
  | "file"
  | "send"
  | "spark"
  | "clock"
  | "settings"
  | "chart"
  | "copy"
  | "check"
  | "book"
  | "shield"
  | "close";

function createIcon(name: IconName, size = 14): SVGSVGElement {
  const svg = svgNode("svg", {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 1.5,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true"
  });
  svg.setAttribute("class", "seo-icon");

  switch (name) {
    case "refresh":
      svg.append(
        svgNode("path", { d: "M13.5 8a5.5 5.5 0 1 1-1.35-3.6" }),
        svgNode("polyline", { points: "13.5 2.5 13.5 5.5 10.5 5.5" })
      );
      break;
    case "alert":
      svg.append(
        svgNode("path", { d: "M8 2.2 14.2 13H1.8L8 2.2Z" }),
        svgNode("line", { x1: 8, y1: 6.2, x2: 8, y2: 9.5 }),
        svgNode("circle", { cx: 8, cy: 11.4, r: 0.6, fill: "currentColor" })
      );
      break;
    case "search":
      svg.append(
        svgNode("circle", { cx: 7.2, cy: 7.2, r: 4.5 }),
        svgNode("line", { x1: 10.6, y1: 10.6, x2: 14, y2: 14 })
      );
      break;
    case "file":
      svg.append(
        svgNode("path", { d: "M4 2h5.2L12.5 5.3V14H4V2Z" }),
        svgNode("polyline", { points: "9 2 9 5.5 12.5 5.5" })
      );
      break;
    case "send":
      svg.append(
        svgNode("path", { d: "M14 2 7.2 8.8" }),
        svgNode("path", { d: "M14 2 9.5 14 7.2 8.8 2 6.5 14 2Z" })
      );
      break;
    case "spark":
      svg.append(svgNode("path", { d: "M8 1.8 9.6 6.4 14.2 8 9.6 9.6 8 14.2 6.4 9.6 1.8 8 6.4 6.4 8 1.8Z" }));
      break;
    case "clock":
      svg.append(
        svgNode("circle", { cx: 8, cy: 8, r: 5.8 }),
        svgNode("polyline", { points: "8 4.8 8 8.2 10.5 9.6" })
      );
      break;
    case "settings":
      svg.append(
        svgNode("circle", { cx: 8, cy: 8, r: 2.4 }),
        svgNode("path", {
          d: "M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1"
        })
      );
      break;
    case "chart":
      svg.append(
        svgNode("line", { x1: 2.5, y1: 13.5, x2: 13.5, y2: 13.5 }),
        svgNode("rect", { x: 3.5, y: 8.5, width: 2.2, height: 5 }),
        svgNode("rect", { x: 7, y: 5.5, width: 2.2, height: 8 }),
        svgNode("rect", { x: 10.5, y: 3, width: 2.2, height: 10.5 })
      );
      break;
    case "copy":
      svg.append(
        svgNode("rect", { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.2 }),
        svgNode("path", { d: "M10.5 5.5V3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" })
      );
      break;
    case "check":
      svg.append(svgNode("polyline", { points: "3 8.5 6.4 11.8 13 4.5" }));
      break;
    case "book":
      svg.append(
        svgNode("path", { d: "M3 3h4.5a2 2 0 0 1 2 2v8.5a1.5 1.5 0 0 0-1.5-1.5H3V3Z" }),
        svgNode("path", { d: "M13 3H8.5a2 2 0 0 0-2 2v8.5a1.5 1.5 0 0 1 1.5-1.5H13V3Z" })
      );
      break;
    case "shield":
      svg.append(svgNode("path", { d: "M8 2 13 4v4c0 3.1-2.1 5.3-5 6.2-2.9-.9-5-3.1-5-6.2V4l5-2Z" }));
      break;
    case "close":
      svg.append(
        svgNode("line", { x1: 4, y1: 4, x2: 12, y2: 12 }),
        svgNode("line", { x1: 12, y1: 4, x2: 4, y2: 12 })
      );
      break;
  }

  return svg;
}

function svgNode<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {}
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createPill(label: string, tone: PillTone = "muted", title?: string): HTMLSpanElement {
  const pill = el("span", "seo-pill seo-num", label);
  pill.dataset.tone = tone;
  if (title) pill.title = title;
  return pill;
}

function createButton(
  label: string,
  options: {
    variant?: "primary" | "secondary" | "ghost" | "danger";
    size?: "md" | "sm" | "xs";
    icon?: IconName;
    disabled?: boolean;
    title?: string;
    onClick?: () => void;
  } = {}
): HTMLButtonElement {
  const button = el("button", "seo-btn");
  button.type = "button";
  if (options.variant && options.variant !== "secondary") {
    button.dataset.variant = options.variant;
  }
  if (options.size && options.size !== "sm") {
    button.dataset.size = options.size;
  }
  if (options.disabled) button.disabled = true;
  if (options.title) button.title = options.title;
  if (options.icon) {
    button.append(createIcon(options.icon, options.size === "xs" ? 12 : 13));
  }
  button.append(document.createTextNode(label));
  if (options.onClick) {
    button.addEventListener("click", options.onClick);
  }
  return button;
}

export function mountSeoWorkbench(root: HTMLElement, client: PluginViewClient): SeoWorkbenchHandle {
  let disposed = false;
  let refreshSeq = 0;
  let userSwitchedTab = false;
  let lastVisible = true;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  const state: {
    activeTab: WorkbenchTabId;
    loading: boolean;
    error: string | null;
    snapshot: WorkbenchSnapshot | null;
    articleFilter: ArticleFilterId;
    articleSearch: string;
    selectedArticleId: string | null;
    ledgerFilter: LedgerSubFilter;
    toast: { message: string; tone: PillTone } | null;
    settingsLoaded: boolean;
    settingsLoading: boolean;
    settingsSaving: boolean;
    settingsRevision: string | null;
    settingsUnavailableReason: string | null;
    settingsConflictNotice: string | null;
    settingsValidationError: string | null;
    settingsDraft: SettingsFormDraft;
  } = {
    activeTab: "overview",
    loading: false,
    error: null,
    snapshot: null,
    articleFilter: "all",
    articleSearch: "",
    selectedArticleId: null,
    ledgerFilter: "all",
    toast: null,
    settingsLoaded: false,
    settingsLoading: false,
    settingsSaving: false,
    settingsRevision: null,
    settingsUnavailableReason: null,
    settingsConflictNotice: null,
    settingsValidationError: null,
    settingsDraft: settingsToFormDraft(DEFAULT_SETTINGS_FALLBACK)
  };

  // Persistent top-level shell nodes
  const shell = el("div", "seo-shell");
  const header = el("header", "seo-header");
  const headerTop = el("div", "seo-header-top");
  const brandGroup = el("div", "seo-brand-group");
  const titleEl = el("h1", "seo-title", "SEO 工作台");
  const siteBadgeSlot = el("div", "seo-site-badge");
  brandGroup.append(titleEl, siteBadgeSlot);

  const headerActions = el("div", "seo-header-actions");
  const refreshBtn = createButton("刷新", {
    icon: "refresh",
    title: "重新读取工作区 SEO 快照",
    onClick: () => void refresh()
  });
  const newAuditBtn = createButton("新建审计", {
    variant: "primary",
    icon: "spark",
    title: "在 CoTree 会话输入框中插入全量技术 SEO 审计指令",
    onClick: () =>
      void insertPrompt(
        "请对当前网站执行完整的技术 SEO 审计：先确认或识别站点档案（PluginCoTreeSeoDetectSite），再运行静态代码审计（PluginCoTreeSeoAuditStatic），如存在可访问页面请补充运行态 DOM 审计（PluginCoTreeSeoAuditRuntime），最后按 P0-P3 优先级汇总可执行修复方案。",
        "已将「新建审计」提示词填入 CoTree 会话输入框，请确认后发送。"
      )
  });
  const weeklyReportBtn = createButton("生成周报", {
    icon: "file",
    title: "在 CoTree 会话输入框中插入 SEO 周报生成指令",
    onClick: () =>
      void insertPrompt(
        "请汇总当前工作区的 SEO 审计结果、CWV 指标、文章审核与发布回执、索引提交及关键词与内链状态，生成一份结构化的 SEO 运维周报并保存到 reports/ 目录。",
        "已将「生成周报」提示词填入 CoTree 会话输入框，请确认后发送。"
      )
  });
  headerActions.append(refreshBtn, newAuditBtn, weeklyReportBtn);
  headerTop.append(brandGroup, headerActions);

  const alertStripSlot = el("div");
  alertStripSlot.hidden = true;

  const tabsNav = el("nav", "seo-tabs");
  tabsNav.setAttribute("role", "tablist");
  tabsNav.setAttribute("aria-label", "SEO 工作台导航");

  const loadingLine = el("div", "seo-loading-line");
  loadingLine.dataset.loading = "false";

  header.append(headerTop, alertStripSlot, tabsNav, loadingLine);

  const toastBar = el("div", "seo-toast");
  toastBar.setAttribute("role", "status");
  toastBar.setAttribute("aria-live", "polite");
  toastBar.hidden = true;

  const main = el("main", "seo-main");
  const container = el("div", "seo-container");
  main.append(container);

  shell.append(header, toastBar, main);
  root.replaceChildren(shell);

  // Build static tab buttons once and update their active states & badges on render
  const tabDefs: Array<{ id: WorkbenchTabId; label: string }> = [
    { id: "overview", label: "站点健康总览" },
    { id: "articles", label: "内容日历与审核台" },
    { id: "ledger", label: "发布与索引账本" },
    { id: "settings", label: "定时与配置" }
  ];

  const tabButtons = new Map<WorkbenchTabId, { button: HTMLButtonElement; badge: HTMLSpanElement }>();
  for (const def of tabDefs) {
    const btn = el("button", "seo-tab");
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.dataset.tabId = def.id;
    btn.setAttribute("aria-selected", String(def.id === state.activeTab));

    const labelSpan = el("span", "", def.label);
    const badge = el("span", "seo-tab-badge", "0");
    badge.hidden = true;
    btn.append(labelSpan, badge);
    btn.addEventListener("click", () => setActiveTab(def.id));

    tabsNav.append(btn);
    tabButtons.set(def.id, { button: btn, badge });
  }

  function showToast(message: string, tone: PillTone = "info", autoClearMs = 6000) {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = undefined;
    }
    state.toast = { message, tone };
    renderToast();
    if (autoClearMs > 0) {
      toastTimer = setTimeout(() => {
        if (disposed) return;
        state.toast = null;
        renderToast();
      }, autoClearMs);
    }
  }

  function renderToast() {
    if (!state.toast) {
      toastBar.hidden = true;
      toastBar.replaceChildren();
      return;
    }
    toastBar.hidden = false;
    toastBar.dataset.tone = state.toast.tone;
    const msg = el("span", "", state.toast.message);
    const dismiss = createButton("关闭", {
      variant: "ghost",
      size: "xs",
      icon: "close",
      onClick: () => {
        state.toast = null;
        renderToast();
      }
    });
    toastBar.replaceChildren(msg, dismiss);
  }

  async function insertPrompt(text: string, feedback = "已插入提示词到 CoTree 会话输入框，请检查后发送。") {
    try {
      await client.commands.execute(CMD_INSERT_PROMPT, { text });
      showToast(feedback, "ok");
    } catch (error) {
      showToast(`无法插入会话提示词：${formatError(error)}`, "danger", 9000);
    }
  }

  async function openFile(filePath: string, line?: number) {
    try {
      const payload: Record<string, PluginJsonValue> = { path: filePath };
      if (typeof line === "number" && Number.isInteger(line) && line > 0) {
        payload.line = line;
      }
      await client.commands.execute(CMD_OPEN_FILE, payload);
      showToast(`已在右侧面板打开文件：${filePath}${line ? `:${line}` : ""}`, "info", 4000);
    } catch (error) {
      showToast(`无法打开文件 ${filePath}：${formatError(error)}`, "danger", 9000);
    }
  }

  async function openAutomationSettings() {
    try {
      await client.commands.execute(CMD_OPEN_AUTOMATION_SETTINGS, {});
      showToast("已打开 CoTree 原生定时任务面板。", "info", 4000);
    } catch (error) {
      showToast(`无法打开 CoTree 定时任务面板：${formatError(error)}`, "danger", 9000);
    }
  }

  async function copyText(text: string, label: string) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        showToast(`已复制${label}。`, "ok", 3500);
        return;
      }
    } catch {
      // Fallback below
    }
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
      showToast(`已复制${label}。`, "ok", 3500);
    } catch {
      showToast(`剪贴板不可用，请手动复制${label}。`, "warn", 5000);
    }
  }

  function syncSelectedArticle() {
    const articles = state.snapshot?.articles ?? [];
    if (articles.length === 0) {
      state.selectedArticleId = null;
      return;
    }
    if (state.selectedArticleId && articles.some((item) => item.articleId === state.selectedArticleId)) {
      return;
    }
    state.selectedArticleId = articles[0]!.articleId;
  }

  async function loadWorkspaceSettings(overwriteDraft: boolean): Promise<void> {
    if (disposed) return;
    if (!client.settings || typeof client.settings.read !== "function") {
      state.settingsLoaded = true;
      state.settingsUnavailableReason = "当前宿主未提供 Bridge v2 工作区设置客户端，配置表单以只读模式展示。";
      if (overwriteDraft && state.snapshot?.settings) {
        state.settingsDraft = settingsToFormDraft(state.snapshot.settings);
      }
      return;
    }

    state.settingsLoading = true;
    try {
      const snap = await client.settings.read("workspace");
      if (disposed) return;
      state.settingsLoaded = true;
      state.settingsRevision = typeof snap.revision === "string" ? snap.revision : null;
      state.settingsUnavailableReason = null;
      if (overwriteDraft || !state.settingsConflictNotice) {
        const merged = mergeSettingsValues(state.snapshot?.settings ?? DEFAULT_SETTINGS_FALLBACK, snap.values);
        state.settingsDraft = settingsToFormDraft(merged);
      }
    } catch (error) {
      if (disposed) return;
      state.settingsLoaded = true;
      state.settingsRevision = null;
      state.settingsUnavailableReason = `无法读取工作区配置（${formatError(error)}）。当前以只读模式展示有效配置。`;
      if (overwriteDraft && state.snapshot?.settings) {
        state.settingsDraft = settingsToFormDraft(state.snapshot.settings);
      }
    } finally {
      state.settingsLoading = false;
    }
  }

  async function refresh(): Promise<void> {
    if (disposed) return;
    const seq = ++refreshSeq;
    state.loading = true;
    state.error = null;
    renderHeaderState();
    try {
      const raw = await client.commands.execute(CMD_WORKBENCH_SNAPSHOT, {});
      if (disposed || seq !== refreshSeq) return;
      const unwrapped = unwrapCommandResult<WorkbenchSnapshot>(raw);
      state.snapshot = normalizeSnapshot(unwrapped);
      syncSelectedArticle();
      if (!state.settingsLoaded || state.activeTab === "settings") {
        await loadWorkspaceSettings(!state.settingsConflictNotice && !state.settingsLoaded);
      }
    } catch (error) {
      if (disposed || seq !== refreshSeq) return;
      const message = formatError(error);
      state.error = message;
      showToast(`刷新 SEO 快照失败：${message}`, "danger", 9000);
    } finally {
      if (!disposed && seq === refreshSeq) {
        state.loading = false;
        render();
      }
    }
  }

  function setActiveTab(tab: WorkbenchTabId) {
    if (disposed) return;
    userSwitchedTab = true;
    state.activeTab = tab;
    renderTabs();
    renderMainContent();
    try {
      void Promise.resolve(client.storage?.set(STORAGE_ACTIVE_TAB_KEY, tab)).catch(() => {});
    } catch {
      // Ignore storage unavailability
    }
    if (tab === "settings" && !state.settingsLoaded && !state.settingsLoading) {
      void loadWorkspaceSettings(true).then(() => {
        if (!disposed && state.activeTab === "settings") {
          renderMainContent();
        }
      });
    }
  }

  function getActiveTab(): WorkbenchTabId {
    return state.activeTab;
  }

  function renderHeaderState() {
    loadingLine.dataset.loading = String(state.loading);
    refreshBtn.disabled = state.loading;

    const snap = state.snapshot;
    siteBadgeSlot.replaceChildren();
    if (!snap) {
      siteBadgeSlot.append(el("span", "seo-muted", state.loading ? "正在加载工作区快照…" : "等待快照"));
    } else if (!snap.siteProfile) {
      siteBadgeSlot.append(el("span", "seo-muted", `未识别站点档案 (${snap.seoDir})`));
    } else {
      const profile = snap.siteProfile;
      const domainLabel = formatDomainLabel(profile.primaryDomain) || profile.siteId;
      siteBadgeSlot.append(
        el("span", "seo-site-domain", domainLabel),
        el("span", "seo-site-sep", "·"),
        el("span", "", profile.stack.framework || "未命名框架")
      );
      const ssr = SSR_META[profile.stack.ssrCapability] ?? SSR_META.unclassified;
      siteBadgeSlot.append(createPill(ssr.label, ssr.tone, `渲染能力: ${profile.stack.ssrCapability}`));
    }
  }

  function renderAlertStrip() {
    const unconfirmed = state.snapshot?.unconfirmedPublishes ?? [];
    if (unconfirmed.length === 0) {
      alertStripSlot.hidden = true;
      alertStripSlot.replaceChildren();
      return;
    }

    alertStripSlot.hidden = false;
    const strip = el("div", "seo-alert-strip");
    strip.setAttribute("role", "alert");

    const mainPart = el("div", "seo-alert-main");
    const iconWrap = el("span", "seo-alert-icon");
    iconWrap.append(createIcon("alert", 16));

    const first = unconfirmed[0]!;
    const copy = el("div", "seo-alert-copy");
    copy.append(
      el("strong", "", `存在 ${unconfirmed.length} 条发布未确认（publish_unconfirmed）记录，禁止盲目重试`),
      el(
        "span",
        "",
        `首条待对账：${first.title}（${first.articleId}${first.releaseId ? ` · release=${first.releaseId}` : ""}）。${first.remoteProbeHint}`
      )
    );
    mainPart.append(iconWrap, copy);

    const actions = el("div", "seo-alert-actions");
    actions.append(
      createButton("查看对账详情", {
        size: "xs",
        onClick: () => setActiveTab("ledger")
      }),
      createButton("在会话中发起发布对账", {
        variant: "danger",
        size: "xs",
        icon: "send",
        onClick: () => void insertPrompt(buildReconcilePrompt(first), "已插入发布对账提示词到会话输入框。")
      })
    );

    strip.append(mainPart, actions);
    alertStripSlot.replaceChildren(strip);
  }

  function renderTabs() {
    const snap = state.snapshot;
    const p0Count =
      (snap?.latestStaticAudit?.counts?.P0 ?? 0) + (snap?.latestRuntimeAudit?.counts?.P0 ?? 0);
    const p1Count =
      (snap?.latestStaticAudit?.counts?.P1 ?? 0) + (snap?.latestRuntimeAudit?.counts?.P1 ?? 0);
    const criticalCount = p0Count + p1Count;
    const pendingReviewCount = (snap?.articles ?? []).filter((a) => a.status === "pending_review").length;
    const unconfirmedCount = snap?.unconfirmedPublishes?.length ?? 0;
    const scheduledCount = collectScheduledRows(snap).length;

    const badgeInfo: Record<WorkbenchTabId, { count: number; tone: PillTone }> = {
      overview: { count: criticalCount, tone: p0Count > 0 ? "danger" : p1Count > 0 ? "warn" : "muted" },
      articles: { count: pendingReviewCount, tone: pendingReviewCount > 0 ? "warn" : "muted" },
      ledger: { count: unconfirmedCount, tone: unconfirmedCount > 0 ? "danger" : "muted" },
      settings: { count: scheduledCount, tone: scheduledCount > 0 ? "info" : "muted" }
    };

    for (const [id, refs] of tabButtons.entries()) {
      const selected = id === state.activeTab;
      refs.button.setAttribute("aria-selected", String(selected));
      const info = badgeInfo[id];
      if (info.count > 0) {
        refs.badge.hidden = false;
        refs.badge.textContent = String(info.count);
        refs.badge.dataset.tone = info.tone;
      } else {
        refs.badge.hidden = true;
      }
    }
  }

  function renderMainContent() {
    container.replaceChildren();

    if (state.error && !state.snapshot) {
      const empty = buildEmptyState({
        icon: "alert",
        title: "无法加载 SEO 工作台快照",
        description: state.error,
        primaryAction: createButton("重试加载", {
          variant: "primary",
          icon: "refresh",
          onClick: () => void refresh()
        })
      });
      container.append(empty);
      return;
    }

    if (!state.snapshot) {
      const loadingEmpty = buildEmptyState({
        icon: "refresh",
        title: "正在读取工作区 SEO 状态…",
        description: "正在汇总站点档案、审计摘要、CWV 快照、文章列表与发布/索引回执。"
      });
      container.append(loadingEmpty);
      return;
    }

    switch (state.activeTab) {
      case "overview":
        renderOverviewTab(container, state.snapshot);
        break;
      case "articles":
        renderArticlesTab(container, state.snapshot);
        break;
      case "ledger":
        renderLedgerTab(container, state.snapshot);
        break;
      case "settings":
        renderSettingsTab(container, state.snapshot);
        break;
    }
  }

  function render() {
    renderHeaderState();
    renderAlertStrip();
    renderTabs();
    renderToast();
    renderMainContent();
  }

  // ==========================================================================
  // Tab 1: Overview (站点健康总览)
  // ==========================================================================

  function renderOverviewTab(target: HTMLElement, snap: WorkbenchSnapshot) {
    // 1. Site Profile section
    const profileSec = el("section", "seo-section");
    const profileHead = el("div", "seo-section-head");
    const profileTitleGroup = el("div", "seo-section-title-group");
    profileTitleGroup.append(el("h2", "", "站点技术档案"));
    if (snap.siteProfile) {
      profileTitleGroup.append(
        createPill(
          snap.siteProfile.stack.verifiedByUser ? "已人工确认" : "待人工确认",
          snap.siteProfile.stack.verifiedByUser ? "ok" : "warn"
        )
      );
    }
    profileHead.append(profileTitleGroup);

    const profileActions = el("div", "seo-section-actions");
    profileActions.append(
      createButton("重新识别站点", {
        size: "xs",
        icon: "search",
        onClick: () =>
          void insertPrompt(
            "请使用 PluginCoTreeSeoDetectSite 重新检查当前工作区网站框架、路由模式、SSR/CSR 能力与发布适配器，并更新站点档案。",
            "已将站点识别提示词填入会话输入框。"
          )
      })
    );
    profileHead.append(profileActions);
    profileSec.append(profileHead);

    if (!snap.siteProfile) {
      profileSec.append(
        buildEmptyState({
          icon: "shield",
          title: `尚未初始化站点档案（${snap.seoDir}/site.json）`,
          description:
            "识别站点前后端框架、路由模式与 SSR/CSR 能力后，静态审计、运行态复核与内容发布将自动适配当前技术栈。",
          primaryAction: createButton("识别当前站点技术栈", {
            variant: "primary",
            icon: "spark",
            onClick: () =>
              void insertPrompt(
                "请使用 PluginCoTreeSeoDetectSite 识别当前工作区网站的前后端技术栈、路由模式、SSR/SSG/CSR 能力和现有 SEO 文件，并生成站点档案。",
                "已插入站点技术栈识别提示词到会话输入框。"
              )
          })
        })
      );
    } else {
      const sp = snap.siteProfile;
      const kvGrid = el("div", "seo-kv-grid");
      kvGrid.append(
        kvItem("Site ID", sp.siteId, true),
        kvItem("主域名", sp.primaryDomain ?? "未配置", Boolean(sp.primaryDomain)),
        kvItem("框架", sp.stack.framework || "未分类"),
        kvItem("路由模式", sp.stack.routerKind || "未分类"),
        kvPillItem("渲染能力", (SSR_META[sp.stack.ssrCapability] ?? SSR_META.unclassified).label, (SSR_META[sp.stack.ssrCapability] ?? SSR_META.unclassified).tone),
        kvItem("站点根目录", sp.stack.siteRoot ?? ".", true),
        kvItem("发布适配器", `${sp.publishAdapters.length} 个${sp.publishAdapters.length ? ` (${sp.publishAdapters.map((a) => a.id).join(", ")})` : ""}`),
        kvItem("语言 / 时区", `${sp.defaultLocale} · ${sp.timezone}`)
      );
      profileSec.append(kvGrid);
    }
    target.append(profileSec);

    // 2. Technical Health & Operations KPI Strip
    const kpiGrid = el("div", "seo-kpi-grid");

    // Static Audit KPI
    const staticKpi = el("div", "seo-kpi");
    const staticHead = el("div", "seo-kpi-head");
    staticHead.append(el("span", "seo-kpi-label", "静态代码审计"));
    if (snap.latestStaticAudit) {
      staticHead.append(createPill(`${snap.latestStaticAudit.scannedFiles ?? 0} 文件`, "muted"));
    }
    staticKpi.append(staticHead);
    if (snap.latestStaticAudit) {
      staticKpi.append(el("div", "seo-kpi-value", `${snap.latestStaticAudit.score} / 100`));
      const pills = el("div", "seo-pill-row");
      pills.append(
        createPill(`P0 ${snap.latestStaticAudit.counts.P0}`, snap.latestStaticAudit.counts.P0 > 0 ? "danger" : "muted"),
        createPill(`P1 ${snap.latestStaticAudit.counts.P1}`, snap.latestStaticAudit.counts.P1 > 0 ? "warn" : "muted"),
        createPill(`P2 ${snap.latestStaticAudit.counts.P2}`, snap.latestStaticAudit.counts.P2 > 0 ? "info" : "muted"),
        createPill(`P3 ${snap.latestStaticAudit.counts.P3}`, "muted")
      );
      staticKpi.append(pills, el("div", "seo-kpi-sub", `最近运行：${formatShortTime(snap.latestStaticAudit.createdAt)}`));
    } else {
      staticKpi.append(
        el("div", "seo-kpi-value seo-muted", "未运行"),
        el("div", "seo-kpi-sub", "尚未生成静态源码审计摘要")
      );
    }

    // Runtime Audit KPI + CSR Gap Indicator
    const runtimeKpi = el("div", "seo-kpi");
    const runtimeHead = el("div", "seo-kpi-head");
    runtimeHead.append(el("span", "seo-kpi-label", "运行态 DOM 审计"));
    const csrIndicator = deriveCsrGapIndicator(snap.latestRuntimeAudit);
    runtimeHead.append(createPill(csrIndicator.label, csrIndicator.tone, csrIndicator.detail));
    runtimeKpi.append(runtimeHead);
    if (snap.latestRuntimeAudit) {
      runtimeKpi.append(el("div", "seo-kpi-value", `${snap.latestRuntimeAudit.score} / 100`));
      const pills = el("div", "seo-pill-row");
      pills.append(
        createPill(`P0 ${snap.latestRuntimeAudit.counts.P0}`, snap.latestRuntimeAudit.counts.P0 > 0 ? "danger" : "muted"),
        createPill(`P1 ${snap.latestRuntimeAudit.counts.P1}`, snap.latestRuntimeAudit.counts.P1 > 0 ? "warn" : "muted"),
        createPill(`P2 ${snap.latestRuntimeAudit.counts.P2}`, snap.latestRuntimeAudit.counts.P2 > 0 ? "info" : "muted"),
        createPill(`P3 ${snap.latestRuntimeAudit.counts.P3}`, "muted")
      );
      runtimeKpi.append(
        pills,
        el("div", "seo-kpi-sub", `${formatShortTime(snap.latestRuntimeAudit.createdAt)}${snap.latestRuntimeAudit.finalUrl ? ` · ${formatDomainLabel(snap.latestRuntimeAudit.finalUrl)}` : ""}`)
      );
    } else {
      runtimeKpi.append(
        el("div", "seo-kpi-value seo-muted", "未运行"),
        el("div", "seo-kpi-sub", "可在会话中审查渲染 DOM 与 CSR 缺口")
      );
    }

    // Keywords & Redirects KPI
    const opsKpi = el("div", "seo-kpi");
    const opsHead = el("div", "seo-kpi-head");
    opsHead.append(
      el("span", "seo-kpi-label", "关键词簇与重定向"),
      createPill(`${snap.redirectsSummary.ruleCount} 条重定向`, snap.redirectsSummary.ruleCount > 0 ? "info" : "muted")
    );
    opsKpi.append(
      opsHead,
      el("div", "seo-kpi-value", `${snap.keywordsSummary.clusterCount} 簇`),
      (() => {
        const row = el("div", "seo-pill-row");
        row.append(
          createPill(`已分配 ${snap.keywordsSummary.assignedCount}`, "ok"),
          createPill(`计划中 ${snap.keywordsSummary.plannedCount}`, "info"),
          createPill(
            `待刷新 ${snap.keywordsSummary.refreshNeededCount}`,
            snap.keywordsSummary.refreshNeededCount > 0 ? "warn" : "muted"
          )
        );
        return row;
      })(),
      el("div", "seo-kpi-sub", "来源：keywords.json / redirects.json")
    );

    // Crawl Graph & GSC KPI
    const graphKpi = el("div", "seo-kpi");
    const graphHead = el("div", "seo-kpi-head");
    graphHead.append(el("span", "seo-kpi-label", "内链拓扑与 GSC 观测"));
    if (snap.rankingSummary.latestPeriodEnd) {
      graphHead.append(createPill(`截至 ${snap.rankingSummary.latestPeriodEnd}`, "muted"));
    }
    graphKpi.append(graphHead);
    if (snap.crawlGraphSummary) {
      graphKpi.append(el("div", "seo-kpi-value", `${snap.crawlGraphSummary.nodeCount} 节点`));
      const row = el("div", "seo-pill-row");
      row.append(
        createPill(
          `孤岛 ${snap.crawlGraphSummary.orphanCount}`,
          snap.crawlGraphSummary.orphanCount > 0 ? "warn" : "ok"
        ),
        createPill(
          `断链 ${snap.crawlGraphSummary.brokenCount}`,
          snap.crawlGraphSummary.brokenCount > 0 ? "danger" : "ok"
        ),
        createPill(
          `深层 ${snap.crawlGraphSummary.deepPageCount}`,
          snap.crawlGraphSummary.deepPageCount > 0 ? "info" : "muted"
        )
      );
      graphKpi.append(row);
    } else {
      graphKpi.append(el("div", "seo-kpi-value seo-muted", "无拓扑"));
    }
    graphKpi.append(
      el(
        "div",
        "seo-kpi-sub seo-num",
        snap.rankingSummary.rowCount > 0
          ? `GSC：${snap.rankingSummary.totalClicks} 点击 · ${snap.rankingSummary.totalImpressions} 展现（${snap.rankingSummary.rowCount} 行）`
          : "暂无 GSC 排名观测快照"
      )
    );

    kpiGrid.append(staticKpi, runtimeKpi, opsKpi, graphKpi);
    target.append(kpiGrid);

    // 3. Inline SVG CWV Chart section
    const cwvSec = el("section", "seo-section");
    const cwvHead = el("div", "seo-section-head");
    const cwvTitleGroup = el("div", "seo-section-title-group");
    cwvTitleGroup.append(el("h2", "", "Core Web Vitals 与 PageSpeed 趋势"));
    if (snap.cwvSnapshots.length > 0) {
      cwvTitleGroup.append(createPill(`最近 ${snap.cwvSnapshots.length} 次快照`, "muted"));
    }
    cwvHead.append(
      cwvTitleGroup,
      createButton("运行 PageSpeed 检测", {
        size: "xs",
        icon: "chart",
        onClick: () =>
          void insertPrompt(
            buildPagespeedPrompt(snap),
            "已将 PageSpeed 检测提示词填入会话输入框。"
          )
      })
    );
    cwvSec.append(cwvHead);

    if (snap.cwvSnapshots.length === 0) {
      cwvSec.append(
        buildEmptyState({
          icon: "chart",
          title: "暂无 CWV 快照",
          description: `运行 Google PageSpeed Insights v5 检测后，LCP、INP、CLS 与 Lighthouse 评分会持续记录至 ${snap.seoDir}/snapshots/cwv-YYYY-MM.jsonl。`,
          primaryAction: createButton("运行 PageSpeed 检测", {
            variant: "primary",
            icon: "send",
            onClick: () =>
              void insertPrompt(
                buildPagespeedPrompt(snap),
                "已将 PageSpeed 检测提示词填入会话输入框。"
              )
          })
        })
      );
    } else {
      const latest = snap.cwvSnapshots[snap.cwvSnapshots.length - 1]!;
      const summaryBar = el("div", "seo-cwv-summary");
      summaryBar.append(
        createPill(`策略: ${latest.strategy}`, "accent"),
        createPill(`LCP ${formatMs(latest.cwv?.lcpMs)}`, lcpTone(latest.cwv?.lcpMs)),
        createPill(`INP ${formatMs(latest.cwv?.inpMs)}`, inpTone(latest.cwv?.inpMs)),
        createPill(`CLS ${formatCls(latest.cwv?.cls)}`, clsTone(latest.cwv?.cls)),
        createPill(`Perf ${formatScore(latest.scores?.performance)}`, scoreTone(latest.scores?.performance)),
        createPill(`SEO ${formatScore(latest.scores?.seo)}`, scoreTone(latest.scores?.seo)),
        el("span", "seo-muted seo-mono", latest.url)
      );

      const chartWrap = el("div", "seo-cwv-chart-wrap");
      chartWrap.append(buildCwvSvgChart(snap.cwvSnapshots));

      const legend = el("div", "seo-cwv-legend");
      legend.append(
        legendItem("Performance 评分 (0-100)", "var(--seo-accent)"),
        legendItem("SEO 评分 (0-100)", "var(--seo-ok-solid)"),
        legendItem("LCP 耗时折线 (ms，虚线为 2500ms 良好阈值)", "var(--seo-warn-solid)")
      );

      cwvSec.append(summaryBar, chartWrap, legend);
    }
    target.append(cwvSec);

    // 4. Top Priority Issues Table (P0/P1/P2 combined)
    const issuesSec = el("section", "seo-section");
    const combinedIssues = collectPriorityIssues(snap.latestStaticAudit, snap.latestRuntimeAudit);
    const issuesHead = el("div", "seo-section-head");
    const issuesTitle = el("div", "seo-section-title-group");
    issuesTitle.append(
      el("h2", "", "高优先级待修复问题（P0 / P1 / P2）"),
      createPill(`${combinedIssues.length} 项`, combinedIssues.some((i) => i.issue.severity === "P0") ? "danger" : combinedIssues.length > 0 ? "warn" : "ok")
    );
    issuesHead.append(issuesTitle);
    issuesSec.append(issuesHead);

    if (combinedIssues.length === 0) {
      const hasAnyAudit = Boolean(snap.latestStaticAudit || snap.latestRuntimeAudit);
      issuesSec.append(
        buildEmptyState({
          icon: hasAnyAudit ? "check" : "search",
          title: hasAnyAudit ? "最新审计未发现 P0 / P1 / P2 级问题" : "尚未生成审计问题列表",
          description: hasAnyAudit
            ? "当前静态与运行态审计中无高优先级阻塞项，可继续推进内容发布或定期复查。"
            : "点击下方快捷操作运行静态代码审计或运行态 DOM 审计，问题将按严重级别自动归集到此处。"
        })
      );
    } else {
      const tableWrap = el("div", "seo-table-wrap");
      const table = el("table", "seo-table");
      const thead = el("thead");
      const headRow = el("tr");
      for (const label of ["级别", "来源", "规则与证据", "位置", "操作"]) {
        headRow.append(el("th", "", label));
      }
      thead.append(headRow);
      table.append(thead);

      const tbody = el("tbody");
      for (const item of combinedIssues.slice(0, 20)) {
        const { issue, source } = item;
        const tr = el("tr");

        const sevTd = el("td");
        sevTd.append(createPill(issue.severity, SEVERITY_TONE[issue.severity]));

        const srcTd = el("td");
        srcTd.append(createPill(source === "static" ? "静态" : "运行态", source === "static" ? "muted" : "info"));

        const evTd = el("td");
        const evStack = el("div", "seo-cell-stack");
        evStack.append(
          el("strong", "seo-mono", `${issue.rule} (${issue.id})`),
          el("span", "seo-secondary", issue.evidence)
        );
        evTd.append(evStack);

        const targetFile = issue.ownerFile ?? issue.file;
        const locTd = el("td", "seo-mono seo-muted");
        if (targetFile) {
          locTd.textContent = issue.line ? `${targetFile}:${issue.line}` : targetFile;
        } else if (issue.url) {
          locTd.textContent = issue.url;
        } else {
          locTd.textContent = "—";
        }

        const actTd = el("td");
        const actRow = el("div", "seo-cell-actions");
        if (targetFile) {
          actRow.append(
            createButton("打开文件", {
              size: "xs",
              icon: "file",
              onClick: () => void openFile(targetFile, issue.line)
            })
          );
        }
        actRow.append(
          createButton("交给会话修复", {
            variant: "primary",
            size: "xs",
            icon: "send",
            onClick: () =>
              void insertPrompt(
                buildFixIssuePrompt(issue, source),
                `已将问题 ${issue.id} 的修复提示词插入会话输入框。`
              )
          })
        );
        actTd.append(actRow);

        tr.append(sevTd, srcTd, evTd, locTd, actTd);
        tbody.append(tr);
      }
      table.append(tbody);
      tableWrap.append(table);
      issuesSec.append(tableWrap);
      if (combinedIssues.length > 20) {
        issuesSec.append(el("p", "seo-muted", `仅展示前 20 条高优先级问题（共 ${combinedIssues.length} 条）。`));
      }
    }
    target.append(issuesSec);

    // 5. Quick Action Bar (ALL via composer.insert)
    const actionsSec = el("section", "seo-section");
    const actionsHead = el("div", "seo-section-head");
    actionsHead.append(
      el("h2", "", "快捷操作（经由 CoTree 会话确认执行）"),
      ...(snap.latestReportPath
        ? [
            createButton("打开最新报告", {
              size: "xs",
              icon: "file",
              onClick: () => void openFile(snap.latestReportPath!)
            })
          ]
        : [])
    );
    const actionBar = el("div", "seo-quick-actions");
    const quickDefs: Array<{ label: string; prompt: string; icon: IconName }> = [
      {
        label: "识别站点 (detect_site)",
        icon: "search",
        prompt: "请调用 PluginCoTreeSeoDetectSite 识别当前站点前后端框架、路由与 SSR/CSR 能力，并更新站点档案。"
      },
      {
        label: "静态代码审计 (audit_static)",
        icon: "shield",
        prompt: "请调用 PluginCoTreeSeoAuditStatic 对当前工作区源码执行静态技术 SEO 审计并保存报告。"
      },
      {
        label: "运行态 DOM 审计 (audit_runtime)",
        icon: "spark",
        prompt: "请调用 PluginCoTreeSeoAuditRuntime 审查当前站点的运行态渲染 DOM、HTTP 响应头以及原始 HTML 与渲染 DOM 的 CSR 水合差异。"
      },
      {
        label: "PageSpeed 检测 (audit_pagespeed)",
        icon: "chart",
        prompt: buildPagespeedPrompt(snap)
      },
      {
        label: "内链拓扑检查 (links_check)",
        icon: "book",
        prompt: "请分析当前站点的内部链接拓扑（links_check），找出孤岛页面、断链、不可抓取链接与过深层级页面，并刷新 snapshots/crawl-graph.json。"
      },
      {
        label: "生成 SEO 报告 (report)",
        icon: "file",
        prompt: "请综合最新审计结果、CWV 快照、内容进度与发布/索引账本，生成最新 SEO 综合报告并写入 reports/ 目录。"
      }
    ];
    for (const item of quickDefs) {
      actionBar.append(
        createButton(item.label, {
          icon: item.icon,
          onClick: () => void insertPrompt(item.prompt, `已将「${item.label}」提示词填入会话输入框。`)
        })
      );
    }
    actionsSec.append(actionsHead, actionBar);
    target.append(actionsSec);
  }

  // ==========================================================================
  // Tab 2: Articles (内容日历与审核台)
  // ==========================================================================

  function renderArticlesTab(target: HTMLElement, snap: WorkbenchSnapshot) {
    const sec = el("section", "seo-section");

    const toolbar = el("div", "seo-articles-toolbar");
    const topRow = el("div", "seo-toolbar-top");
    const searchInput = el("input", "seo-input seo-search-input");
    searchInput.type = "search";
    searchInput.value = state.articleSearch;
    searchInput.placeholder = "搜索标题、Slug、目标关键词或文章 ID…";
    searchInput.setAttribute("aria-label", "搜索 SEO 文章");

    const draftNewBtn = createButton("起草新 SEO 文章", {
      variant: "primary",
      icon: "spark",
      onClick: () =>
        void insertPrompt(
          "请帮我起草一篇新的 SEO 文章：先结合站点档案与关键词规划确定主题、Slug、目标关键词和结构大纲，再通过 PluginCoTreeSeoArticleManage(action=\"create\") 创建草稿并运行护栏质检。",
          "已插入「起草新 SEO 文章」提示词到会话输入框。"
        )
    });
    topRow.append(searchInput, draftNewBtn);

    const chipsRow = el("div", "seo-filter-chips");
    chipsRow.setAttribute("role", "group");
    chipsRow.setAttribute("aria-label", "按文章状态筛选");

    const bodySlot = el("div");

    const filterDefs: Array<{ id: ArticleFilterId; label: string }> = [
      { id: "all", label: "全部" },
      { id: "pending_review", label: "待审核" },
      { id: "approved", label: "已批准" },
      { id: "scheduled", label: "已排期" },
      { id: "publish_unconfirmed", label: "未确认" },
      { id: "published_group", label: "已发布" },
      { id: "needs_refresh", label: "待刷新" }
    ];

    const renderChipsAndBody = () => {
      chipsRow.replaceChildren();
      for (const def of filterDefs) {
        const count = snap.articles.filter((article) => matchesArticleStatusFilter(article, def.id)).length;
        const chip = el("button", "seo-chip seo-num");
        chip.type = "button";
        chip.dataset.filterId = def.id;
        chip.setAttribute("aria-pressed", String(state.articleFilter === def.id));
        chip.textContent = `${def.label} (${count})`;
        chip.addEventListener("click", () => {
          state.articleFilter = def.id;
          renderChipsAndBody();
        });
        chipsRow.append(chip);
      }

      const filtered = filterArticles(snap.articles, state.articleFilter, state.articleSearch);
      if (filtered.length > 0 && !filtered.some((a) => a.articleId === state.selectedArticleId)) {
        state.selectedArticleId = filtered[0]!.articleId;
      }

      bodySlot.replaceChildren();
      if (snap.articles.length === 0) {
        bodySlot.append(
          buildEmptyState({
            icon: "book",
            title: "当前工作区尚无 SEO 文章",
            description: `文章草稿、护栏报告与审签哈希将统一保存在 ${snap.seoDir}/articles/<articleId>/ 中。`,
            primaryAction: createButton("起草第一篇 SEO 文章", {
              variant: "primary",
              icon: "spark",
              onClick: () =>
                void insertPrompt(
                  "请结合当前站点定位起草第一篇 SEO 文章，并使用 PluginCoTreeSeoArticleManage 创建草稿与运行护栏检查。",
                  "已插入起草文章提示词到会话输入框。"
                )
            })
          })
        );
        return;
      }

      if (filtered.length === 0) {
        bodySlot.append(
          buildEmptyState({
            icon: "search",
            title: "没有匹配当前筛选条件的文章",
            description: "可清空搜索关键词或切回「全部」状态查看所有文章。",
            primaryAction: createButton("重置筛选", {
              onClick: () => {
                state.articleFilter = "all";
                state.articleSearch = "";
                searchInput.value = "";
                renderChipsAndBody();
              }
            })
          })
        );
        return;
      }

      const split = el("div", "seo-split");
      const listPane = el("div", "seo-master-list");
      listPane.setAttribute("role", "listbox");
      listPane.setAttribute("aria-label", "SEO 文章列表");

      for (const article of filtered) {
        const selected = article.articleId === state.selectedArticleId;
        const row = el("button", "seo-article-row");
        row.type = "button";
        row.dataset.articleId = article.articleId;
        row.dataset.selected = String(selected);
        row.setAttribute("aria-pressed", String(selected));

        const rowTop = el("div", "seo-article-row-top");
        rowTop.append(el("span", "seo-article-title", article.title));
        const st = ARTICLE_STATUS_META[article.status];
        rowTop.append(createPill(st.label, st.tone));

        const rowSub = el("div", "seo-article-sub");
        rowSub.append(
          el("span", "", `关键词: ${article.targetKeyword}`),
          el("span", "seo-mono seo-muted", `/${article.slug}`)
        );

        const rowMeta = el("div", "seo-article-meta seo-num");
        if (article.publishAt) {
          rowMeta.append(createPill(`排期 ${formatShortTime(article.publishAt)}`, "info"));
        }
        rowMeta.append(buildGuardrailBadge(article));
        rowMeta.append(el("span", "", `更新 ${formatShortTime(article.updatedAt)}`));

        row.append(rowTop, rowSub, rowMeta);
        row.addEventListener("click", () => {
          state.selectedArticleId = article.articleId;
          renderChipsAndBody();
        });
        listPane.append(row);
      }

      const selectedArticle = filtered.find((a) => a.articleId === state.selectedArticleId) ?? filtered[0]!;
      const detailPane = renderArticleDetailPane(selectedArticle);
      split.append(listPane, detailPane);
      bodySlot.append(split);
    };

    searchInput.addEventListener("input", () => {
      state.articleSearch = searchInput.value;
      renderChipsAndBody();
    });

    toolbar.append(topRow, chipsRow);
    sec.append(toolbar, bodySlot);
    renderChipsAndBody();
    target.append(sec);
  }

  function renderArticleDetailPane(article: WorkbenchArticleItem): HTMLElement {
    const pane = el("article", "seo-detail-pane");
    const statusMeta = ARTICLE_STATUS_META[article.status];

    const head = el("div", "seo-detail-header");
    const titleRow = el("div", "seo-detail-title-row");
    const titleLeft = el("div", "seo-section-title-group");
    titleLeft.append(
      el("h3", "seo-detail-title", article.title),
      createPill(statusMeta.label, statusMeta.tone),
      el("span", "seo-mono seo-muted", article.articleId)
    );
    titleRow.append(titleLeft);
    head.append(titleRow);

    // Workflow actions: ALL mutating flows route via composer.insert (NEVER direct approve/publish!)
    const actionBar = el("div", "seo-cell-actions");
    actionBar.append(
      createButton("打开草稿文件", {
        icon: "file",
        onClick: () => void openFile(article.draftPath)
      })
    );

    if (article.status === "pending_review") {
      actionBar.append(
        createButton("在会话中发起人工批准（带内容哈希）", {
          variant: "primary",
          icon: "send",
          onClick: () =>
            void insertPrompt(
              `请对处于待审核状态的 SEO 文章 ${article.articleId}（标题：${article.title}）发起人工批准，调用 PluginCoTreeSeoApproveArticle 并严格校验 expectedContentHash="${article.contentHash}"。`,
              "已插入带内容哈希的人工批准提示词到会话输入框。"
            )
        }),
        createButton("在会话中退回修改", {
          icon: "send",
          onClick: () =>
            void insertPrompt(
              `请将 SEO 文章 ${article.articleId}（${article.title}）通过 PluginCoTreeSeoArticleManage(action="request_changes") 退回修改，并向我确认需要补充的修改意见。`,
              "已插入退回修改提示词到会话输入框。"
            )
        })
      );
    } else if (article.status === "approved") {
      const hashToUse = article.approvedContentHash ?? article.contentHash;
      actionBar.append(
        createButton("在会话中安排定时发布", {
          variant: "primary",
          icon: "clock",
          onClick: () =>
            void insertPrompt(
              `请为已批准的 SEO 文章 ${article.articleId}（${article.title}，approvedContentHash="${hashToUse}"）安排定时发布，调用 PluginCoTreeSeoSchedulePublish(action="schedule_article") 并向我确认 publishAt 时间与适配器。`,
              "已插入定时发布提示词到会话输入框。"
            )
        }),
        createButton("在会话中执行发布", {
          icon: "send",
          onClick: () =>
            void insertPrompt(
              `请对已批准的 SEO 文章 ${article.articleId}（${article.title}）调用 PluginCoTreeSeoPublishExecute(action="execute")，严格核验 expectedContentHash="${hashToUse}" 后再执行发布。`,
              "已插入执行发布提示词到会话输入框。"
            )
        })
      );
    } else if (
      article.status === "idea" ||
      article.status === "briefed" ||
      article.status === "drafting" ||
      article.status === "lint_failed" ||
      article.status === "changes_requested"
    ) {
      actionBar.append(
        createButton("在会话中质检并提交审核", {
          variant: "primary",
          icon: "send",
          onClick: () =>
            void insertPrompt(
              `请对 SEO 文章 ${article.articleId}（${article.title}）运行 PluginCoTreeSeoArticleManage(action="lint")，如无阻断项则调用 action="submit_review" 冻结内容哈希并进入待审核状态。`,
              "已插入质检并提交审核提示词到会话输入框。"
            )
        })
      );
    } else if (article.status === "scheduled") {
      const hashToUse = article.approvedContentHash ?? article.contentHash;
      actionBar.append(
        createButton("在会话中调整/取消排期", {
          icon: "clock",
          onClick: () =>
            void insertPrompt(
              `请查看并协助调整或取消 SEO 文章 ${article.articleId}（${article.title}，当前排期：${article.publishAt ?? "未记录"}）的定时发布任务（PluginCoTreeSeoSchedulePublish）。`,
              "已插入调整排期提示词到会话输入框。"
            )
        }),
        createButton("在会话中立即发布", {
          variant: "primary",
          icon: "send",
          onClick: () =>
            void insertPrompt(
              `请对已排期文章 ${article.articleId}（${article.title}）调用 PluginCoTreeSeoPublishExecute(action="execute")，校验 expectedContentHash="${hashToUse}" 并立即执行发布。`,
              "已插入立即发布提示词到会话输入框。"
            )
        })
      );
    } else if (article.status === "publish_unconfirmed") {
      actionBar.append(
        createButton("在会话中发起发布对账", {
          variant: "danger",
          icon: "alert",
          onClick: () =>
            void insertPrompt(
              buildReconcilePrompt({
                articleId: article.articleId,
                title: article.title,
                evidence: article.uncertainty?.evidence ?? "文章处于 publish_unconfirmed 状态。",
                remoteProbeHint: article.uncertainty?.remoteProbeHint ?? "请核查远端目标仓库或部署状态。",
                nextAction: article.uncertainty?.nextAction ?? "执行 publish_execute(action=reconcile_unconfirmed)。"
              }),
              "已插入发布对账提示词到会话输入框。"
            )
        })
      );
    } else if (article.status === "published_pending_verify") {
      actionBar.append(
        createButton("在会话中执行发布后线上核对", {
          variant: "primary",
          icon: "check",
          onClick: () =>
            void insertPrompt(
              `请对文章 ${article.articleId}（${article.title}）调用 PluginCoTreeSeoVerifyRelease，核对线上页面（${article.publishedUrl ?? article.canonicalUrl}）的 HTML 标题、H1、canonical、robots 与 sitemap 收录证据。`,
              "已插入发布后线上核对提示词到会话输入框。"
            )
        })
      );
    } else if (
      article.status === "published" ||
      article.status === "indexing_submitted" ||
      article.status === "needs_refresh"
    ) {
      actionBar.append(
        createButton("在会话中提交索引", {
          variant: article.status === "published" ? "primary" : "secondary",
          icon: "send",
          onClick: () =>
            void insertPrompt(
              `请为已发布文章 ${article.articleId}（${article.title}，URL：${article.publishedUrl ?? article.canonicalUrl}）调用 PluginCoTreeSeoSubmitIndexing 向 IndexNow / Search Console 提交索引通知。`,
              "已插入提交索引提示词到会话输入框。"
            )
        }),
        createButton("在会话中刷新文章", {
          variant: article.status === "needs_refresh" ? "primary" : "secondary",
          icon: "spark",
          onClick: () =>
            void insertPrompt(
              `请为文章 ${article.articleId}（${article.title}，目标关键词：${article.targetKeyword}）规划并实施内容刷新：补充最新事实证据与内链，通过 PluginCoTreeSeoArticleManage 更新草稿、重新质检并走审核发布流程。`,
              "已插入文章刷新提示词到会话输入框。"
            )
        })
      );
    }

    head.append(actionBar);
    pane.append(head);

    // Metadata key-value grid
    const metaGrid = el("div", "seo-kv-grid");
    metaGrid.append(
      kvItem("Slug", article.slug, true),
      kvItem("目标关键词", article.targetKeyword),
      kvItem("Canonical URL", article.canonicalUrl || "未配置", true),
      kvCustomItem("当前内容哈希", buildHashNode(article.contentHash, "当前内容哈希")),
      kvCustomItem(
        "已批准内容哈希",
        article.approvedContentHash
          ? buildApprovedHashNode(article.approvedContentHash, article.contentHash)
          : el("span", "seo-muted", "尚未批准")
      ),
      kvItem("批准有效期", article.approvalExpiresAt ? formatShortTime(article.approvalExpiresAt) : "—"),
      kvItem(
        "定时发布",
        article.publishAt
          ? `${formatShortTime(article.publishAt)}${article.timezone ? ` (${article.timezone})` : ""}`
          : "未排期"
      ),
      kvItem("适配器 / 线上 URL", article.publishedUrl ?? article.adapterId ?? "—", true)
    );
    pane.append(metaGrid);

    // Guardrails summary callout
    if (article.guardrails) {
      const g = article.guardrails;
      const hashDrifted = g.checkedContentHash !== article.contentHash;
      const tone: PillTone = !g.passed ? "danger" : hashDrifted || g.warningCount > 0 ? "warn" : "ok";
      const box = el("div", "seo-callout");
      box.dataset.tone = tone;
      box.append(
        el(
          "strong",
          "",
          `护栏质检：${g.passed ? "通过" : "未通过"}（阻断 ${g.blockerCount} · 警告 ${g.warningCount}）`
        ),
        el(
          "span",
          "seo-num",
          `质检时间：${formatShortTime(g.checkedAt)}${hashDrifted ? " · 草稿在质检后有改动，提交审核前需重新质检" : ""}`
        )
      );
      pane.append(box);
    } else {
      const box = el("div", "seo-callout");
      box.append(el("span", "", "尚未运行文章护栏质检（建议在提交审核前运行 lint 检查关键词密度、相似度与 Schema 一致性）。"));
      pane.append(box);
    }

    // Publish uncertainty callout if present
    if (article.uncertainty) {
      const uBox = el("div", "seo-callout");
      uBox.dataset.tone = "danger";
      uBox.append(
        el("strong", "", `发布不确定性记录（${article.uncertainty.reason} · ${article.uncertainty.phase}）`),
        el("span", "", `证据：${article.uncertainty.evidence}`),
        el("span", "", `远端核查提示：${article.uncertainty.remoteProbeHint}`),
        el("span", "", `建议操作：${article.uncertainty.nextAction}`)
      );
      pane.append(uBox);
    }

    // Bounded Draft Excerpt Viewer
    const excerptHead = el("div", "seo-section-head");
    excerptHead.append(
      el("h4", "", "草稿正文摘录"),
      el("span", "seo-mono seo-muted", article.draftPath)
    );
    const excerptPre = el(
      "pre",
      "seo-excerpt",
      article.draftExcerpt && article.draftExcerpt.trim()
        ? article.draftExcerpt
        : "暂无草稿正文内容，可点击「打开草稿文件」查看完整文件。"
    );
    pane.append(excerptHead, excerptPre);

    return pane;
  }

  function buildHashNode(hash: string, label: string): HTMLElement {
    const wrap = el("span", "seo-hash-row");
    const code = el("span", "seo-mono", shortenHash(hash));
    code.title = hash;
    const copyBtn = createButton("复制", {
      variant: "ghost",
      size: "xs",
      icon: "copy",
      title: `复制完整${label}`,
      onClick: () => void copyText(hash, label)
    });
    wrap.append(code, copyBtn);
    return wrap;
  }

  function buildApprovedHashNode(approvedHash: string, currentHash: string): HTMLElement {
    const wrap = el("span", "seo-hash-row");
    const code = el("span", "seo-mono", shortenHash(approvedHash));
    code.title = approvedHash;
    wrap.append(code);
    if (approvedHash !== currentHash) {
      wrap.append(createPill("内容已漂移", "danger", "当前草稿哈希与已批准哈希不一致，需重新审核"));
    } else {
      wrap.append(createPill("哈希一致", "ok"));
    }
    return wrap;
  }

  // ==========================================================================
  // Tab 3: Ledger (发布与索引账本)
  // ==========================================================================

  function renderLedgerTab(target: HTMLElement, snap: WorkbenchSnapshot) {
    // 1. Prominent Publish Unconfirmed Reconciliation Panel
    if (snap.unconfirmedPublishes.length > 0) {
      const recSec = el("section", "seo-section seo-reconcile-section");
      const recHead = el("div", "seo-section-head");
      const titleGroup = el("div", "seo-section-title-group");
      titleGroup.append(
        createIcon("alert", 16),
        el("h2", "", "待对账的发布未确认记录（publish_unconfirmed）"),
        createPill(`${snap.unconfirmedPublishes.length} 条`, "danger")
      );
      recHead.append(titleGroup);
      recSec.append(
        recHead,
        el(
          "p",
          "seo-secondary",
          "以下发布尝试在远端落盘确认前中断。系统已禁止盲目重试，请先按提示核查远端实际状态，再在会话中执行发布对账。"
        )
      );

      const list = el("div", "seo-reconcile-list");
      for (const item of snap.unconfirmedPublishes) {
        const card = el("div", "seo-reconcile-item");
        const top = el("div", "seo-reconcile-head");
        const left = el("div", "seo-section-title-group");
        left.append(
          el("strong", "", item.title),
          el("span", "seo-mono seo-muted", item.articleId),
          ...(item.releaseId ? [createPill(`release: ${item.releaseId}`, "danger")] : []),
          ...(item.adapterId ? [createPill(item.adapterId, "muted")] : [])
        );
        top.append(
          left,
          createButton("在会话中发起发布对账", {
            variant: "danger",
            size: "xs",
            icon: "send",
            onClick: () =>
              void insertPrompt(
                buildReconcilePrompt(item),
                `已将文章 ${item.articleId} 的发布对账提示词插入会话输入框。`
              )
          })
        );

        const details = el("div", "seo-kv-grid");
        details.append(
          kvItem("幂等键 (idempotencyKey)", item.idempotencyKey ?? "—", true),
          kvItem("记录时间", formatShortTime(item.recordedAt)),
          kvItem("证据", item.evidence),
          kvItem("远端核查提示", item.remoteProbeHint),
          kvItem("建议下一步", item.nextAction)
        );

        card.append(top, details);
        list.append(card);
      }
      recSec.append(list);
      target.append(recSec);
    }

    // Sub-filter toggle
    const filterRow = el("div", "seo-filter-chips");
    filterRow.setAttribute("role", "group");
    filterRow.setAttribute("aria-label", "账本视图筛选");
    const subFilters: Array<{ id: LedgerSubFilter; label: string }> = [
      { id: "all", label: `全部账本 (${snap.publishReceipts.length + snap.indexingReceipts.length})` },
      { id: "publish", label: `发布回执 (${snap.publishReceipts.length})` },
      { id: "indexing", label: `索引提交回执 (${snap.indexingReceipts.length})` }
    ];
    for (const def of subFilters) {
      const chip = el("button", "seo-chip seo-num", def.label);
      chip.type = "button";
      chip.setAttribute("aria-pressed", String(state.ledgerFilter === def.id));
      chip.addEventListener("click", () => {
        state.ledgerFilter = def.id;
        renderMainContent();
      });
      filterRow.append(chip);
    }
    target.append(filterRow);

    // 2. Publish Receipts Ledger
    if (state.ledgerFilter === "all" || state.ledgerFilter === "publish") {
      const pubSec = el("section", "seo-section");
      const pubHead = el("div", "seo-section-head");
      pubHead.append(
        el("h2", "", "发布回执账本（publish-receipts.jsonl）"),
        createPill(`最近 ${snap.publishReceipts.length} 条`, "muted")
      );
      pubSec.append(pubHead);

      if (snap.publishReceipts.length === 0) {
        pubSec.append(
          buildEmptyState({
            icon: "file",
            title: "暂无发布回执记录",
            description: `每次发布派发、交接、核验与对账都会以追加方式写入 ${snap.seoDir}/logs/publish-receipts.jsonl。`
          })
        );
      } else {
        const wrap = el("div", "seo-table-wrap");
        const table = el("table", "seo-table");
        const thead = el("thead");
        const hr = el("tr");
        for (const h of ["时间", "文章", "适配器", "状态", "已落盘", "发布标识 / URL", "回执说明"]) {
          hr.append(el("th", "", h));
        }
        thead.append(hr);
        table.append(thead);

        const tbody = el("tbody");
        const rows = [...snap.publishReceipts].reverse();
        for (const receipt of rows) {
          const tr = el("tr");
          tr.append(
            el("td", "seo-num seo-muted", formatShortTime(receipt.recordedAt)),
            el("td", "seo-mono", receipt.articleId),
            el("td", "seo-mono", `${receipt.adapterKind} (${receipt.adapterId})`)
          );

          const stTd = el("td");
          const stMeta = PUBLISH_RECEIPT_STATUS_META[receipt.status] ?? { label: receipt.status, tone: "muted" as PillTone };
          stTd.append(createPill(stMeta.label, stMeta.tone));
          tr.append(stTd);

          const settledTd = el("td");
          settledTd.append(
            createPill(receipt.executionSettled ? "是" : "未落盘", receipt.executionSettled ? "ok" : "danger")
          );
          tr.append(settledTd);

          const refTd = el("td");
          const refStack = el("div", "seo-cell-stack");
          refStack.append(el("span", "seo-mono", receipt.releaseId));
          if (receipt.publishedUrl) {
            refStack.append(el("span", "seo-mono seo-muted", receipt.publishedUrl));
          }
          refTd.append(refStack);
          tr.append(refTd);

          const noteText =
            receipt.uncertainty?.evidence ??
            receipt.errorMessage ??
            (receipt.verification
              ? receipt.verification.allRequiredPassed
                ? "发布核验全部必检项通过"
                : `待补齐核验项：${receipt.verification.unsatisfiedChecks.join(", ")}`
              : "—");
          tr.append(el("td", "seo-secondary", noteText));
          tbody.append(tr);
        }
        table.append(tbody);
        wrap.append(table);
        pubSec.append(wrap);
      }
      target.append(pubSec);
    }

    // 3. Indexing Receipts Ledger
    if (state.ledgerFilter === "all" || state.ledgerFilter === "indexing") {
      const idxSec = el("section", "seo-section");
      const idxHead = el("div", "seo-section-head");
      idxHead.append(
        el("h2", "", "索引提交账本（indexing-receipts.jsonl）"),
        createPill(`最近 ${snap.indexingReceipts.length} 条`, "muted")
      );
      idxSec.append(idxHead);

      // Truthful evidence separation banner
      const truthBanner = el("div", "seo-callout");
      truthBanner.dataset.tone = "info";
      truthBanner.append(
        el("strong", "", "回执已受理 ≠ 搜索引擎已收录 ≠ 已获得排名"),
        el(
          "span",
          "",
          "索引提交通道仅代表 URL 通知已被接收或准备交接；实际抓取、收录与搜索排名表现必须通过 Search Console 检查或排名快照独立观测。"
        )
      );
      idxSec.append(truthBanner);

      if (snap.indexingReceipts.length === 0) {
        idxSec.append(
          buildEmptyState({
            icon: "send",
            title: "暂无索引提交回执",
            description: `已通过线上核对的发布页面可通过 IndexNow、GSC 或百度交接提交通知，回执将记录在 ${snap.seoDir}/logs/indexing-receipts.jsonl。`
          })
        );
      } else {
        const wrap = el("div", "seo-table-wrap");
        const table = el("table", "seo-table");
        const thead = el("thead");
        const hr = el("tr");
        for (const h of ["时间", "渠道", "状态", "URL 数量", "HTTP 状态", "证据与下一步"]) {
          hr.append(el("th", "", h));
        }
        thead.append(hr);
        table.append(thead);

        const tbody = el("tbody");
        const rows = [...snap.indexingReceipts].reverse();
        for (const receipt of rows) {
          const tr = el("tr");
          tr.append(el("td", "seo-num seo-muted", formatShortTime(receipt.recordedAt)));

          const chTd = el("td");
          chTd.append(createPill(INDEXING_CHANNEL_LABEL[receipt.channel] ?? receipt.channel, "accent"));
          tr.append(chTd);

          const stTd = el("td");
          const stMeta = INDEXING_STATUS_META[receipt.status] ?? { label: receipt.status, tone: "muted" as PillTone };
          stTd.append(createPill(stMeta.label, stMeta.tone));
          tr.append(stTd);

          const urlCount = Array.isArray(receipt.urls) ? receipt.urls.length : 0;
          const urlTd = el("td", "seo-num", `${urlCount}`);
          if (urlCount > 0) urlTd.title = receipt.urls.join("\n");
          tr.append(urlTd);

          tr.append(
            el("td", "seo-num seo-mono", receipt.httpStatus !== undefined ? String(receipt.httpStatus) : "—")
          );

          const nextTd = el("td");
          const stack = el("div", "seo-cell-stack");
          stack.append(
            el("span", "", receipt.nextAction || "—"),
            ...(receipt.evidence ? [el("span", "seo-muted", receipt.evidence)] : [])
          );
          nextTd.append(stack);
          tr.append(nextTd);

          tbody.append(tr);
        }
        table.append(tbody);
        wrap.append(table);
        idxSec.append(wrap);
      }
      target.append(idxSec);
    }
  }

  // ==========================================================================
  // Tab 4: Settings (定时与配置)
  // ==========================================================================

  function renderSettingsTab(target: HTMLElement, snap: WorkbenchSnapshot) {
    // 1. Scheduled Publishing Tasks section
    const schedSec = el("section", "seo-section");
    const schedRows = collectScheduledRows(snap);
    const schedHead = el("div", "seo-section-head");
    const schedTitle = el("div", "seo-section-title-group");
    schedTitle.append(
      el("h2", "", "定时发布任务"),
      createPill(`${schedRows.length} 项`, schedRows.length > 0 ? "info" : "muted")
    );
    const schedActions = el("div", "seo-section-actions");
    schedActions.append(
      createButton("打开 CoTree 定时任务面板", {
        icon: "clock",
        onClick: () => void openAutomationSettings()
      }),
      createButton("安排新的定时发布", {
        variant: "primary",
        icon: "send",
        onClick: () =>
          void insertPrompt(
            "请列出当前已批准的 SEO 文章，并协助我使用 PluginCoTreeSeoSchedulePublish(action=\"schedule_article\") 为指定文章安排 CoTree 定时发布任务。",
            "已插入定时发布提示词到会话输入框。"
          )
      })
    );
    schedHead.append(schedTitle, schedActions);
    schedSec.append(schedHead);

    if (schedRows.length === 0) {
      schedSec.append(
        buildEmptyState({
          icon: "clock",
          title: "当前没有已排期的定时发布任务",
          description: "已批准的文章可通过 CoTree 原生 Automation 创建一次性定时发布任务，或在定时任务面板中统一查看运行记录。"
        })
      );
    } else {
      const wrap = el("div", "seo-table-wrap");
      const table = el("table", "seo-table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of ["文章", "计划发布时间", "时区", "适配器", "Automation Job ID", "状态", "操作"]) {
        hr.append(el("th", "", h));
      }
      thead.append(hr);
      table.append(thead);

      const tbody = el("tbody");
      for (const row of schedRows) {
        const tr = el("tr");
        const artTd = el("td");
        const artStack = el("div", "seo-cell-stack");
        artStack.append(el("strong", "", row.title), el("span", "seo-mono seo-muted", row.articleId));
        artTd.append(artStack);

        const stTd = el("td");
        const stMeta = ARTICLE_STATUS_META[row.status];
        stTd.append(createPill(stMeta.label, stMeta.tone));

        const actTd = el("td");
        const actRow = el("div", "seo-cell-actions");
        actRow.append(
          createButton("查看文章", {
            size: "xs",
            onClick: () => {
              state.selectedArticleId = row.articleId;
              state.articleFilter = "all";
              setActiveTab("articles");
            }
          }),
          createButton("调整排期", {
            size: "xs",
            icon: "send",
            onClick: () =>
              void insertPrompt(
                `请协助我调整或取消文章 ${row.articleId}（${row.title}，当前 publishAt=${row.publishAt}，jobId=${row.automationJobId || "未记录"}）的定时发布任务。`,
                `已插入调整 ${row.articleId} 排期的提示词到会话输入框。`
              )
          })
        );
        actTd.append(actRow);

        tr.append(
          artTd,
          el("td", "seo-num", formatShortTime(row.publishAt)),
          el("td", "seo-mono seo-muted", row.timezone || "—"),
          el("td", "seo-mono", row.adapterId || "—"),
          el("td", "seo-mono seo-muted", row.automationJobId || "—"),
          stTd,
          actTd
        );
        tbody.append(tr);
      }
      table.append(tbody);
      wrap.append(table);
      schedSec.append(wrap);
    }
    target.append(schedSec);

    // 2. Workspace SEO Settings Form
    const formSec = el("section", "seo-section");
    const formHead = el("div", "seo-section-head");
    const formTitle = el("div", "seo-section-title-group");
    formTitle.append(el("h2", "", "工作区 SEO 配置"));
    if (state.settingsRevision) {
      formTitle.append(createPill(`修订版本: ${state.settingsRevision}`, "accent"));
    } else if (state.settingsUnavailableReason) {
      formTitle.append(createPill("只读模式", "warn"));
    } else {
      formTitle.append(createPill("加载中…", "muted"));
    }

    const reloadSettingsBtn = createButton("重新读取配置", {
      size: "xs",
      icon: "refresh",
      disabled: state.settingsLoading || state.settingsSaving,
      onClick: () =>
        void loadWorkspaceSettings(true).then(() => {
          state.settingsConflictNotice = null;
          state.settingsValidationError = null;
          if (!disposed) renderMainContent();
        })
    });
    formHead.append(formTitle, reloadSettingsBtn);
    formSec.append(formHead);

    if (state.settingsUnavailableReason) {
      const box = el("div", "seo-callout");
      box.dataset.tone = "warn";
      box.append(el("strong", "", "工作区设置桥接暂不可用"), el("span", "", state.settingsUnavailableReason));
      formSec.append(box);
    }

    if (state.settingsConflictNotice) {
      const box = el("div", "seo-callout");
      box.dataset.tone = "warn";
      box.append(el("strong", "", "检测到配置修订版本冲突"), el("span", "", state.settingsConflictNotice));
      formSec.append(box);
    }

    const validationSlot = el("div");
    const renderValidation = () => {
      validationSlot.replaceChildren();
      if (!state.settingsValidationError) {
        validationSlot.hidden = true;
        return;
      }
      validationSlot.hidden = false;
      const errBox = el("div", "seo-callout");
      errBox.dataset.tone = "danger";
      errBox.append(el("strong", "", "配置校验未通过"), el("span", "", state.settingsValidationError));
      validationSlot.append(errBox);
    };
    renderValidation();
    formSec.append(validationSlot);

    const readOnly = Boolean(state.settingsUnavailableReason) || state.settingsRevision === null;
    const form = el("form");
    form.noValidate = true;

    const grid = el("div", "seo-form-grid");
    const draft = state.settingsDraft;

    // seoDir select
    const seoDirField = el("label", "seo-field");
    seoDirField.append(el("span", "seo-field-label", "SEO 数据目录 (seoDir)"));
    const seoDirSelect = el("select", "seo-select");
    seoDirSelect.name = "seoDir";
    seoDirSelect.disabled = readOnly || state.settingsSaving;
    for (const dir of [".seo", "seo"] as const) {
      const opt = el("option", "", dir);
      opt.value = dir;
      seoDirSelect.append(opt);
    }
    seoDirSelect.value = draft.seoDir;
    seoDirSelect.addEventListener("change", () => {
      draft.seoDir = seoDirSelect.value === "seo" ? "seo" : ".seo";
    });
    seoDirField.append(seoDirSelect, el("span", "seo-field-hint", "工作区下存放站点档案、文章与回执账本的目录"));

    grid.append(
      seoDirField,
      textField({
        name: "siteId",
        label: "站点标识 (siteId)",
        value: draft.siteId,
        placeholder: "例如：main-docs-site",
        hint: "可选，1-128 字符",
        disabled: readOnly || state.settingsSaving,
        onInput: (val) => {
          draft.siteId = val;
        }
      }),
      textField({
        name: "primaryDomain",
        label: "主域名起源 (primaryDomain)",
        value: draft.primaryDomain,
        placeholder: "含协议的站点主域名，例如 example.com 对应起源",
        hint: "可选，需为有效的 HTTP/HTTPS 起源 URL",
        disabled: readOnly || state.settingsSaving,
        onInput: (val) => {
          draft.primaryDomain = val;
        }
      }),
      textField({
        name: "defaultLocale",
        label: "默认语言 (defaultLocale)",
        value: draft.defaultLocale,
        placeholder: "zh-CN",
        hint: "BCP-47 语言标签（2-32 字符）",
        disabled: readOnly || state.settingsSaving,
        onInput: (val) => {
          draft.defaultLocale = val;
        }
      }),
      textField({
        name: "timezone",
        label: "默认时区 (timezone)",
        value: draft.timezone,
        placeholder: "Asia/Shanghai",
        hint: "IANA 时区标识，用于文章排期与日志",
        disabled: readOnly || state.settingsSaving,
        onInput: (val) => {
          draft.timezone = val;
        }
      }),
      numberField({
        name: "maxPostsPerDay",
        label: "每日发布上限 (maxPostsPerDay)",
        value: draft.maxPostsPerDay,
        min: 1,
        max: 50,
        step: 1,
        hint: "整数，范围 1 - 50",
        disabled: readOnly || state.settingsSaving,
        onInput: (val) => {
          draft.maxPostsPerDay = val;
        }
      }),
      numberField({
        name: "maxKeywordDensityPct",
        label: "关键词密度警告阈值 (%)",
        value: draft.maxKeywordDensityPct,
        min: 0.5,
        max: 10,
        step: 0.1,
        hint: "范围 0.5 - 10",
        disabled: readOnly || state.settingsSaving,
        onInput: (val) => {
          draft.maxKeywordDensityPct = val;
        }
      }),
      numberField({
        name: "blockerKeywordDensityPct",
        label: "关键词密度阻断阈值 (%)",
        value: draft.blockerKeywordDensityPct,
        min: 1,
        max: 15,
        step: 0.1,
        hint: "范围 1 - 15，且不得低于警告阈值",
        disabled: readOnly || state.settingsSaving,
        onInput: (val) => {
          draft.blockerKeywordDensityPct = val;
        }
      }),
      numberField({
        name: "similarityBlockerThreshold",
        label: "重复内容相似度阻断阈值",
        value: draft.similarityBlockerThreshold,
        min: 0.1,
        max: 1,
        step: 0.05,
        hint: "范围 0.1 - 1.0",
        disabled: readOnly || state.settingsSaving,
        onInput: (val) => {
          draft.similarityBlockerThreshold = val;
        }
      }),
      numberField({
        name: "approvalWindowHours",
        label: "审批有效期（小时）",
        value: draft.approvalWindowHours,
        min: 1,
        max: 720,
        step: 1,
        hint: "整数，范围 1 - 720",
        disabled: readOnly || state.settingsSaving,
        onInput: (val) => {
          draft.approvalWindowHours = val;
        }
      })
    );

    const dryRunWrap = el("label", "seo-checkbox-field");
    const dryRunInput = el("input");
    dryRunInput.type = "checkbox";
    dryRunInput.name = "dryRunDefault";
    dryRunInput.checked = draft.dryRunDefault;
    dryRunInput.disabled = readOnly || state.settingsSaving;
    dryRunInput.addEventListener("change", () => {
      draft.dryRunDefault = dryRunInput.checked;
    });
    dryRunWrap.append(dryRunInput, el("span", "seo-field-label", "默认以演练模式执行发布 (dryRunDefault)"));
    grid.append(dryRunWrap);

    const footer = el("div", "seo-form-footer");
    footer.append(
      el(
        "span",
        "seo-muted",
        readOnly
          ? "只读视图：工作区设置接口不可用，无法保存更改。"
          : "保存后将通过 Bridge v2 校验修订版本号并写入当前工作区配置。"
      )
    );

    const saveBtn = createButton(state.settingsSaving ? "保存中…" : "保存工作区配置", {
      variant: "primary",
      size: "md",
      icon: "check",
      disabled: readOnly || state.settingsSaving
    });
    saveBtn.type = "submit";
    footer.append(saveBtn);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void handleSaveSettings(renderValidation);
    });

    form.append(grid, footer);
    formSec.append(form);
    target.append(formSec);
  }

  async function handleSaveSettings(renderValidation: () => void) {
    if (disposed || state.settingsSaving || !state.settingsRevision) return;
    const validated = validateSettingsDraft(state.settingsDraft);
    if (!validated.ok) {
      state.settingsValidationError = validated.error;
      renderValidation();
      return;
    }

    state.settingsValidationError = null;
    state.settingsConflictNotice = null;
    state.settingsSaving = true;
    renderMainContent();

    try {
      const updated = await client.settings.update({
        scope: "workspace",
        expectedRevision: state.settingsRevision,
        values: validated.values
      });
      if (disposed) return;
      state.settingsRevision = updated.revision;
      const merged = mergeSettingsValues(state.snapshot?.settings ?? DEFAULT_SETTINGS_FALLBACK, updated.values);
      state.settingsDraft = settingsToFormDraft(merged);
      showToast("工作区 SEO 配置已保存。", "ok");
      state.settingsSaving = false;
      renderMainContent();
      void refresh();
    } catch (error) {
      if (disposed) return;
      const msg = formatError(error);
      state.settingsSaving = false;
      if (isRevisionConflictError(error, msg)) {
        try {
          const latest = await client.settings.read("workspace");
          if (disposed) return;
          state.settingsRevision = latest.revision;
          state.settingsConflictNotice = `工作区配置已被其他操作更新（最新修订版本：${latest.revision}）。您当前的表单输入已完整保留，请核对后再次点击保存，或点击「重新读取配置」同步最新值。`;
        } catch {
          state.settingsConflictNotice = `检测到修订版本冲突（${msg}），请点击「重新读取配置」后重试。`;
        }
        showToast("配置保存遇到修订版本冲突，已保留本地输入并同步最新版本号。", "warn", 8000);
      } else {
        state.settingsValidationError = `保存配置失败：${msg}`;
        showToast(`保存工作区配置失败：${msg}`, "danger", 8000);
      }
      renderMainContent();
    }
  }

  // ==========================================================================
  // Context & Storage Lifecycle
  // ==========================================================================

  function handleContextChange(ctx: PluginViewContext) {
    if (disposed) return;
    try {
      applyPluginViewAppearance(ctx);
    } catch {
      // Ignore in headless test environments without full documentElement styling
    }
    const returningVisible = ctx.visible && !lastVisible;
    lastVisible = ctx.visible;
    if (returningVisible && state.snapshot && !state.loading) {
      void refresh();
    }
  }

  let unsubscribeContext: (() => void) | undefined;
  try {
    if (client.context && typeof client.context.get === "function") {
      void Promise.resolve(client.context.get())
        .then((ctx) => {
          if (ctx && !disposed) handleContextChange(ctx);
        })
        .catch(() => {});
    }
    if (client.context && typeof client.context.subscribe === "function") {
      unsubscribeContext = client.context.subscribe((ctx) => handleContextChange(ctx));
    }
  } catch {
    // Non-fatal if context bridge is partially mocked
  }

  // Restore last active tab gracefully
  try {
    if (client.storage && typeof client.storage.get === "function") {
      void Promise.resolve(client.storage.get(STORAGE_ACTIVE_TAB_KEY))
        .then((raw) => {
          if (disposed || userSwitchedTab) return;
          const restored = extractStoredTab(raw);
          if (restored && restored !== state.activeTab) {
            state.activeTab = restored;
            renderTabs();
            renderMainContent();
          }
        })
        .catch(() => {});
    }
  } catch {
    // Ignore storage unavailability
  }

  // Initial render + async snapshot fetch
  render();
  void refresh();

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = undefined;
    }
    try {
      unsubscribeContext?.();
    } catch {
      // Ignore cleanup error
    }
    root.replaceChildren();
  }

  return {
    refresh,
    getActiveTab,
    setActiveTab,
    dispose
  };
}

// ============================================================================
// Inline SVG CWV Chart Builder (strictly DOM/SVG NS, numeric attributes only)
// ============================================================================

function buildCwvSvgChart(snapshots: CwvSnapshotRow[]): SVGSVGElement {
  const width = 640;
  const height = 200;
  const svg = svgNode("svg", {
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": "Core Web Vitals 与 PageSpeed 趋势图"
  });
  svg.setAttribute("class", "seo-cwv-svg");

  const items = snapshots.slice(-12);
  const count = items.length;

  // Left chart: Lighthouse Performance & SEO scores (0..100)
  const leftX = 34;
  const leftW = 266;
  const topY = 26;
  const plotH = 136;
  const bottomY = topY + plotH;

  const leftTitle = svgNode("text", { x: leftX, y: 14, fill: "currentColor", "font-size": 11, "font-weight": 600 });
  leftTitle.textContent = "Lighthouse 评分 (0 - 100)";
  svg.append(leftTitle);

  for (const tick of [0, 50, 90, 100]) {
    const y = Number((bottomY - (tick / 100) * plotH).toFixed(1));
    svg.append(
      svgNode("line", {
        x1: leftX,
        y1: y,
        x2: leftX + leftW,
        y2: y,
        stroke: tick === 90 ? "var(--seo-ok-solid)" : "var(--seo-border)",
        "stroke-width": tick === 90 ? 1 : 0.8,
        ...(tick === 90 ? { "stroke-dasharray": "3 3" } : {})
      })
    );
    const label = svgNode("text", {
      x: leftX - 5,
      y: y + 3,
      "text-anchor": "end",
      fill: "var(--seo-text-muted)",
      "font-size": 9.5
    });
    label.textContent = String(tick);
    svg.append(label);
  }

  const slotW = leftW / Math.max(count, 1);
  const barW = Math.max(4, Math.min(12, Math.floor((slotW - 6) / 2)));

  items.forEach((row, index) => {
    const centerX = leftX + slotW * index + slotW / 2;
    const perf = clampScore(row.scores?.performance);
    const seo = clampScore(row.scores?.seo);

    if (perf !== null) {
      const h = Number(((perf / 100) * plotH).toFixed(1));
      const rect = svgNode("rect", {
        x: Number((centerX - barW - 1).toFixed(1)),
        y: Number((bottomY - h).toFixed(1)),
        width: barW,
        height: Math.max(1, h),
        rx: 2,
        fill: "var(--seo-accent)"
      });
      const tip = svgNode("title");
      tip.textContent = `${formatShortDate(row.recordedAt)} (${row.strategy}) Perf: ${perf} · ${row.url}`;
      rect.append(tip);
      svg.append(rect);
    }

    if (seo !== null) {
      const h = Number(((seo / 100) * plotH).toFixed(1));
      const rect = svgNode("rect", {
        x: Number((centerX + 1).toFixed(1)),
        y: Number((bottomY - h).toFixed(1)),
        width: barW,
        height: Math.max(1, h),
        rx: 2,
        fill: "var(--seo-ok-solid)"
      });
      const tip = svgNode("title");
      tip.textContent = `${formatShortDate(row.recordedAt)} (${row.strategy}) SEO: ${seo} · ${row.url}`;
      rect.append(tip);
      svg.append(rect);
    }

    if (count <= 6 || index === 0 || index === count - 1 || index % 2 === 0) {
      const xLabel = svgNode("text", {
        x: Number(centerX.toFixed(1)),
        y: bottomY + 15,
        "text-anchor": "middle",
        fill: "var(--seo-text-muted)",
        "font-size": 9
      });
      xLabel.textContent = formatShortDate(row.recordedAt);
      svg.append(xLabel);
    }
  });

  // Right chart: LCP latency trend (ms)
  const rightX = 356;
  const rightW = 270;
  const lcpValues = items
    .map((r) => (typeof r.cwv?.lcpMs === "number" && Number.isFinite(r.cwv.lcpMs) ? r.cwv.lcpMs : null));
  const maxObservedLcp = lcpValues.reduce<number>((acc, val) => (val !== null && val > acc ? val : acc), 0);
  const maxScaleLcp = Math.max(4500, Math.ceil(maxObservedLcp / 1000) * 1000);

  const rightTitle = svgNode("text", { x: rightX, y: 14, fill: "currentColor", "font-size": 11, "font-weight": 600 });
  rightTitle.textContent = "LCP 耗时趋势 (ms)";
  svg.append(rightTitle);

  const lcpTicks = [0, 2500, 4000, maxScaleLcp].filter((val, idx, arr) => val <= maxScaleLcp && arr.indexOf(val) === idx);
  for (const tick of lcpTicks) {
    const y = Number((bottomY - (tick / maxScaleLcp) * plotH).toFixed(1));
    const isGoodLine = tick === 2500;
    const isPoorLine = tick === 4000;
    svg.append(
      svgNode("line", {
        x1: rightX,
        y1: y,
        x2: rightX + rightW,
        y2: y,
        stroke: isGoodLine ? "var(--seo-ok-solid)" : isPoorLine ? "var(--seo-danger-solid)" : "var(--seo-border)",
        "stroke-width": isGoodLine || isPoorLine ? 1 : 0.8,
        ...(isGoodLine || isPoorLine ? { "stroke-dasharray": "3 3" } : {})
      })
    );
    const label = svgNode("text", {
      x: rightX - 5,
      y: y + 3,
      "text-anchor": "end",
      fill: "var(--seo-text-muted)",
      "font-size": 9.5
    });
    label.textContent = tick === 0 ? "0" : `${(tick / 1000).toFixed(1)}s`;
    svg.append(label);
  }

  const points: Array<{ x: number; y: number; val: number; row: CwvSnapshotRow }> = [];
  items.forEach((row, index) => {
    const x =
      count === 1
        ? rightX + rightW / 2
        : rightX + 10 + ((rightW - 20) * index) / (count - 1);
    const val = lcpValues[index] ?? null;
    if (val !== null) {
      const clamped = Math.max(0, Math.min(maxScaleLcp, val));
      const y = bottomY - (clamped / maxScaleLcp) * plotH;
      points.push({ x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), val, row });
    }
    if (count <= 6 || index === 0 || index === count - 1 || index % 2 === 0) {
      const xLabel = svgNode("text", {
        x: Number(x.toFixed(1)),
        y: bottomY + 15,
        "text-anchor": "middle",
        fill: "var(--seo-text-muted)",
        "font-size": 9
      });
      xLabel.textContent = formatShortDate(row.recordedAt);
      svg.append(xLabel);
    }
  });

  if (points.length >= 2) {
    svg.append(
      svgNode("polyline", {
        points: points.map((p) => `${p.x},${p.y}`).join(" "),
        fill: "none",
        stroke: "var(--seo-warn-solid)",
        "stroke-width": 2,
        "stroke-linecap": "round",
        "stroke-linejoin": "round"
      })
    );
  }

  for (const pt of points) {
    const color =
      pt.val <= 2500 ? "var(--seo-ok-solid)" : pt.val <= 4000 ? "var(--seo-warn-solid)" : "var(--seo-danger-solid)";
    const circle = svgNode("circle", {
      cx: pt.x,
      cy: pt.y,
      r: 3.6,
      fill: color,
      stroke: "var(--seo-surface-elevated)",
      "stroke-width": 1.2
    });
    const tip = svgNode("title");
    tip.textContent = `${formatShortDate(pt.row.recordedAt)} LCP: ${formatMs(pt.val)} · INP: ${formatMs(pt.row.cwv?.inpMs)} · CLS: ${formatCls(pt.row.cwv?.cls)}`;
    circle.append(tip);
    svg.append(circle);
  }

  if (points.length === 0) {
    const noneLabel = svgNode("text", {
      x: rightX + rightW / 2,
      y: topY + plotH / 2,
      "text-anchor": "middle",
      fill: "var(--seo-text-muted)",
      "font-size": 11
    });
    noneLabel.textContent = "快照未包含 LCP 数值";
    svg.append(noneLabel);
  }

  return svg;
}

// ============================================================================
// Pure Helpers & Formatting
// ============================================================================

function buildEmptyState(options: {
  icon: IconName;
  title: string;
  description: string;
  primaryAction?: HTMLElement;
}): HTMLElement {
  const box = el("div", "seo-empty");
  const iconWrap = el("div", "seo-empty-icon");
  iconWrap.append(createIcon(options.icon, 20));
  box.append(iconWrap, el("strong", "", options.title), el("p", "", options.description));
  if (options.primaryAction) {
    box.append(options.primaryAction);
  }
  return box;
}

function kvItem(label: string, value: string, mono = false): HTMLElement {
  const box = el("div", "seo-kv-item");
  box.append(el("span", "seo-kv-label", label), el("span", mono ? "seo-kv-value seo-mono" : "seo-kv-value", value));
  return box;
}

function kvPillItem(label: string, pillText: string, tone: PillTone): HTMLElement {
  const box = el("div", "seo-kv-item");
  box.append(el("span", "seo-kv-label", label));
  const row = el("div");
  row.append(createPill(pillText, tone));
  box.append(row);
  return box;
}

function kvCustomItem(label: string, content: HTMLElement): HTMLElement {
  const box = el("div", "seo-kv-item");
  box.append(el("span", "seo-kv-label", label), content);
  return box;
}

function legendItem(label: string, colorVar: string): HTMLElement {
  const item = el("span", "seo-legend-item");
  const swatch = el("span", "seo-legend-swatch");
  swatch.style.background = colorVar;
  item.append(swatch, document.createTextNode(label));
  return item;
}

function textField(options: {
  name: string;
  label: string;
  value: string;
  placeholder?: string;
  hint?: string;
  disabled?: boolean;
  onInput: (val: string) => void;
}): HTMLElement {
  const field = el("label", "seo-field");
  field.append(el("span", "seo-field-label", options.label));
  const input = el("input", "seo-input");
  input.type = "text";
  input.name = options.name;
  input.value = options.value;
  if (options.placeholder) input.placeholder = options.placeholder;
  input.disabled = Boolean(options.disabled);
  input.addEventListener("input", () => options.onInput(input.value));
  field.append(input);
  if (options.hint) field.append(el("span", "seo-field-hint", options.hint));
  return field;
}

function numberField(options: {
  name: string;
  label: string;
  value: string;
  min: number;
  max: number;
  step: number;
  hint?: string;
  disabled?: boolean;
  onInput: (val: string) => void;
}): HTMLElement {
  const field = el("label", "seo-field");
  field.append(el("span", "seo-field-label", options.label));
  const input = el("input", "seo-input seo-num");
  input.type = "number";
  input.name = options.name;
  input.value = options.value;
  input.min = String(options.min);
  input.max = String(options.max);
  input.step = String(options.step);
  input.disabled = Boolean(options.disabled);
  input.addEventListener("input", () => options.onInput(input.value));
  field.append(input);
  if (options.hint) field.append(el("span", "seo-field-hint", options.hint));
  return field;
}

function normalizeSnapshot(raw: WorkbenchSnapshot): WorkbenchSnapshot {
  const settings: SeoSettings = {
    ...DEFAULT_SETTINGS_FALLBACK,
    ...(raw && typeof raw === "object" && raw.settings ? raw.settings : {})
  };
  return {
    schemaVersion: 1,
    generatedAt: typeof raw?.generatedAt === "string" ? raw.generatedAt : new Date().toISOString(),
    seoDir: raw?.seoDir === "seo" ? "seo" : ".seo",
    settings,
    siteProfile: raw?.siteProfile ?? null,
    latestStaticAudit: raw?.latestStaticAudit ?? null,
    latestRuntimeAudit: raw?.latestRuntimeAudit ?? null,
    cwvSnapshots: Array.isArray(raw?.cwvSnapshots) ? raw.cwvSnapshots : [],
    articles: Array.isArray(raw?.articles) ? raw.articles : [],
    calendar: raw?.calendar ?? null,
    publishReceipts: Array.isArray(raw?.publishReceipts) ? raw.publishReceipts : [],
    indexingReceipts: Array.isArray(raw?.indexingReceipts) ? raw.indexingReceipts : [],
    unconfirmedPublishes: Array.isArray(raw?.unconfirmedPublishes) ? raw.unconfirmedPublishes : [],
    keywordsSummary: raw?.keywordsSummary ?? {
      clusterCount: 0,
      assignedCount: 0,
      plannedCount: 0,
      refreshNeededCount: 0
    },
    redirectsSummary: raw?.redirectsSummary ?? { ruleCount: 0 },
    crawlGraphSummary: raw?.crawlGraphSummary ?? null,
    rankingSummary: raw?.rankingSummary ?? {
      rowCount: 0,
      totalClicks: 0,
      totalImpressions: 0
    },
    ...(typeof raw?.latestReportPath === "string" ? { latestReportPath: raw.latestReportPath } : {})
  };
}

function collectPriorityIssues(
  staticAudit: AuditSummary | null,
  runtimeAudit: AuditSummary | null
): Array<{ issue: AuditFinding; source: "static" | "runtime" }> {
  const combined: Array<{ issue: AuditFinding; source: "static" | "runtime" }> = [];
  if (staticAudit && Array.isArray(staticAudit.issues)) {
    for (const issue of staticAudit.issues) {
      if (issue.severity === "P0" || issue.severity === "P1" || issue.severity === "P2") {
        combined.push({ issue, source: "static" });
      }
    }
  }
  if (runtimeAudit && Array.isArray(runtimeAudit.issues)) {
    for (const issue of runtimeAudit.issues) {
      if (issue.severity === "P0" || issue.severity === "P1" || issue.severity === "P2") {
        combined.push({ issue, source: "runtime" });
      }
    }
  }
  combined.sort((a, b) => SEVERITY_ORDER[a.issue.severity] - SEVERITY_ORDER[b.issue.severity]);
  return combined;
}

function deriveCsrGapIndicator(runtimeAudit: AuditSummary | null): { label: string; tone: PillTone; detail: string } {
  if (!runtimeAudit) {
    return { label: "未观测 CSR", tone: "muted", detail: "尚未运行运行态 DOM 审计" };
  }
  const extra = runtimeAudit as AuditSummary & {
    csrHydrationGap?: { csrOnlyDetected?: boolean; diagnosis?: string };
  };
  if (extra.csrHydrationGap && typeof extra.csrHydrationGap === "object") {
    if (extra.csrHydrationGap.csrOnlyDetected) {
      return {
        label: "检测到 CSR 缺口",
        tone: "danger",
        detail: extra.csrHydrationGap.diagnosis ?? "原始 HTML 缺少正文内容，仅客户端水合后可见"
      };
    }
    return {
      label: "首屏 SSR 一致",
      tone: "ok",
      detail: extra.csrHydrationGap.diagnosis ?? "原始 HTML 与渲染 DOM 内容一致"
    };
  }
  const hasCsrIssue = Array.isArray(runtimeAudit.issues) && runtimeAudit.issues.some((i) => /csr/i.test(i.rule));
  if (hasCsrIssue) {
    return { label: "存在 CSR 风险", tone: "warn", detail: "运行态审计报告了 CSR 相关告警" };
  }
  return { label: "未对比原始 HTML", tone: "muted", detail: "运行态审计未传入 rawHtml 对照" };
}

function matchesArticleStatusFilter(article: WorkbenchArticleItem, filter: ArticleFilterId): boolean {
  if (filter === "all") return true;
  if (filter === "published_group") {
    return (
      article.status === "published" ||
      article.status === "published_pending_verify" ||
      article.status === "indexing_submitted"
    );
  }
  return article.status === filter;
}

function filterArticles(
  articles: WorkbenchArticleItem[],
  filter: ArticleFilterId,
  searchRaw: string
): WorkbenchArticleItem[] {
  const query = searchRaw.trim().toLowerCase();
  return articles.filter((article) => {
    if (!matchesArticleStatusFilter(article, filter)) return false;
    if (!query) return true;
    return (
      article.title.toLowerCase().includes(query) ||
      article.slug.toLowerCase().includes(query) ||
      article.targetKeyword.toLowerCase().includes(query) ||
      article.articleId.toLowerCase().includes(query)
    );
  });
}

function buildGuardrailBadge(article: WorkbenchArticleItem): HTMLSpanElement {
  if (!article.guardrails) return createPill("未质检", "muted");
  if (!article.guardrails.passed || article.guardrails.blockerCount > 0) {
    return createPill(`阻断 ${article.guardrails.blockerCount}`, "danger");
  }
  if (article.guardrails.warningCount > 0) {
    return createPill(`通过 · 警告 ${article.guardrails.warningCount}`, "warn");
  }
  return createPill("护栏通过", "ok");
}

function collectScheduledRows(snap: WorkbenchSnapshot | null): ScheduledRow[] {
  if (!snap) return [];
  const byId = new Map<string, ScheduledRow>();

  for (const article of snap.articles) {
    if (article.publishAt || article.automationJobId || article.status === "scheduled") {
      byId.set(article.articleId, {
        articleId: article.articleId,
        title: article.title,
        publishAt: article.publishAt ?? "",
        timezone: article.timezone ?? snap.settings.timezone,
        adapterId: article.adapterId ?? "",
        automationJobId: article.automationJobId ?? "",
        status: article.status
      });
    }
  }

  for (const entry of snap.calendar?.entries ?? []) {
    if (!entry.publishAt && !entry.automationJobId && entry.status !== "scheduled") continue;
    if (byId.has(entry.articleId)) continue;
    byId.set(entry.articleId, {
      articleId: entry.articleId,
      title: entry.title,
      publishAt: entry.publishAt ?? "",
      timezone: entry.timezone ?? snap.settings.timezone,
      adapterId: entry.adapterId ?? "",
      automationJobId: entry.automationJobId ?? "",
      status: entry.status
    });
  }

  return [...byId.values()].sort((a, b) => a.publishAt.localeCompare(b.publishAt));
}

function settingsToFormDraft(settings: SeoSettings): SettingsFormDraft {
  return {
    seoDir: settings.seoDir === "seo" ? "seo" : ".seo",
    siteId: settings.siteId ?? "",
    primaryDomain: settings.primaryDomain ?? "",
    defaultLocale: settings.defaultLocale,
    timezone: settings.timezone,
    maxPostsPerDay: String(settings.maxPostsPerDay),
    maxKeywordDensityPct: String(settings.maxKeywordDensityPct),
    blockerKeywordDensityPct: String(settings.blockerKeywordDensityPct),
    similarityBlockerThreshold: String(settings.similarityBlockerThreshold),
    approvalWindowHours: String(settings.approvalWindowHours),
    dryRunDefault: Boolean(settings.dryRunDefault)
  };
}

function mergeSettingsValues(base: SeoSettings, rawValues: Record<string, PluginJsonValue> | undefined): SeoSettings {
  const values = rawValues ?? {};
  return {
    seoDir: values.seoDir === "seo" ? "seo" : values.seoDir === ".seo" ? ".seo" : base.seoDir,
    ...(typeof values.siteId === "string" && values.siteId.trim()
      ? { siteId: values.siteId.trim() }
      : base.siteId
        ? { siteId: base.siteId }
        : {}),
    ...(typeof values.primaryDomain === "string" && values.primaryDomain.trim()
      ? { primaryDomain: values.primaryDomain.trim() }
      : base.primaryDomain
        ? { primaryDomain: base.primaryDomain }
        : {}),
    defaultLocale:
      typeof values.defaultLocale === "string" && values.defaultLocale.trim()
        ? values.defaultLocale.trim()
        : base.defaultLocale,
    timezone:
      typeof values.timezone === "string" && values.timezone.trim() ? values.timezone.trim() : base.timezone,
    maxPostsPerDay:
      typeof values.maxPostsPerDay === "number" && Number.isFinite(values.maxPostsPerDay)
        ? values.maxPostsPerDay
        : base.maxPostsPerDay,
    maxKeywordDensityPct:
      typeof values.maxKeywordDensityPct === "number" && Number.isFinite(values.maxKeywordDensityPct)
        ? values.maxKeywordDensityPct
        : base.maxKeywordDensityPct,
    blockerKeywordDensityPct:
      typeof values.blockerKeywordDensityPct === "number" && Number.isFinite(values.blockerKeywordDensityPct)
        ? values.blockerKeywordDensityPct
        : base.blockerKeywordDensityPct,
    similarityBlockerThreshold:
      typeof values.similarityBlockerThreshold === "number" && Number.isFinite(values.similarityBlockerThreshold)
        ? values.similarityBlockerThreshold
        : base.similarityBlockerThreshold,
    approvalWindowHours:
      typeof values.approvalWindowHours === "number" && Number.isFinite(values.approvalWindowHours)
        ? values.approvalWindowHours
        : base.approvalWindowHours,
    dryRunDefault: typeof values.dryRunDefault === "boolean" ? values.dryRunDefault : base.dryRunDefault
  };
}

function validateSettingsDraft(
  draft: SettingsFormDraft
): { ok: true; values: { [key: string]: PluginJsonValue } } | { ok: false; error: string } {
  const seoDir: SeoDirectoryName = draft.seoDir === "seo" ? "seo" : ".seo";
  const siteId = draft.siteId.trim();
  const primaryDomain = draft.primaryDomain.trim();
  const defaultLocale = draft.defaultLocale.trim();
  const timezone = draft.timezone.trim();

  if (siteId.length > 128) {
    return { ok: false, error: "siteId 长度不能超过 128 个字符。" };
  }
  if (primaryDomain) {
    if (primaryDomain.length < 4 || primaryDomain.length > 2048) {
      return { ok: false, error: "primaryDomain 长度需在 4 到 2048 个字符之间。" };
    }
    try {
      const parsed = new URL(primaryDomain);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return { ok: false, error: "primaryDomain 必须使用 HTTP 或 HTTPS 协议。" };
      }
    } catch {
      return { ok: false, error: "primaryDomain 不是合法的 URL 格式。" };
    }
  }
  if (defaultLocale.length < 2 || defaultLocale.length > 32) {
    return { ok: false, error: "defaultLocale 需为 2 到 32 个字符的语言标签（如 zh-CN）。" };
  }
  if (timezone.length < 1 || timezone.length > 80) {
    return { ok: false, error: "timezone 不能为空且长度不得超过 80 个字符。" };
  }

  const maxPostsPerDay = Number(draft.maxPostsPerDay);
  if (!Number.isInteger(maxPostsPerDay) || maxPostsPerDay < 1 || maxPostsPerDay > 50) {
    return { ok: false, error: "maxPostsPerDay 必须为 1 到 50 之间的整数。" };
  }

  const maxKeywordDensityPct = Number(draft.maxKeywordDensityPct);
  if (!Number.isFinite(maxKeywordDensityPct) || maxKeywordDensityPct < 0.5 || maxKeywordDensityPct > 10) {
    return { ok: false, error: "maxKeywordDensityPct 必须在 0.5 到 10 之间。" };
  }

  const blockerKeywordDensityPct = Number(draft.blockerKeywordDensityPct);
  if (!Number.isFinite(blockerKeywordDensityPct) || blockerKeywordDensityPct < 1 || blockerKeywordDensityPct > 15) {
    return { ok: false, error: "blockerKeywordDensityPct 必须在 1 到 15 之间。" };
  }
  if (blockerKeywordDensityPct < maxKeywordDensityPct) {
    return { ok: false, error: "阻断关键词密度阈值（blockerKeywordDensityPct）不能低于警告阈值。" };
  }

  const similarityBlockerThreshold = Number(draft.similarityBlockerThreshold);
  if (
    !Number.isFinite(similarityBlockerThreshold) ||
    similarityBlockerThreshold < 0.1 ||
    similarityBlockerThreshold > 1
  ) {
    return { ok: false, error: "similarityBlockerThreshold 必须在 0.1 到 1.0 之间。" };
  }

  const approvalWindowHours = Number(draft.approvalWindowHours);
  if (!Number.isInteger(approvalWindowHours) || approvalWindowHours < 1 || approvalWindowHours > 720) {
    return { ok: false, error: "approvalWindowHours 必须为 1 到 720 之间的整数。" };
  }

  const values: { [key: string]: PluginJsonValue } = {
    seoDir,
    defaultLocale,
    timezone,
    maxPostsPerDay,
    maxKeywordDensityPct,
    blockerKeywordDensityPct,
    similarityBlockerThreshold,
    approvalWindowHours,
    dryRunDefault: Boolean(draft.dryRunDefault)
  };
  if (siteId) values.siteId = siteId;
  if (primaryDomain) values.primaryDomain = primaryDomain;

  return { ok: true, values };
}

function isRevisionConflictError(error: unknown, message: string): boolean {
  const code =
    error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
  return /revision|conflict|stale|mismatch|outdated/i.test(`${code} ${message}`);
}

function extractStoredTab(raw: PluginJsonValue): WorkbenchTabId | undefined {
  const candidate =
    typeof raw === "string"
      ? raw
      : raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.value === "string"
        ? raw.value
        : undefined;
  if (candidate === "overview" || candidate === "articles" || candidate === "ledger" || candidate === "settings") {
    return candidate;
  }
  return undefined;
}

function buildPagespeedPrompt(snap: WorkbenchSnapshot): string {
  const domain = snap.siteProfile?.primaryDomain ?? snap.settings.primaryDomain;
  if (domain) {
    return `请调用 PluginCoTreeSeoAuditPagespeed 对 ${domain} 执行移动端（mobile）PageSpeed Insights 与 Core Web Vitals 检测，并保存 CWV 快照。`;
  }
  return "请调用 PluginCoTreeSeoAuditPagespeed 对目标公网页面执行 PageSpeed Insights 与 Core Web Vitals 检测并保存快照（请向我确认待测公网 URL）。";
}

function buildFixIssuePrompt(issue: AuditFinding, source: "static" | "runtime"): string {
  const location = issue.ownerFile ?? issue.file ?? issue.url ?? "当前站点相关文件";
  return [
    `请帮我修复以下 ${source === "static" ? "静态" : "运行态"} SEO 审计问题：`,
    `- 问题 ID：[${issue.severity}] ${issue.rule} (${issue.id})`,
    `- 目标位置：${location}${issue.line ? `:${issue.line}` : ""}`,
    `- 证据：${issue.evidence}`,
    `- 建议修改：${issue.proposedChange}`,
    `- 验收标准：${issue.acceptance}`,
    "请在修改前先确认基线，完成最小框架原生改动后通过构建与复查工具验证。"
  ].join("\n");
}

function buildReconcilePrompt(item: {
  articleId: string;
  title: string;
  releaseId?: string;
  idempotencyKey?: string;
  evidence: string;
  remoteProbeHint: string;
  nextAction: string;
}): string {
  return [
    `请对处于 publish_unconfirmed 状态的 SEO 文章执行发布对账（禁止盲目重复发布）：`,
    `- 文章：${item.title} (${item.articleId})`,
    ...(item.releaseId ? [`- releaseId：${item.releaseId}`] : []),
    ...(item.idempotencyKey ? [`- idempotencyKey：${item.idempotencyKey}`] : []),
    `- 当前证据：${item.evidence}`,
    `- 远端核查提示：${item.remoteProbeHint}`,
    "请先核实远端实际状态，再调用 PluginCoTreeSeoPublishExecute(action=\"reconcile_unconfirmed\") 写入对账结论。"
  ].join("\n");
}

function shortenHash(hash: string): string {
  if (hash.length <= 20) return hash;
  return `${hash.slice(0, 15)}…${hash.slice(-4)}`;
}

function formatDomainLabel(urlOrDomain: string | undefined): string {
  if (!urlOrDomain) return "";
  try {
    return new URL(urlOrDomain).host || urlOrDomain;
  } catch {
    return urlOrDomain;
  }
}

function formatShortTime(iso: string | undefined): string {
  if (!iso) return "—";
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  if (match) return `${match[1]} ${match[2]}`;
  return iso.slice(0, 16);
}

function formatShortDate(iso: string | undefined): string {
  if (!iso) return "—";
  if (iso.length >= 10) return iso.slice(5, 10);
  return iso;
}

function clampScore(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatScore(value: number | null | undefined): string {
  const s = clampScore(value);
  return s === null ? "—" : String(s);
}

function formatMs(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (value >= 1000) return `${(value / 1000).toFixed(2)}s`;
  return `${Math.round(value)}ms`;
}

function formatCls(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(3);
}

function lcpTone(value: number | null | undefined): PillTone {
  if (typeof value !== "number" || !Number.isFinite(value)) return "muted";
  if (value <= 2500) return "ok";
  if (value <= 4000) return "warn";
  return "danger";
}

function inpTone(value: number | null | undefined): PillTone {
  if (typeof value !== "number" || !Number.isFinite(value)) return "muted";
  if (value <= 200) return "ok";
  if (value <= 500) return "warn";
  return "danger";
}

function clsTone(value: number | null | undefined): PillTone {
  if (typeof value !== "number" || !Number.isFinite(value)) return "muted";
  if (value <= 0.1) return "ok";
  if (value <= 0.25) return "warn";
  return "danger";
}

function scoreTone(value: number | null | undefined): PillTone {
  const s = clampScore(value);
  if (s === null) return "muted";
  if (s >= 90) return "ok";
  if (s >= 50) return "warn";
  return "danger";
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// ============================================================================
// Auto-bootstrap when mounted inside CoTree Custom View host webview
// ============================================================================

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  "cotreePluginView" in globalThis
) {
  const appRoot = document.getElementById("app");
  if (appRoot) {
    const client = createPluginViewClient();
    const handle = mountSeoWorkbench(appRoot, client);
    window.addEventListener("beforeunload", () => handle.dispose(), { once: true });
  }
}
