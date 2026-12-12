export type CaptureEvent = {
  kind: string;
  sequence: number;
  receivedAt: number;
  observedAt?: number;
  id?: string;
  type?: string;
  label?: string;
  boundary?: string;
  requestId?: string;
  apiId?: string;
  url?: string;
  pageUrl?: string;
  method?: string;
  target?: {
    name?: string;
    selector?: string;
    locatorHint?: { role: string; name: string; exact: true };
    locatorEvidence?: string;
  };
  value?: string;
  checked?: boolean;
  omitted?: string;
  key?: string;
  reason?: string;
  status?: number;
  elapsedMs?: number;
  transferComplete?: boolean;
  sampleRef?: { captureId: string; requestId: string; digest: string };
};

export type WorkflowEdit = {
  kind: "rename" | "merge" | "split" | "move" | "assign" | "hide" | "expect";
  stepId: string;
  targetId?: string;
  actionId?: string;
  requestId?: string;
  text?: string;
};

export type Step = {
  id: string;
  name: string;
  actions: CaptureEvent[];
  requests: CaptureEvent[];
  association: "explicit_interval" | "time_candidate" | "unassigned" | "edited";
  hidden?: boolean;
  expect?: string;
};

export type WorkflowVariable = {
  name: string;
  description: string;
};

export const actionLabel = (event: CaptureEvent) =>
  `${({ click: "点击", fill: "填写", select: "选择", check: "勾选", press: "按键", scroll: "滚动", navigation: "打开页面", gap: "覆盖缺口" } as Record<string, string>)[event.type || ""] || "操作"} ${event.target?.name || event.key || event.url || "页面"}`.slice(0, 160);

const GAP_REASON_LABELS: Record<string, string> = {
  paused_interval: "暂停期间未录制",
  document_navigation_listener_gap: "页面跳转监听衔接空档",
  popup_outside_capture: "弹出窗口超出当前标签录制范围",
  request_sample_unavailable: "部分请求样本未能采集",
  capture_capacity: "达到单次录制容量上限",
  duration_limit: "达到 30 分钟单次录制上限",
  storage_write_failed: "加密保存失败",
  host_restarted: "宿主重启导致录制中断",
  host_closed: "浏览器宿主关闭",
  target_closed: "录制标签页已关闭",
  renderer_exited: "页面渲染进程异常退出",
  workspace_changed: "窗口切换了工作目录",
  owner_window_closed: "所属窗口已关闭",
  listener_stop_unconfirmed: "停止监听未获确认"
};

export function formatGapReason(reason: string | undefined): string {
  if (!reason) return "部分区间未完整记录";
  return GAP_REASON_LABELS[reason] || reason;
}

export function stepPrimaryIcon(step: Step): "flag" | "layers" | "mouse" | "keyboard" | "compass" | "sliders" {
  if (step.id === "unassigned") return "layers";
  if (step.association === "explicit_interval") return "flag";
  const firstType = step.actions[0]?.type;
  if (firstType === "navigation") return "compass";
  if (firstType === "fill" || firstType === "press") return "keyboard";
  if (firstType === "click" || firstType === "check" || firstType === "select") return "mouse";
  return "sliders";
}

export function parseVariablesText(text: string): WorkflowVariable[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const idx = line.indexOf("=");
      if (idx < 0) return { name: line, description: "" };
      return {
        name: line.slice(0, idx).trim(),
        description: line.slice(idx + 1).trim()
      };
    });
}

export function serializeVariables(variables: readonly WorkflowVariable[]): string {
  return variables
    .filter((item) => item.name.trim() || item.description.trim())
    .map((item) => `${item.name.trim()}=${item.description.trim()}`)
    .join("\n");
}

/** Only timing candidates. This never asserts that a DOM event caused a request. */
export function groupCapture(events: CaptureEvent[], edits: WorkflowEdit[] = []): Step[] {
  const ordered = [...events].sort((a, b) => (a.observedAt ?? a.receivedAt) - (b.observedAt ?? b.receivedAt) || a.sequence - b.sequence);
  const steps: Step[] = [], background: Step = { id: "unassigned", name: "后台或未归属请求", actions: [], requests: [], association: "unassigned" };
  let marked: Step | undefined, last: Step | undefined, lastAt = 0;
  const results = new Map(events.filter(event => event.kind === "request_result").map(event => [event.requestId, event]));
  for (const event of ordered) {
    const time = event.observedAt ?? event.receivedAt;
    if (event.kind === "mark") {
      if (event.boundary === "end") { marked = undefined; last = undefined; continue; }
      marked = { id: event.id!, name: event.label || "手动步骤", actions: [], requests: [], association: "explicit_interval" }; steps.push(marked); continue;
    }
    if (event.kind === "action") {
      if (marked) marked.actions.push(event);
      else { last = { id: event.id!, name: actionLabel(event), actions: [event], requests: [], association: "time_candidate" }; steps.push(last); }
      lastAt = time;
    }
    if (event.kind === "request") {
      const result = results.get(event.requestId);
      const request = {
        ...event,
        ...(result
          ? {
              status: result.status,
              elapsedMs: result.elapsedMs,
              transferComplete: result.transferComplete,
              reason: result.reason
            }
          : {})
      };
      (marked || (last && time - lastAt <= 3000 ? last : background)).requests.push(request);
    }
  }
  steps.push(background);
  for (const edit of edits) {
    const index = steps.findIndex(step => step.id === edit.stepId), step = steps[index];
    if (!step) continue;
    const destination = steps.find(step => step.id === edit.targetId);
    if (edit.kind === "rename") step.name = edit.text || step.name;
    if (edit.kind === "expect") step.expect = edit.text;
    if (edit.kind === "hide") step.hidden = !step.hidden;
    if (edit.kind === "merge" && destination && destination !== step) { destination.actions.push(...step.actions); destination.requests.push(...step.requests); destination.association = "edited"; steps.splice(index, 1); }
    if (edit.kind === "move" && destination && destination !== step) { steps.splice(index, 1); steps.splice(steps.indexOf(destination), 0, step); }
    if (edit.kind === "assign" && destination) {
      const request = step.requests.find(request => request.requestId === edit.requestId);
      if (request) { step.requests = step.requests.filter(item => item !== request); destination.requests.push(request); destination.association = "edited"; }
    }
    if (edit.kind === "split") {
      const at = step.actions.findIndex(action => action.id === edit.actionId);
      if (at > 0) {
        const actions = step.actions.splice(at), first = actions[0]!, since = first.observedAt ?? first.receivedAt;
        const requests = step.requests.filter(request => (request.observedAt ?? request.receivedAt) >= since);
        step.requests = step.requests.filter(request => !requests.includes(request));
        steps.splice(index + 1, 0, { id: first.id!, name: actionLabel(first), actions, requests, association: "edited" });
      }
    }
  }
  return steps;
}
