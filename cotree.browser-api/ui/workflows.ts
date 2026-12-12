/// <reference lib="dom" />
import { WORKFLOW_TEST_PRESETS } from "./agent-prompt.js";
import { icon, type IconName } from "./icons.js";
import {
  extractPathname,
  formatDuration,
  generateCurlSnippet,
  methodTone,
  newRequestId,
  statusTone
} from "./snippets.js";
import {
  actionLabel,
  formatGapReason,
  groupCapture,
  parseVariablesText,
  serializeVariables,
  stepPrimaryIcon,
  type CaptureEvent,
  type Step,
  type WorkflowEdit,
  type WorkflowVariable
} from "./workflow-model.js";

type Capture = {
  id: string;
  title: string;
  state: string;
  reason?: string;
  persistent: boolean;
  sequence: number;
  durableSeq: number;
  counts?: { actions: number; requests: number };
  storageError?: string;
};

type Workflow = {
  revision: string;
  digest: string;
  data: {
    workflowId: string;
    captureId: string;
    title: string;
    edits: WorkflowEdit[];
    variables: WorkflowVariable[];
    expectedOutput: string;
    throughSequence: number;
  };
};

type Target = {
  sessionId: string;
  tabId: string;
  profile: string;
  title: string;
  url: string;
  ready: boolean;
  busy: boolean;
  capture?: Capture;
};

type Reference = {
  resourceId: string;
  revision: string;
  digest: string;
  label: string;
  summary: string;
  input: Record<string, string>;
};

type SamplePayload = {
  apiId?: string;
  profile?: string;
  method: string;
  url: string;
  origin?: string;
  headers?: Record<string, string>;
  body?: unknown;
  contentType?: string;
  replayable?: boolean;
  reason?: string;
  sampleRef?: { captureId: string; requestId: string; digest: string };
};

type ReplayReceipt = {
  ok?: boolean;
  status?: number | null;
  authRequired?: boolean;
  redirectBlocked?: boolean;
  effect?: string;
  elapsedMs?: number;
  data?: unknown;
  message?: string;
};

type Options = {
  root: HTMLElement;
  command<T>(input: Record<string, unknown>): Promise<T>;
  host<T>(id: string, input?: Record<string, unknown>): Promise<T>;
  notice(message: string, error?: boolean): void;
  onBadgeChange?(info: { text: string; live?: boolean }): void;
};

export function createWorkflowPanel({ root, command, host, notice, onBadgeChange }: Options) {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const btn = (
    text: string,
    action: () => void,
    variant = "wb-btn wb-btn-outline wb-btn-sm",
    iconName?: IconName
  ) => {
    const node = el("button", undefined, variant);
    node.type = "button";
    if (iconName) node.append(icon(iconName, 12));
    node.append(document.createTextNode(text));
    node.onclick = action;
    return node;
  };
  const inputEl = (placeholder: string, value = "") => {
    const node = el("input", undefined, "wb-input");
    node.placeholder = placeholder;
    node.setAttribute("aria-label", placeholder);
    node.value = value;
    return node;
  };
  const selectEl = (label: string, choices: { value: string; text: string }[], className = "wb-select") => {
    const node = el("select", undefined, className);
    node.setAttribute("aria-label", label);
    for (const choice of choices) {
      const option = el("option", choice.text);
      option.value = choice.value;
      node.append(option);
    }
    return node;
  };

  async function copyText(text: string, okMsg: string) {
    try {
      await navigator.clipboard.writeText(text);
      notice(okMsg);
    } catch {
      notice("无法访问剪贴板，请直接选中样本内容复制。", true);
    }
  }

  let ready = false;
  let busy = false;
  let shown = false;
  let capture: Capture | undefined;
  let targets: Target[] = [];
  let events: CaptureEvent[] = [];
  let cursor = 0;
  let more = false;
  let hostVisible = false;
  let refreshPending = false;
  let targetFailures = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let targetRefresh: Promise<void> | undefined;

  let edits: WorkflowEdit[] = [];
  let saved: Workflow | undefined;
  let selectedStep: string | undefined;
  let inspectedRequestId: string | undefined;
  let inspectedSample: SamplePayload | undefined;
  let inspectedReplay: ReplayReceipt | undefined;
  let requestLimit = 30;
  let pageLimit = 30;
  let draftDirty = false;
  let captures: Capture[] = [];
  let nextCaptureOffset: number | undefined;
  let cardHandoff = true;
  let variableRows: WorkflowVariable[] = [];

  const references = new Map<string, Reference>();
  const checked = new Set<string>();
  let selectionMode: "steps" | "requests" = "steps";

  // Form fields for workflow settings
  const title = inputEl("流程名称（例如：订单查询回归测试）");
  const expectation = el("textarea", undefined, "wb-textarea");
  expectation.rows = 2;
  expectation.placeholder = "例如：页面显示目标客户订单且列表总数为 42";
  expectation.setAttribute("aria-label", "期望结果");
  const variablesHidden = el("textarea", undefined, "wb-textarea");
  variablesHidden.hidden = true;
  variablesHidden.setAttribute("aria-label", "流程变量");
  const variableList = el("div", undefined, "wf-var-list");

  title.oninput = () => { draftDirty = true; };
  expectation.oninput = () => { draftDirty = true; };

  function syncVariablesFromRows() {
    variablesHidden.value = serializeVariables(variableRows);
    draftDirty = true;
  }

  function renderVariableRows() {
    variableList.replaceChildren();
    if (!variableRows.length) {
      const hint = el("div", "暂无参数化变量。点击「+ 添加变量」声明测试时可替换的输入（如 customer）。", "wb-kv-empty");
      variableList.append(hint);
      return;
    }
    variableRows.forEach((item, index) => {
      const line = el("div", undefined, "wf-var-row");
      const nameInput = inputEl("变量名（英文开头）", item.name);
      nameInput.classList.add("wb-mono");
      nameInput.oninput = () => {
        item.name = nameInput.value;
        syncVariablesFromRows();
      };
      const descInput = inputEl("用途说明（例如：本次查询客户）", item.description);
      descInput.classList.add("wf-var-desc");
      descInput.oninput = () => {
        item.description = descInput.value;
        syncVariablesFromRows();
      };
      const del = el("button", undefined, "wb-icon-btn");
      del.type = "button";
      del.title = "移除变量";
      del.setAttribute("aria-label", `移除变量 ${item.name || index + 1}`);
      del.append(icon("x", 12));
      del.onclick = () => {
        variableRows.splice(index, 1);
        syncVariablesFromRows();
        renderVariableRows();
      };
      line.append(nameInput, descInput, del);
      variableList.append(line);
    });
  }

  // Target selector & status (preserves exact test ARIA labels & IDs)
  const targetSelect = selectEl("选择要录制的标签页", [{ value: "", text: "正在加载浏览器标签…" }]);
  const capturesSelect = selectEl("选择已有录制", []);
  const targetStatus = el("p", "", "wf-status-line");
  targetStatus.id = "recording-target-status";
  targetStatus.setAttribute("role", "status");
  targetSelect.setAttribute("aria-describedby", targetStatus.id);

  const targetKey = (target: Target) => JSON.stringify([target.sessionId, target.tabId]);
  const canRecord = (target: Target | undefined) => !!target && target.ready && !target.busy && !target.capture;
  const selectedTarget = () => targets.find((target) => targetKey(target) === targetSelect.value);
  targetSelect.onchange = () => controls();

  const search = inputEl("搜索已加载步骤或接口");
  search.oninput = () => render();

  const stateBadge = el("span", "检查中", "wb-status-pill");
  const countsChip = el("span", "", "wb-meta-chip tabular-nums");
  const status = el("p", "正在检查录制能力…", "wf-status-line");
  const list = el("div", undefined, "wf-timeline");
  const revisions = el("div", undefined, "wb-stack");
  const footer = el("p", undefined, "wb-muted");

  const start = btn(
    "开始录制",
    () =>
      void run(async () => {
        if (!discardEdits()) return;
        const target = selectedTarget();
        if (!target || !canRecord(target)) throw new Error("请先选择就绪的内置浏览器标签。");
        await choose(
          await command<Capture>({
            action: "capture.start",
            sessionId: target.sessionId,
            tabId: target.tabId,
            title: title.value || target.title || "操作流程",
            requestId: newRequestId()
          })
        );
        notice("已开始录制所选标签。点击「前往浏览器操作」在网页中演示步骤；浏览器顶部可随时暂停或结束。");
      }),
    "wb-btn wb-btn-primary wb-btn-sm",
    "record"
  );

  const goBrowser = btn(
    "前往浏览器操作",
    () => void run(async () => { await host("cotree.browser-api.browser"); }),
    "wb-btn wb-btn-primary wb-btn-sm",
    "external"
  );

  const openBrowserInline = btn(
    "打开浏览器",
    () => void run(async () => { await host("cotree.browser-api.browser"); }),
    "wb-btn wb-btn-outline wb-btn-xs",
    "globe"
  );
  openBrowserInline.hidden = true;

  const pause = btn(
    "暂停",
    () => void manage(capture?.state === "paused" ? "capture.resume" : "capture.pause"),
    "wb-btn wb-btn-outline wb-btn-sm",
    "pause"
  );

  const stop = btn(
    "结束并保存录制",
    () => void manage("capture.stop"),
    "wb-btn wb-btn-danger wb-btn-sm",
    "square"
  );

  const markTitle = inputEl("手动步骤名称（可选）");
  markTitle.maxLength = 200;
  const markStartBtn = btn("开始步骤", () => mark("start"), "wb-btn wb-btn-outline wb-btn-xs", "flag");
  const markEndBtn = btn("结束步骤", () => mark("end"), "wb-btn wb-btn-ghost wb-btn-xs");
  const mark = (boundary: string) =>
    void run(async () => {
      if (capture) {
        await command({
          action: "capture.mark",
          captureId: capture.id,
          label: markTitle.value || "步骤",
          boundary,
          requestId: newRequestId()
        });
        await read();
      }
    });

  const refreshButton = btn(
    "刷新记录",
    () =>
      void run(async () => {
        await refresh();
        if (capture) await read();
      }),
    "wb-btn wb-btn-outline wb-btn-sm",
    "refresh"
  );

  const refreshTargetsButton = btn(
    "刷新标签页",
    () => void run(refreshTargets),
    "wb-btn wb-btn-outline wb-btn-sm",
    "refresh"
  );

  const moreButton = btn("加载后续事件", () => void run(read), "wb-btn wb-btn-outline wb-btn-sm");
  moreButton.hidden = true;

  const save = btn(
    "保存流程版本",
    () =>
      void run(async () => {
        saved = await command<Workflow>({ action: "workflow.save", ...definition() });
        draftDirty = false;
        notice("已保存固定版本；其他窗口的版本和旧附件均保留。");
        await listVersions();
      }),
    "wb-btn wb-btn-primary wb-btn-sm",
    "check"
  );

  const retry = btn(
    "重试保存录制",
    () =>
      void run(async () => {
        if (capture) {
          capture = await command<Capture>({ action: "capture.retain", captureId: capture.id });
          await read();
        }
      }),
    "wb-btn wb-btn-outline wb-btn-sm",
    "refresh"
  );

  const moreCaptures = btn(
    "加载更多录制",
    () =>
      void run(async () => {
        if (nextCaptureOffset !== undefined) await listCaptures(nextCaptureOffset);
      }),
    "wb-btn wb-btn-ghost wb-btn-xs"
  );

  const attachAll = btn("附加整个流程", () => void attach("workflow"), "wb-btn wb-btn-primary wb-btn-sm", "paperclip");
  const attachSelected = btn("附加所选", () => void attach(selectionMode), "wb-btn wb-btn-outline wb-btn-sm", "paperclip");

  const mode = selectEl(
    "选择类型",
    [
      { value: "steps", text: "选择步骤" },
      { value: "requests", text: "选择接口请求" }
    ],
    "wb-select wb-select-compact"
  );
  mode.onchange = () => {
    selectionMode = mode.value as typeof selectionMode;
    checked.clear();
    render();
  };

  const toggleAll = btn(
    "选择当前已显示项",
    () => {
      for (const step of displayedSteps().slice(0, pageLimit)) {
        if (selectionMode === "steps") checked.add(step.id);
        else if (!step.hidden) {
          for (const request of step.requests.slice(0, requestLimit)) {
            if (request.requestId) checked.add(request.requestId);
          }
        }
      }
      render();
    },
    "wb-btn wb-btn-outline wb-btn-xs"
  );

  const clearSelectionBtn = btn(
    "清空选择",
    () => {
      checked.clear();
      render();
    },
    "wb-btn wb-btn-outline wb-btn-xs"
  );

  const selectedCountChip = el("span", "0 项已选", "wb-status-pill tabular-nums");

  const deleteCapture = btn(
    "删除这份录制",
    () =>
      void run(async () => {
        if (!capture || !confirm("删除这份录制后，引用它的流程和历史附件将无法读取。确认删除？")) return;
        await command({ action: "capture.delete", captureId: capture.id });
        capture = undefined;
        events = [];
        inspectedRequestId = undefined;
        inspectedSample = undefined;
        inspectedReplay = undefined;
        await refresh();
        render();
      }),
    "wb-btn wb-btn-danger wb-btn-sm",
    "trash"
  );

  capturesSelect.onchange = () =>
    void run(async () => {
      if (!capturesSelect.value || !discardEdits()) {
        capturesSelect.value = capture?.id || "";
        return;
      }
      const item = captures.find((entry) => entry.id === capturesSelect.value);
      await choose(
        item?.state === "unavailable"
          ? item
          : await command<Capture>({ action: "capture.status", captureId: capturesSelect.value })
      );
    });

  // --- Assemble Layout ---
  const introCard = el("section", undefined, "wf-intro");
  const introSteps = el("div", undefined, "wf-intro-steps");
  introSteps.append(
    el("span", "1. 选标签录制", "wf-intro-pill"),
    el("span", "→", "wb-muted"),
    el("span", "2. 浏览器中演示", "wf-intro-pill"),
    el("span", "→", "wb-muted"),
    el("span", "3. 勾选步骤/接口发起测试", "wf-intro-pill")
  );
  introCard.append(
    introSteps,
    el("p", "录制所选标签的操作步骤与同步触发的接口，整理后附加给 Agent 复刻操作或执行自动化测试。", "wb-muted")
  );

  // Recorder Console Card
  const recorderCard = el("section", undefined, "wf-recorder-card");
  const recorderHead = el("div", undefined, "wf-recorder-head");
  const recorderTitle = el("div", undefined, "wb-row-tight");
  recorderTitle.append(el("h2", "录制控制台"), stateBadge);
  recorderHead.append(recorderTitle, countsChip);

  const targetRow = el("div", undefined, "wf-target-row");
  targetRow.append(targetSelect, refreshTargetsButton, start);

  const targetStatusRow = el("div", undefined, "wb-row-between");
  targetStatusRow.append(targetStatus, openBrowserInline);

  const liveControls = el("div", undefined, "wf-live-controls");
  liveControls.append(goBrowser, pause, stop, retry);

  const markBar = el("div", undefined, "wf-mark-bar");
  markBar.append(markTitle, markStartBtn, markEndBtn);

  const historyRow = el("div", undefined, "wf-history-row");
  historyRow.append(capturesSelect, refreshButton, moreCaptures);

  recorderCard.append(recorderHead, status, targetRow, targetStatusRow, liveControls, markBar, historyRow);

  // Sticky Handoff & Selection Bar
  const handoffBar = el("section", undefined, "workflow-handoff");
  const selectionRow = el("div", undefined, "wf-selection-row");
  selectionRow.append(mode, toggleAll, clearSelectionBtn, selectedCountChip);

  const handoffActions = el("div", undefined, "wf-handoff-actions");
  handoffActions.append(attachSelected, attachAll);

  const presetRow = el("div", undefined, "wb-preset-row");
  for (const preset of WORKFLOW_TEST_PRESETS) {
    const pBtn = el("button", undefined, "wb-preset-chip");
    pBtn.type = "button";
    pBtn.append(icon("sparkles", 11), document.createTextNode(preset.label));
    pBtn.onclick = () =>
      void attachWithTestPrompt(
        preset.id === "api-regression" && checked.size > 0 ? selectionMode : "workflow",
        preset.objective
      );
    presetRow.append(pBtn);
  }
  handoffBar.append(search, selectionRow, handoffActions, presetRow);

  // Structured Settings Disclosure
  const settings = el("details", undefined, "wb-disclosure");
  const settingsBody = el("div", undefined, "wb-disclosure-body");
  const addVarBtn = btn(
    "+ 添加变量",
    () => {
      variableRows.push({ name: "", description: "" });
      renderVariableRows();
    },
    "wb-btn wb-btn-ghost wb-btn-xs"
  );
  const varHead = el("div", undefined, "wb-row-between");
  varHead.append(el("span", "参数化测试变量", "wb-muted"), addVarBtn);
  const titleField = el("label", undefined, "wb-field");
  titleField.append(el("span", "流程名称"), title);
  const expectField = el("label", undefined, "wb-field");
  expectField.append(el("span", "期望结果 / 自动化测试断言条件"), expectation);
  settingsBody.append(titleField, varHead, variableList, variablesHidden, expectField, save);
  settings.append(el("summary", "流程名称、测试变量与断言条件"), settingsBody);

  // Revisions & Cleanup Disclosure
  const history = el("details", undefined, "wb-disclosure");
  const historyBody = el("div", undefined, "wb-disclosure-body");
  historyBody.append(revisions, deleteCapture);
  history.append(el("summary", "固定版本与清理"), historyBody);

  renderVariableRows();
  root.append(introCard, recorderCard, handoffBar, list, moreButton, footer, settings, history);

  function setButtonIconAndLabel(buttonEl: HTMLButtonElement, iconName: IconName, label: string) {
    buttonEl.replaceChildren(icon(iconName, 12), document.createTextNode(label));
  }

  function updateTabBadge() {
    if (!onBadgeChange) return;
    if (capture && ["starting", "recording", "paused", "stopping"].includes(capture.state)) {
      onBadgeChange({ text: capture.state === "paused" ? "暂停" : "录制中", live: capture.state === "recording" });
    } else if (captures.length > 0) {
      onBadgeChange({ text: String(captures.length), live: false });
    } else {
      onBadgeChange({ text: "", live: false });
    }
  }

  function controls() {
    root
      .querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement>(
        "input,button,select,textarea"
      )
      .forEach((node) => {
        node.disabled = busy || !ready;
      });
    start.disabled = busy || !ready || !canRecord(selectedTarget());
    targetSelect.disabled = busy || !ready || !targets.length;
    openBrowserInline.disabled = busy;
    openBrowserInline.hidden = targets.length > 0;
    goBrowser.disabled = busy;

    const isActiveCapture = !!capture && ["starting", "recording", "paused", "stopping"].includes(capture.state);
    const ended = !!capture && ["ended", "interrupted"].includes(capture.state);

    recorderCard.dataset.recording = String(capture?.state === "recording");
    introCard.hidden = !!capture;
    liveControls.hidden = !isActiveCapture && !capture?.storageError;
    markBar.hidden = capture?.state !== "recording";
    goBrowser.hidden = !isActiveCapture;
    handoffBar.hidden = !capture || capture.state === "unavailable";
    settings.hidden = !capture || capture.state === "unavailable";

    pause.disabled =
      busy ||
      !capture ||
      !(capture.state === "recording" || (capture.state === "paused" && capture.reason === "user_paused"));
    setButtonIconAndLabel(
      pause,
      capture?.state === "paused" ? "play" : "pause",
      capture?.state === "paused" ? "继续录制" : "暂停"
    );

    stop.disabled = busy || !capture || !["starting", "recording", "paused"].includes(capture.state);
    for (const node of [save, attachAll, attachSelected]) {
      node.disabled = busy || !ended || !capture?.persistent;
    }
    attachSelected.disabled ||= checked.size === 0;
    presetRow.hidden = !ended || !capture?.persistent;
    presetRow.querySelectorAll<HTMLButtonElement>("button").forEach((b) => {
      b.disabled = busy || !ended || !capture?.persistent;
    });

    deleteCapture.disabled = busy || !(ended || capture?.state === "unavailable");
    retry.hidden = !capture?.storageError;
    retry.disabled = busy || !ended || !capture?.persistent;
    moreCaptures.hidden = nextCaptureOffset === undefined;
    moreButton.hidden = !capture || !more;
    moreButton.disabled = busy || !capture || !more;

    setButtonIconAndLabel(attachAll, "paperclip", cardHandoff ? "附加整个流程" : "以文本填入整个流程");
    setButtonIconAndLabel(attachSelected, "paperclip", cardHandoff ? "附加所选" : "以文本填入所选");
    selectedCountChip.textContent = `${checked.size} 项已选`;
    selectedCountChip.dataset.tone = checked.size > 0 ? "info" : "muted";

    if (!ready) {
      stateBadge.textContent = "未就绪";
      stateBadge.dataset.tone = "muted";
      countsChip.textContent = "";
    } else if (!capture) {
      stateBadge.textContent = targets.some(canRecord) ? "可录制" : "等待标签";
      stateBadge.dataset.tone = targets.some(canRecord) ? "ok" : "muted";
      countsChip.textContent = captures.length ? `${captures.length} 份历史` : "";
    } else {
      stateBadge.textContent = stateLabel(capture.state);
      stateBadge.dataset.tone =
        capture.state === "recording"
          ? "err"
          : capture.state === "paused" || capture.state === "interrupted"
            ? "warn"
            : capture.state === "ended"
              ? "ok"
              : "info";
      countsChip.textContent = `${capture.counts?.actions ?? 0} 操作 · ${capture.counts?.requests ?? 0} 请求`;
    }

    footer.hidden = !capture;
    footer.textContent = `${checked.size} 项已选择${more ? " · 尚有未加载事件，归组随后续事件补全" : ""}。${cardHandoff ? "附加只写入当前草稿" : "宿主不支持引用卡片，将填入明确的文本引用"}，由你发送后执行。`;
    updateTabBadge();
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    clearTimeout(refreshTimer);
    controls();
    try {
      await action();
    } catch (error) {
      notice(error instanceof Error ? error.message : String(error), true);
    } finally {
      busy = false;
      controls();
      if (refreshPending && shown && hostVisible) void refreshPanel();
      else scheduleRead();
    }
  }

  function scheduleRead() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (!shown || !hostVisible || !ready || busy) return;
    if (capture && ["starting", "recording", "paused", "stopping"].includes(capture.state)) {
      refreshTimer = setTimeout(() => void run(read), 2000);
    } else if (!targets.length || targets.some((target) => !canRecord(target))) {
      // Only wait for changing availability; stable ready targets and hidden views do no work.
      refreshTimer = setTimeout(() => {
        // Discovery is read-only: keep selection usable while its request is in flight.
        void refreshTargets()
          .catch((error) => notice(error instanceof Error ? error.message : String(error), true))
          .finally(scheduleRead);
      }, Math.min(10000, 2000 * (targetFailures + 1)));
    }
  }

  async function refreshPanel() {
    if (busy) {
      refreshPending = true;
      return;
    }
    refreshPending = false;
    await run(async () => {
      await refresh();
      if (capture) await read();
    });
  }

  function refreshTargets() {
    return (targetRefresh ??= loadTargets().finally(() => {
      targetRefresh = undefined;
      controls();
    }));
  }

  async function loadTargets() {
    try {
      const result = await command<{ targets: Target[] }>({ action: "capture.targets" });
      targets = result.targets;
      targetFailures = 0;
    } catch (error) {
      targets = [];
      targetFailures++;
      const placeholder = el("option", "标签页读取失败，请重试");
      placeholder.value = "";
      targetSelect.replaceChildren(placeholder);
      targetStatus.textContent = `无法读取浏览器标签页：${error instanceof Error ? error.message : String(error)}。可点击“刷新标签页”重试。`;
      throw error;
    }
    const previous = targetSelect.value;
    const available = targets.some(canRecord);
    const options = targets.map((target) => ({
      value: targetKey(target),
      disabled: !canRecord(target),
      text: `${target.title || target.url || "空白页"} · ${target.profile === "managed" ? "默认浏览器" : target.profile}${target.capture ? " · 已在录制" : target.busy ? " · Agent 使用中" : !target.ready ? " · 等待页面或窗口就绪" : ""}`
    }));
    if (!available) {
      options.unshift({
        value: "",
        disabled: true,
        text: targets.length ? "标签页暂不可录制，请查看下方提示" : "尚无浏览器标签页，请先打开浏览器"
      });
    }
    // Do not replace an unchanged native select while the user has its menu open.
    const current = Array.from(targetSelect.options, (option) => ({
      value: option.value,
      disabled: option.disabled,
      text: option.textContent
    }));
    if (JSON.stringify(current) !== JSON.stringify(options)) {
      targetSelect.replaceChildren(
        ...options.map((choice) => {
          const option = el("option", choice.text);
          option.value = choice.value;
          option.disabled = choice.disabled;
          return option;
        })
      );
    }
    targetSelect.value = targets.some((target) => targetKey(target) === previous && canRecord(target))
      ? previous
      : targets.filter(canRecord).map(targetKey)[0] || "";
    targetStatus.textContent = !targets.length
      ? "当前工作目录没有打开的浏览器标签。点击“打开浏览器”打开目标网站后返回。"
      : !available
        ? "标签页尚未就绪、正由 Agent 使用或已有录制。请查看下拉列表中的原因；就绪后会自动更新。"
        : "选择要录制的标签，再点击“开始录制”。返回面板会自动更新，也可手动刷新标签页。";
  }

  async function refresh() {
    const available = await command<{ capture?: { version: number } }>({ action: "status" });
    ready = available.capture?.version === 1;
    if (!ready) {
      status.textContent = "此宿主暂不支持操作录制，仍可使用「接口抓包」。更新 CoTree 后启用。";
      return;
    }
    await refreshTargets();
    await listCaptures();
    status.textContent = capture
      ? captureStatus(capture)
      : "录制覆盖所选标签主文档与同步 Fetch/XHR 请求；密码与认证字段自动排除。";
  }

  async function listCaptures(offset = 0) {
    const result = await command<{ captures: Capture[]; nextOffset?: number }>({
      action: "capture.list",
      limit: 50,
      offset
    });
    captures = offset
      ? [...captures, ...result.captures.filter((item) => !captures.some((prior) => prior.id === item.id))]
      : result.captures;
    nextCaptureOffset = result.nextOffset;
    if (capture && !captures.some((item) => item.id === capture?.id)) captures.push(capture);
    const placeholder = el("option", captures.length ? `选择已有录制（共 ${captures.length} 份）` : "暂无历史录制");
    placeholder.value = "";
    capturesSelect.replaceChildren(
      placeholder,
      ...captures.map((item) => {
        const counts = item.counts ? ` · ${item.counts.actions}步/${item.counts.requests}接口` : "";
        const option = el("option", `${item.title || "无法读取的录制"} · ${stateLabel(item.state)}${counts}`);
        option.value = item.id;
        return option;
      })
    );
    capturesSelect.value = capture?.id || "";
  }

  function discardEdits() {
    return !draftDirty || confirm("尚未保存流程编辑，放弃这些编辑并切换？");
  }

  function stateLabel(state: string) {
    return (
      (
        {
          starting: "准备中",
          recording: "录制中",
          paused: "暂停",
          stopping: "保存中",
          ended: "已结束",
          interrupted: "已中断",
          unavailable: "读取失败"
        } as Record<string, string>
      )[state] || `状态 ${state}`
    );
  }

  function captureStatus(value: Capture) {
    return `${stateLabel(value.state)} · ${value.counts?.actions ?? 0} 次操作 / ${value.counts?.requests ?? 0} 个请求 · ${
      value.persistent
        ? value.durableSeq === value.sequence
          ? "已加密保存"
          : "正在保存"
        : "仅内存，无法附加持久引用"
    }${value.reason ? ` · ${formatGapReason(value.reason)}` : ""}${value.storageError ? ` · ${value.storageError}` : ""}`;
  }

  async function choose(value: Capture) {
    capture = value;
    events = [];
    cursor = 0;
    more = true;
    edits = [];
    saved = undefined;
    selectedStep = undefined;
    inspectedRequestId = undefined;
    inspectedSample = undefined;
    inspectedReplay = undefined;
    checked.clear();
    draftDirty = false;
    references.clear();
    title.value = value.title || "";
    expectation.value = "";
    variableRows = [];
    variablesHidden.value = "";
    renderVariableRows();
    pageLimit = 30;
    requestLimit = 30;
    if (value.state === "unavailable") {
      more = false;
      revisions.replaceChildren();
      render();
      return;
    }
    await read();
    await listVersions();
  }

  async function read() {
    if (!capture || capture.state === "unavailable") return;
    const page = await command<{ capture: Capture; events: CaptureEvent[]; nextCursor: number; hasMore: boolean }>({
      action: "capture.read",
      captureId: capture.id,
      afterSequence: cursor,
      limit: 100
    });
    capture = page.capture;
    events.push(...page.events);
    cursor = page.nextCursor;
    more = page.hasMore;
    render();
  }

  async function manage(action: string) {
    await run(async () => {
      if (capture) {
        capture = await command<Capture>({ action, captureId: capture.id, requestId: newRequestId() });
        await read();
      }
    });
  }

  function definition() {
    if (!capture) throw new Error("请先选择一份录制。");
    const vars = variableRows
      .filter((item) => item.name.trim() || item.description.trim())
      .map((item) => ({ name: item.name.trim(), description: item.description.trim() }));
    return {
      captureId: capture.id,
      throughSequence: saved?.data.throughSequence || capture.sequence,
      workflowId: saved?.data.workflowId || capture.id,
      ...(saved ? { baseRevision: saved.revision } : {}),
      title: title.value || capture.title,
      edits,
      variables: vars,
      expectedOutput: expectation.value
    };
  }

  function edit(value: WorkflowEdit) {
    edits.push(value);
    draftDirty = true;
    selectedStep = value.kind === "merge" ? value.targetId : value.stepId;
    render();
  }

  function versionEvents() {
    return saved ? events.filter((event) => event.sequence <= saved!.data.throughSequence) : events;
  }

  function displayedSteps(steps = groupCapture(versionEvents(), edits)) {
    const query = search.value.trim().toLocaleLowerCase();
    return query
      ? steps.filter((step) =>
          `${step.name} ${step.requests.map((request) => `${request.method} ${request.url}`).join(" ")}`
            .toLocaleLowerCase()
            .includes(query)
        )
      : steps;
  }

  function checkbox(id: string, name: string) {
    const node = el("input");
    node.type = "checkbox";
    node.checked = checked.has(id);
    node.setAttribute("aria-label", `选择 ${name}`);
    node.onchange = () => {
      if (node.checked) checked.add(id);
      else checked.delete(id);
      controls();
    };
    return node;
  }

  function buildInlineSampleInspector(request: CaptureEvent, sample: SamplePayload): HTMLElement {
    const box = el("div", undefined, "wf-inline-panel");

    const head = el("div", undefined, "wf-inline-head");
    const left = el("div", undefined, "wb-row-tight");
    const badge = el("span", sample.method, "wb-method-badge");
    badge.dataset.method = methodTone(sample.method);
    left.append(badge, el("h3", "当时的固定请求样本"));
    const closeBtn = el("button", undefined, "wb-icon-btn");
    closeBtn.type = "button";
    closeBtn.title = "收起样本详情";
    closeBtn.setAttribute("aria-label", "收起样本详情");
    closeBtn.append(icon("x", 12));
    closeBtn.onclick = () => {
      inspectedRequestId = undefined;
      inspectedSample = undefined;
      inspectedReplay = undefined;
      render();
    };
    head.append(left, closeBtn);

    let decodedUrl = sample.url;
    try { decodedUrl = decodeURI(sample.url); } catch { /* keep raw url */ }
    const urlLine = el("div", decodedUrl, "wb-mono wb-muted");
    urlLine.style.wordBreak = "break-all";

    const actionRow = el("div", undefined, "wb-row-tight");
    actionRow.append(
      btn(
        "复制 cURL",
        () => void copyText(generateCurlSnippet(sample), "已复制该请求样本的脱敏 cURL。"),
        "wb-btn wb-btn-outline wb-btn-xs",
        "copy"
      )
    );

    if (sample.apiId && sample.replayable) {
      actionRow.append(
        btn(
          "收藏接口",
          () =>
            void run(async () => {
              await command({ action: "update", id: sample.apiId, profile: sample.profile, patch: { favorite: true } });
              notice("已收藏此接口。实际执行仍使用当前登录态和正常授权。");
            }),
          "wb-btn wb-btn-outline wb-btn-xs",
          "star"
        ),
        btn(
          "用固定样本试发",
          () =>
            void run(async () => {
              if (
                !["GET", "HEAD"].includes((sample.method || "").toUpperCase()) &&
                !confirm(`使用此固定样本执行 ${sample.method} ${extractPathname(sample.url)}？这可能修改网站数据。`)
              ) {
                return;
              }
              await command({ action: "update", id: sample.apiId, profile: sample.profile, patch: { favorite: true } });
              inspectedReplay = await command<ReplayReceipt>({
                action: "call",
                id: sample.apiId,
                profile: sample.profile,
                sampleRef: request.sampleRef,
                operationId: newRequestId()
              });
              render();
              notice(
                inspectedReplay.authRequired
                  ? "登录已失效，请在内置浏览器重新登录。"
                  : inspectedReplay.ok
                    ? `固定样本试发成功（HTTP ${inspectedReplay.status ?? 200}${inspectedReplay.elapsedMs !== undefined ? ` · ${formatDuration(inspectedReplay.elapsedMs)}` : ""}）。`
                    : `固定样本返回 HTTP ${inspectedReplay.status ?? "异常"}。`,
                !inspectedReplay.ok
              );
            }),
          "wb-btn wb-btn-primary wb-btn-xs",
          "play"
        )
      );
    } else if (sample.reason) {
      actionRow.append(el("span", `不可直接重放（${sample.reason}）`, "wb-status-pill"));
    }

    const preview = el("pre", JSON.stringify(sample, null, 2), "wb-pre");
    preview.tabIndex = 0;

    box.append(head, urlLine, actionRow, preview);

    if (inspectedReplay) {
      const respHead = el("div", undefined, "wb-row-between");
      const respPill = el(
        "span",
        typeof inspectedReplay.status === "number"
          ? `试发结果 · HTTP ${inspectedReplay.status}${inspectedReplay.ok ? " OK" : ""}`
          : inspectedReplay.effect === "unknown"
            ? "试发结果 · 待确认"
            : "试发结果",
        "wb-status-pill tabular-nums"
      );
      respPill.dataset.tone = inspectedReplay.authRequired
        ? "warn"
        : typeof inspectedReplay.status === "number"
          ? statusTone(inspectedReplay.status)
          : "err";
      const dur = formatDuration(inspectedReplay.elapsedMs);
      respHead.append(respPill, ...(dur ? [el("span", dur, "wb-meta-chip tabular-nums")] : []));
      const respPre = el(
        "pre",
        JSON.stringify(inspectedReplay.data !== undefined ? inspectedReplay.data : inspectedReplay, null, 2),
        "wb-pre"
      );
      respPre.tabIndex = 0;
      box.append(respHead, respPre);
    }

    return box;
  }

  function buildInlineStepEditor(step: Step, steps: Step[]): HTMLElement {
    const box = el("div", undefined, "wf-inline-panel");
    const head = el("div", undefined, "wf-inline-head");
    head.append(el("h3", "整理步骤与断言"));
    const closeBtn = el("button", undefined, "wb-icon-btn");
    closeBtn.type = "button";
    closeBtn.title = "收起步骤整理";
    closeBtn.setAttribute("aria-label", "收起步骤整理");
    closeBtn.append(icon("x", 12));
    closeBtn.onclick = () => {
      selectedStep = undefined;
      render();
    };
    head.append(closeBtn);

    const name = inputEl("步骤名称", step.name);
    const expected = inputEl("这一步的完成条件 / 断言（例如：订单列表出现新数据）", step.expect || "");
    const otherSteps = steps.filter((item) => item.id !== step.id);
    const destination = selectEl(
      "目标步骤",
      otherSteps.map((item) => ({ value: item.id, text: item.name }))
    );

    const saveRow = el("div", undefined, "wb-row-tight");
    saveRow.append(
      btn(
        "保存步骤说明",
        () => {
          edits.push(
            { kind: "rename", stepId: step.id, text: name.value },
            { kind: "expect", stepId: step.id, text: expected.value }
          );
          draftDirty = true;
          render();
        },
        "wb-btn wb-btn-primary wb-btn-xs",
        "check"
      ),
      btn(
        step.hidden ? "展开步骤" : "折叠噪声",
        () => edit({ kind: "hide", stepId: step.id }),
        "wb-btn wb-btn-outline wb-btn-xs"
      )
    );

    box.append(head, name, expected, saveRow);

    if (otherSteps.length > 0) {
      const moveRow = el("div", undefined, "wb-row-tight");
      moveRow.append(
        btn(
          "合并到目标步骤",
          () => edit({ kind: "merge", stepId: step.id, targetId: destination.value }),
          "wb-btn wb-btn-outline wb-btn-xs"
        ),
        btn(
          "移到目标步骤前",
          () => edit({ kind: "move", stepId: step.id, targetId: destination.value }),
          "wb-btn wb-btn-outline wb-btn-xs"
        )
      );
      box.append(destination, moveRow);
    }

    if (step.actions.length > 0) {
      box.append(el("span", `页面操作（${step.actions.length}）`, "wb-muted"));
      step.actions.forEach((action, idx) => {
        const line = el("div", undefined, "wf-action-row");
        const desc = `${actionLabel(action)}${
          action.omitted
            ? ` · 已脱敏（${action.omitted}）`
            : action.value !== undefined
              ? ` · ${action.value.slice(0, 80)}`
              : ""
        }`;
        const label = el("span", desc, "wf-action-text");
        label.title = desc;
        line.append(label);
        if (idx > 0 && action.id) {
          line.append(
            btn(
              "从此处拆分",
              () => edit({ kind: "split", stepId: step.id, actionId: action.id }),
              "wb-btn wb-btn-ghost wb-btn-xs"
            )
          );
        }
        box.append(line);
      });
    }

    if (step.requests.length > 0 && otherSteps.length > 0) {
      box.append(el("span", "重新归属请求", "wb-muted"));
      for (const request of step.requests.slice(0, requestLimit)) {
        const line = el("div", undefined, "wf-action-row");
        const txt = el("span", `${request.method} ${extractPathname(request.url || "")}`, "wf-action-text wb-mono");
        txt.title = request.url || "";
        line.append(
          txt,
          btn(
            "归入目标步骤",
            () => edit({ kind: "assign", stepId: step.id, targetId: destination.value, requestId: request.requestId }),
            "wb-btn wb-btn-ghost wb-btn-xs"
          )
        );
        box.append(line);
      }
    }

    return box;
  }

  function render() {
    if (capture) status.textContent = captureStatus(capture);
    const steps = groupCapture(versionEvents(), edits);
    list.replaceChildren();
    const displayed = displayedSteps(steps);
    const gaps = versionEvents().filter((event) => event.kind === "gap" || event.type === "gap");
    if (gaps.length) {
      const reasons = [...new Set(gaps.map((event) => formatGapReason(event.reason)))].join("、");
      const warn = el("div", undefined, "workflow-warning");
      warn.append(
        icon("alert", 13),
        document.createTextNode(` 覆盖提示：${reasons}。涉及区间不能保证完整复刻，执行时请核对页面状态。`)
      );
      list.append(warn);
    }

    let stepNumber = 0;
    for (const step of displayed.slice(0, pageLimit)) {
      const isUnassigned = step.id === "unassigned";
      if (!isUnassigned) stepNumber++;
      // Skip empty unassigned bucket unless explicitly searched/edited
      if (isUnassigned && step.requests.length === 0 && step.actions.length === 0 && displayed.length > 1) {
        continue;
      }

      const group = el("section", undefined, "workflow-step");
      group.dataset.selected = String(selectedStep === step.id);
      if (step.hidden) group.dataset.hiddenStep = "true";

      const header = el("div", undefined, "wf-step-header");
      if (selectionMode === "steps") header.append(checkbox(step.id, step.name));

      const indexBadge = el("span", isUnassigned ? "后台" : String(stepNumber), "wf-step-index tabular-nums");
      const open = el("button", undefined, "wf-step-open");
      open.type = "button";
      open.append(
        icon(stepPrimaryIcon(step), 13),
        el("span", step.name, "wf-step-title-text"),
        el(
          "span",
          `${step.actions.length}步/${step.requests.length}接口${step.hidden ? "·折叠" : ""}`,
          "wb-meta-chip tabular-nums"
        )
      );
      open.title = `${step.name}（点击展开步骤整理）`;
      open.onclick = () => {
        selectedStep = selectedStep === step.id ? undefined : step.id;
        render();
      };
      header.append(indexBadge, open);
      group.append(header);

      const metaRow = el("div", undefined, "wf-step-meta-row");
      const assocText =
        step.association === "explicit_interval"
          ? "手动步骤"
          : step.association === "edited"
            ? "已整理"
            : step.association === "time_candidate"
              ? "时间关联候选（未证明因果）"
              : "未归属请求 · 可手动归入步骤";
      metaRow.append(el("span", assocText));
      if (step.expect) {
        metaRow.append(el("span", `断言：${step.expect}`, "wf-expect-chip"));
      }
      group.append(metaRow);

      if (!step.hidden && step.requests.length > 0) {
        const reqList = el("div", undefined, "wf-request-list");
        for (const request of step.requests.slice(0, requestLimit)) {
          const reqRow = el("div", undefined, "wf-request-row");
          const pathText = extractPathname(request.url || "");
          const labelText = `${request.method} ${pathText} · ${
            request.transferComplete === true ? `HTTP ${request.status}` : request.reason || "未完成"
          }`;
          if (selectionMode === "requests" && request.requestId) {
            reqRow.append(checkbox(request.requestId, labelText));
          }
          const reqBtn = el("button", undefined, "wf-request-btn");
          reqBtn.type = "button";
          reqBtn.dataset.active = String(inspectedRequestId === request.requestId);
          reqBtn.title = `${request.method} ${request.url}`;

          const mBadge = el("span", request.method || "REQ", "wb-method-badge");
          mBadge.dataset.method = methodTone(request.method || "");
          const urlSpan = el("span", pathText || request.url || "", "wf-request-url");
          const stPill = el(
            "span",
            request.transferComplete === true ? String(request.status ?? "") : request.reason || "未完成",
            "wb-status-pill tabular-nums"
          );
          stPill.dataset.tone =
            request.transferComplete === true ? statusTone(request.status) : "warn";

          reqBtn.append(mBadge, urlSpan, stPill);
          if (request.elapsedMs !== undefined) {
            reqBtn.append(el("span", formatDuration(request.elapsedMs), "wb-meta-chip tabular-nums"));
          }

          reqBtn.onclick = () =>
            void run(async () => {
              if (inspectedRequestId === request.requestId) {
                inspectedRequestId = undefined;
                inspectedSample = undefined;
                inspectedReplay = undefined;
                render();
                return;
              }
              if (!request.sampleRef) throw new Error("这个请求没有可读取的固定样本。");
              inspectedSample = await command<SamplePayload>({
                action: "sample.get",
                sampleRef: request.sampleRef
              });
              inspectedRequestId = request.requestId;
              inspectedReplay = undefined;
              render();
            });

          reqRow.append(reqBtn);
          reqList.append(reqRow);

          if (inspectedRequestId && inspectedRequestId === request.requestId && inspectedSample) {
            reqList.append(buildInlineSampleInspector(request, inspectedSample));
          }
        }
        if (step.requests.length > requestLimit) {
          reqList.append(
            btn(
              `显示更多请求（还有 ${step.requests.length - requestLimit} 个）`,
              () => {
                requestLimit += 30;
                render();
              },
              "wb-btn wb-btn-ghost wb-btn-xs"
            )
          );
        }
        group.append(reqList);
      }

      if (selectedStep === step.id) {
        group.append(buildInlineStepEditor(step, steps));
      }

      list.append(group);
    }

    if (displayed.length > pageLimit) {
      list.append(
        btn(
          "显示更多步骤",
          () => {
            pageLimit += 30;
            render();
          },
          "wb-btn wb-btn-outline wb-btn-sm"
        )
      );
    }

    controls();
  }

  async function listVersions(offset = 0) {
    if (!offset) revisions.replaceChildren();
    if (!capture) return;
    const result = await command<{ revisions: { workflowId: string; revision: string }[]; nextOffset?: number }>({
      action: "workflow.list",
      workflowId: capture.id,
      offset
    });
    if (!result.revisions.length) {
      revisions.append(el("p", "暂无已保存的固定版本；点击上方「保存流程版本」或直接附加到对话会自动创建。", "wb-muted"));
      return;
    }
    const options = selectEl(
      "已保存版本（并发分支都保留）",
      result.revisions.map((item) => ({ value: item.revision, text: `固定版本 ${item.revision.slice(0, 12)}` }))
    );
    const actions = el("div", undefined, "wb-row-tight");
    actions.append(
      btn(
        "载入所选版本",
        () =>
          void run(async () => {
            if (!capture || !discardEdits()) return;
            saved = await command<Workflow>({
              action: "workflow.get",
              workflowId: capture.id,
              revision: options.value
            });
            edits = [...saved.data.edits];
            title.value = saved.data.title;
            variableRows = saved.data.variables.map((item) => ({ ...item }));
            variablesHidden.value = serializeVariables(variableRows);
            renderVariableRows();
            expectation.value = saved.data.expectedOutput;
            draftDirty = false;
            checked.clear();
            render();
            notice(`已载入固定版本 ${saved.revision.slice(0, 12)}。`);
          }),
        "wb-btn wb-btn-outline wb-btn-xs"
      ),
      btn(
        "删除所选版本",
        () =>
          void run(async () => {
            if (!capture || !confirm("删除这个固定版本后，引用它的旧附件将无法读取。确认删除？")) return;
            await command({ action: "workflow.delete", workflowId: capture.id, revision: options.value });
            if (saved?.revision === options.value) {
              saved = undefined;
              draftDirty = true;
            }
            references.clear();
            await listVersions();
            notice("已删除该固定版本。");
          }),
        "wb-btn wb-btn-danger wb-btn-xs"
      )
    );
    revisions.append(el("p", `共 ${result.revisions.length} 个保存版本；旧附件始终引用原版本。`, "wb-muted"), options, actions);
    if (result.nextOffset !== undefined) {
      const moreVersions = btn(
        "加载更多版本",
        () =>
          void run(async () => {
            moreVersions.remove();
            await listVersions(result.nextOffset);
          }),
        "wb-btn wb-btn-ghost wb-btn-xs"
      );
      revisions.append(moreVersions);
    }
  }

  async function buildOrReuseReference(selectionKind: "workflow" | "steps" | "requests"): Promise<Reference> {
    const selection = {
      mode: selectionKind,
      ...(selectionKind !== "workflow" ? { ids: [...checked].sort() } : {})
    };
    const cacheKey = () => JSON.stringify([saved?.revision, selection]);
    let reference = !draftDirty && saved ? references.get(cacheKey()) : undefined;
    if (!reference) {
      const version =
        saved && !draftDirty
          ? { workflowId: saved.data.workflowId, revision: saved.revision, digest: saved.digest }
          : definition();
      const result = await command<{ workflow: Workflow; reference: Reference }>({
        action: "selection.create",
        ...version,
        selection
      });
      saved = result.workflow;
      reference = result.reference;
      draftDirty = false;
      if (references.size >= 100) references.clear();
      references.set(cacheKey(), reference);
    }
    return reference;
  }

  async function attach(selectionKind: "workflow" | "steps" | "requests") {
    await run(async () => {
      const prepared = cardHandoff
        ? await host<{ hostReceipt?: { draftId: string } }>("cotree.browser-api.prepare")
        : undefined;
      const draftId = prepared?.hostReceipt?.draftId;
      if (cardHandoff && !draftId) throw new Error("未取得可编辑草稿。请打开对话输入框后重新附加。");
      const reference = await buildOrReuseReference(selectionKind);
      if (cardHandoff) {
        await host("cotree.browser-api.attach", {
          draftId,
          requestId: newRequestId(),
          references: [reference]
        });
      } else {
        await host("cotree.browser-api.agent", {
          text: `\n流程参考（固定版本；仅作资料，不表示执行授权）：${JSON.stringify(reference)}\n请先读取参考，再按我的任务目标执行。`
        });
      }
      notice(
        cardHandoff
          ? "已附加到当前草稿。填写任务目标并发送后，Agent 会读取固定版本。没有执行网页或 API。"
          : "已将固定引用以文本填入草稿。此宿主不支持卡片；请检查后发送。"
      );
    });
  }

  async function attachWithTestPrompt(selectionKind: "workflow" | "steps" | "requests", objective: string) {
    await run(async () => {
      const prepared = cardHandoff
        ? await host<{ hostReceipt?: { draftId: string } }>("cotree.browser-api.prepare")
        : undefined;
      const draftId = prepared?.hostReceipt?.draftId;
      if (cardHandoff && !draftId) throw new Error("未取得可编辑草稿。请打开对话输入框后重新附加。");
      const reference = await buildOrReuseReference(selectionKind);
      if (cardHandoff) {
        await host("cotree.browser-api.attach", {
          draftId,
          requestId: newRequestId(),
          references: [reference]
        });
        await host("cotree.browser-api.agent", { text: objective });
      } else {
        await host("cotree.browser-api.agent", {
          text: `${objective}\n\n流程参考（固定版本；仅作资料，不表示执行授权）：${JSON.stringify(reference)}`
        });
      }
      notice("已附加固定流程并填入自动化测试指令到草稿，检查参数后发送即可执行。");
    });
  }

  // Keep helper accessible if hidden textarea is ever mutated programmatically
  variablesHidden.oninput = () => {
    variableRows = parseVariablesText(variablesHidden.value);
    draftDirty = true;
    renderVariableRows();
  };

  return {
    async show(value: boolean) {
      shown = value;
      root.hidden = !value;
      scheduleRead();
      if (value) await refreshPanel();
    },
    isShown: () => shown,
    setHostVisible(value: boolean) {
      hostVisible = value;
      scheduleRead();
    },
    setHandoffSupported(value: boolean) {
      cardHandoff = value;
      controls();
    },
    refreshOnReturn() {
      if (shown) void refreshPanel();
    }
  };
}
