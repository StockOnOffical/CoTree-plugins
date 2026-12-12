import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginJsonValue, PluginViewClient, PluginViewContext } from "@cotree/plugin-sdk";
import { buildSeoPlugin } from "../scripts/build.mjs";
import type { WorkbenchSnapshot } from "../src/types.js";
import { mountSeoWorkbench, unwrapCommandResult } from "../ui/app.js";

/**
 * Minimal zero-dependency DOM harness (no HTML parser — textContent stays pure text)
 * so we can mount and test the real Desktop Custom View UI in Node without Electron.
 */
class MiniTextNode {
  nodeType = 3;
  textContent: string;
  parentNode: MiniElement | null = null;
  constructor(text: string) {
    this.textContent = text;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
}

class MiniEvent {
  type: string;
  defaultPrevented = false;
  target: MiniElement | null = null;
  constructor(type: string) {
    this.type = type;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {
    // no-op
  }
}

class MiniElement {
  nodeType = 1;
  tagName: string;
  namespaceURI: string | null;
  parentNode: MiniElement | null = null;
  children: Array<MiniElement | MiniTextNode> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: MiniEvent) => void>>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  type = "";
  name = "";
  placeholder = "";
  title = "";
  id = "";
  tabIndex = 0;

  constructor(tagName: string, namespaceURI: string | null = null) {
    this.tagName = namespaceURI ? tagName : tagName.toUpperCase();
    this.namespaceURI = namespaceURI;
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(val: string) {
    this.attributes.set("class", val);
  }

  get classList() {
    const getClasses = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (...tokens: string[]) => {
        const set = new Set(getClasses());
        for (const t of tokens) if (t) set.add(t);
        this.className = [...set].join(" ");
      },
      remove: (...tokens: string[]) => {
        const set = new Set(getClasses());
        for (const t of tokens) set.delete(t);
        this.className = [...set].join(" ");
      },
      toggle: (token: string, force?: boolean) => {
        const set = new Set(getClasses());
        const next = force !== undefined ? force : !set.has(token);
        if (next) set.add(token);
        else set.delete(token);
        this.className = [...set].join(" ");
        return next;
      },
      contains: (token: string) => getClasses().includes(token)
    };
  }

  get textContent(): string {
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(val: string) {
    this.children = val ? [new MiniTextNode(String(val))] : [];
    for (const c of this.children) c.parentNode = this;
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "id") this.id = str;
    if (name === "name") this.name = str;
    if (name === "type") this.type = str;
    if (name === "title") this.title = str;
    if (name === "placeholder") this.placeholder = str;
    if (name === "disabled") this.disabled = true;
    if (name === "hidden") this.hidden = true;
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
  }

  getAttribute(name: string): string | null {
    if (name === "id" && this.id) return this.id;
    if (name === "name" && this.name) return this.name;
    if (name === "type" && this.type) return this.type;
    if (name === "title" && this.title) return this.title;
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
    if (name === "hidden") this.hidden = false;
  }

  append(...nodes: Array<MiniElement | MiniTextNode | string>): void {
    for (const node of nodes) {
      const child = typeof node === "string" ? new MiniTextNode(node) : node;
      child.parentNode = this;
      this.children.push(child);
    }
  }

  prepend(...nodes: Array<MiniElement | MiniTextNode | string>): void {
    const list = nodes.map((node) => {
      const child = typeof node === "string" ? new MiniTextNode(node) : node;
      child.parentNode = this;
      return child;
    });
    this.children.unshift(...list);
  }

  appendChild<T extends MiniElement | MiniTextNode>(node: T): T {
    this.append(node);
    return node;
  }

  removeChild(node: MiniElement | MiniTextNode): void {
    const idx = this.children.indexOf(node);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      node.parentNode = null;
    }
  }

  replaceChildren(...nodes: Array<MiniElement | MiniTextNode | string>): void {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  addEventListener(type: string, listener: (event: MiniEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (event: MiniEvent) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((fn) => fn !== listener)
    );
  }

  dispatchEvent(event: MiniEvent): boolean {
    event.target = this;
    for (const fn of [...(this.listeners.get(event.type) ?? [])]) {
      fn(event);
    }
    return !event.defaultPrevented;
  }

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(new MiniEvent("click"));
  }

  focus(): void {
    // no-op
  }

  select(): void {
    // no-op
  }

  walkElements(visit: (el: MiniElement) => void): void {
    for (const child of this.children) {
      if (child instanceof MiniElement) {
        visit(child);
        child.walkElements(visit);
      }
    }
  }

  findAll(predicate: (el: MiniElement) => boolean): MiniElement[] {
    const hits: MiniElement[] = [];
    this.walkElements((el) => {
      if (predicate(el)) hits.push(el);
    });
    return hits;
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.findAll((el) => matchesSimpleSelector(el, selector));
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: MiniElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (trimmed.startsWith("#")) return el.id === trimmed.slice(1);
  if (trimmed.startsWith(".")) return el.classList.contains(trimmed.slice(1));
  const attrMatch = /^([a-z0-9_-]*)\[([a-z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]$/i.exec(trimmed);
  if (attrMatch) {
    const tag = attrMatch[1];
    const attr = attrMatch[2]!;
    const expected = attrMatch[3];
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    const actual = el.getAttribute(attr);
    if (actual === null) return false;
    return expected === undefined ? true : actual === expected;
  }
  return el.tagName.toLowerCase() === trimmed.toLowerCase();
}

function installMiniDom() {
  const docEl = new MiniElement("html");
  const body = new MiniElement("body");
  docEl.append(body);
  const root = new MiniElement("div");
  root.id = "app";
  body.append(root);

  const mockDocument = {
    documentElement: docEl,
    body,
    createElement: (tag: string) => new MiniElement(tag, null),
    createElementNS: (ns: string, tag: string) => new MiniElement(tag, ns),
    createTextNode: (text: string) => new MiniTextNode(text),
    getElementById: (id: string) => body.findAll((el) => el.id === id)[0] ?? null,
    execCommand: () => true
  };

  const prevDocument = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = mockDocument;
  return {
    root,
    docEl,
    restore: () => {
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
    }
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createSampleSnapshot(overrides: Partial<WorkbenchSnapshot> = {}): WorkbenchSnapshot {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-10T04:00:00Z",
    seoDir: ".seo",
    settings: {
      seoDir: ".seo",
      siteId: "acme-web",
      primaryDomain: "https://docs.acme.example",
      defaultLocale: "zh-CN",
      timezone: "Asia/Shanghai",
      maxPostsPerDay: 2,
      maxKeywordDensityPct: 2.5,
      blockerKeywordDensityPct: 4.5,
      similarityBlockerThreshold: 0.7,
      approvalWindowHours: 72,
      dryRunDefault: false
    },
    siteProfile: {
      schemaVersion: 1,
      siteId: "acme-web",
      primaryDomain: "https://docs.acme.example",
      defaultLocale: "zh-CN",
      timezone: "Asia/Shanghai",
      stack: {
        framework: "nextjs-app-router",
        routerKind: "app-router",
        backend: "node-nextjs",
        ssrCapability: "hybrid",
        siteRoot: "apps/web",
        cmsHints: [],
        ciHints: ["github-actions"],
        isMonorepo: true,
        detectedAt: "2026-12-10T03:00:00Z",
        confidence: 0.96,
        evidenceFiles: ["apps/web/package.json"],
        existingSeoFiles: ["apps/web/public/robots.txt"],
        verifiedByUser: true
      },
      publishAdapters: [{ id: "github-pr-release", kind: "github_pr", repo: "acme/docs", baseBranch: "main" }],
      indexing: { sitemapUrl: "https://docs.acme.example/sitemap.xml" },
      guardrails: {
        protectedRoutes: ["/admin/*"],
        maxPostsPerDay: 2,
        requireHumanApproval: true,
        maxKeywordDensityPct: 2.5,
        blockerKeywordDensityPct: 4.5,
        similarityBlockerThreshold: 0.7,
        approvalWindowHours: 72
      }
    },
    latestStaticAudit: {
      schemaVersion: 1,
      auditId: "static_20261210_01",
      kind: "static",
      createdAt: "2026-12-10T03:30:00Z",
      score: 78,
      counts: { P0: 1, P1: 1, P2: 0, P3: 0 },
      scannedFiles: 24,
      issues: [
        {
          id: "STATIC-001",
          severity: "P0",
          category: "indexability",
          rule: "SEO_ROBOTS_DISALLOW_ALL",
          file: "apps/web/public/robots.txt",
          line: 2,
          evidence: "User-agent: * Disallow: / blocks all crawlers",
          ownerFile: "apps/web/public/robots.txt",
          proposedChange: "Allow public routes",
          acceptance: "HTTP 200 Allow: /",
          rollback: "git checkout",
          fixGuidance: "Remove blanket Disallow: /"
        }
      ],
      notes: []
    },
    latestRuntimeAudit: {
      schemaVersion: 1,
      auditId: "runtime_20261210_01",
      kind: "runtime",
      createdAt: "2026-12-10T03:35:00Z",
      score: 84,
      counts: { P0: 0, P1: 1, P2: 0, P3: 0 },
      url: "https://docs.acme.example/blog/seo",
      issues: [],
      notes: []
    },
    cwvSnapshots: [
      {
        schemaVersion: 1,
        recordedAt: "2026-12-01T00:00:00Z",
        url: "https://docs.acme.example/",
        strategy: "mobile",
        scores: { performance: 88, seo: 96 },
        cwv: { lcpMs: 2100, inpMs: 140, cls: 0.04, ttfbMs: 320 }
      },
      {
        schemaVersion: 1,
        recordedAt: "2026-12-10T00:00:00Z",
        url: "https://docs.acme.example/",
        strategy: "mobile",
        scores: { performance: 93, seo: 100 },
        cwv: { lcpMs: 1850, inpMs: 110, cls: 0.02, ttfbMs: 260 }
      }
    ],
    articles: [
      {
        articleId: "art-pending-1",
        slug: "nextjs-seo-review",
        title: "Next.js Technical SEO Review Draft",
        targetKeyword: "Next.js SEO",
        canonicalUrl: "https://docs.acme.example/blog/nextjs-seo-review",
        status: "pending_review",
        contentHash: "sha256:" + "1".repeat(64),
        updatedAt: "2026-12-10T03:40:00Z",
        guardrails: { passed: true, checkedContentHash: "sha256:" + "1".repeat(64), checkedAt: "2026-12-10T03:40:00Z", blockerCount: 0, warningCount: 0 },
        draftPath: ".seo/articles/art-pending-1/draft.md",
        draftExcerpt: "Next.js SEO starts with server rendered HTML and canonical URLs."
      },
      {
        articleId: "art-scheduled-2",
        slug: "scheduled-cwv-guide",
        title: "Scheduled CWV Guide",
        targetKeyword: "Core Web Vitals",
        canonicalUrl: "https://docs.acme.example/blog/scheduled-cwv-guide",
        status: "scheduled",
        contentHash: "sha256:" + "2".repeat(64),
        approvedContentHash: "sha256:" + "2".repeat(64),
        publishAt: "2026-12-12T09:00:00+08:00",
        timezone: "Asia/Shanghai",
        automationJobId: "cron_job_42",
        adapterId: "github-pr-release",
        updatedAt: "2026-12-10T03:45:00Z",
        draftPath: ".seo/articles/art-scheduled-2/draft.md",
        draftExcerpt: "Measure LCP, INP, and CLS before every release."
      }
    ],
    calendar: null,
    publishReceipts: [
      {
        schemaVersion: 1,
        receiptId: "rcpt_unconf_1",
        releaseId: "rel_timeout_42",
        idempotencyKey: "acme-web:art-unconf:sha256:999:1",
        siteId: "acme-web",
        articleId: "art-unconf",
        publishEpoch: 1,
        adapterId: "github-pr-release",
        adapterKind: "github_pr",
        approvedContentHash: "sha256:" + "9".repeat(64),
        status: "publish_unconfirmed",
        recordedAt: "2026-12-10T03:50:00Z",
        executionSettled: false,
        errorMessage: "PUT /pulls/42/merge timed out"
      }
    ],
    indexingReceipts: [
      {
        schemaVersion: 1,
        receiptId: "idx_1",
        siteId: "acme-web",
        channel: "indexnow",
        urls: ["https://docs.acme.example/blog/published-1"],
        status: "accepted",
        httpStatus: 200,
        recordedAt: "2026-12-09T12:00:00Z",
        evidence: "IndexNow HTTP 200",
        warnings: [],
        nextAction: "Check indexing later in GSC"
      }
    ],
    unconfirmedPublishes: [
      {
        articleId: "art-unconf",
        title: "Timed Out Release Article",
        releaseId: "rel_timeout_42",
        idempotencyKey: "acme-web:art-unconf:sha256:999:1",
        adapterId: "github-pr-release",
        evidence: "PUT /pulls/42/merge timed out before HTTP response",
        remoteProbeHint: "GET /repos/acme/docs/pulls/42",
        nextAction: "Run read-only probe and reconcile_unconfirmed",
        recordedAt: "2026-12-10T03:50:00Z"
      }
    ],
    keywordsSummary: { clusterCount: 4, assignedCount: 2, plannedCount: 1, refreshNeededCount: 1 },
    redirectsSummary: { ruleCount: 3 },
    crawlGraphSummary: { generatedAt: "2026-12-10T03:20:00Z", nodeCount: 12, orphanCount: 1, brokenCount: 1, deepPageCount: 0 },
    rankingSummary: { rowCount: 20, latestPeriodEnd: "2026-12-09", totalClicks: 340, totalImpressions: 8200 },
    latestReportPath: ".seo/reports/2026-12-10.md",
    ...overrides
  };
}

function createMockViewClient(
  snapshot: WorkbenchSnapshot,
  options: {
    bridgeV1NoSettings?: boolean;
    settingsConflictOnce?: boolean;
  } = {}
) {
  const commandCalls: Array<{ commandId: string; input: PluginJsonValue | undefined }> = [];
  const storageMap = new Map<string, PluginJsonValue>();
  let settingsRevision = "rev-workspace-1";
  let workspaceValues: Record<string, PluginJsonValue> = {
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
  let conflictPending = options.settingsConflictOnce === true;
  const settingsUpdates: Array<{ scope: string; expectedRevision: string; values: Record<string, PluginJsonValue> }> = [];
  let contextSubscriber: ((ctx: PluginViewContext) => void) | undefined;

  const client = {
    commands: {
      execute: vi.fn(async (commandId: string, input?: PluginJsonValue): Promise<PluginJsonValue> => {
        commandCalls.push({ commandId, input });
        if (commandId === "cotree.seo.workbench-snapshot") {
          return {
            disposition: "tool_result",
            status: "completed",
            result: {
              ok: true,
              output: snapshot as unknown as PluginJsonValue,
              summary: "ok"
            }
          };
        }
        return { disposition: "host_action", ok: true };
      })
    },
    context: {
      get: vi.fn(async (): Promise<PluginViewContext> => ({
        bridgeVersion: 2,
        pluginId: "cotree.seo",
        pluginVersion: "0.2.0",
        viewId: "cotree.seo.workbench",
        location: "desktop.surface.primary",
        visible: true,
        locale: "zh-CN",
        theme: { mode: "light", name: "default", designSystem: "cotree.plugin-ui.v1", density: "comfortable" }
      })),
      subscribe: vi.fn((cb: (ctx: PluginViewContext) => void) => {
        contextSubscriber = cb;
        return () => {
          contextSubscriber = undefined;
        };
      })
    },
    storage: {
      get: vi.fn(async (key: string) => ({ key, found: storageMap.has(key), value: storageMap.get(key) ?? null })),
      set: vi.fn(async (key: string, value: PluginJsonValue) => {
        storageMap.set(key, value);
        return { key, stored: true };
      }),
      delete: vi.fn(async (key: string) => ({ key, deleted: storageMap.delete(key) })),
      list: vi.fn(async () => ({ keys: [...storageMap.keys()] }))
    },
    settings: {
      read: vi.fn(async (scope?: "effective" | "user" | "workspace") => {
        if (options.bridgeV1NoSettings) {
          throw new Error("COTREE_VIEW_BRIDGE_UNAVAILABLE: settings requires bridge v2.");
        }
        return {
          pluginId: "cotree.seo",
          scope: scope ?? "workspace",
          revision: settingsRevision,
          values: workspaceValues,
          schema: {},
          scopes: ["user", "workspace"]
        };
      }),
      update: vi.fn(async (input: { scope: "workspace" | "user"; expectedRevision: string; values: Record<string, PluginJsonValue> }) => {
        if (options.bridgeV1NoSettings) {
          throw new Error("COTREE_VIEW_BRIDGE_UNAVAILABLE");
        }
        if (conflictPending) {
          conflictPending = false;
          settingsRevision = "rev-workspace-2";
          const conflictErr = new Error("Settings revision conflict: expected rev-workspace-1, current rev-workspace-2") as Error & { code: string };
          conflictErr.code = "PLUGIN_SETTINGS_REVISION_CONFLICT";
          throw conflictErr;
        }
        settingsUpdates.push({ scope: input.scope, expectedRevision: input.expectedRevision, values: input.values });
        settingsRevision = "rev-workspace-next";
        workspaceValues = input.values;
        return {
          pluginId: "cotree.seo",
          scope: input.scope,
          revision: settingsRevision,
          values: workspaceValues,
          schema: {},
          scopes: ["user", "workspace"]
        };
      }),
      waitForChange: vi.fn()
    },
    tasks: { read: vi.fn(), events: vi.fn(), cancel: vi.fn() },
    approvals: { read: vi.fn(), wait: vi.fn(), cancel: vi.fn() },
    questions: { read: vi.fn(), wait: vi.fn(), cancel: vi.fn() },
    files: { read: vi.fn(), list: vi.fn(), stageAttachment: vi.fn() },
    capabilities: { describe: vi.fn() },
    services: { call: vi.fn(), state: vi.fn(), subscribe: vi.fn(), openStream: vi.fn(), openControl: vi.fn() }
  } as unknown as PluginViewClient;

  return {
    client,
    commandCalls,
    settingsUpdates,
    storageMap,
    emitContext: (ctx: PluginViewContext) => contextSubscriber?.(ctx)
  };
}

let domRestore: (() => void) | undefined;
afterEach(() => {
  domRestore?.();
  domRestore = undefined;
});

describe("cotree.seo P1: Desktop SEO Workbench Custom View UI", () => {
  it("unwrapCommandResult unpacks Desktop tool_result envelopes, direct results, and throws on ok=false", () => {
    expect(
      unwrapCommandResult<{ v: number }>({
        disposition: "tool_result",
        status: "completed",
        result: { ok: true, output: { v: 42 } }
      })
    ).toEqual({ v: 42 });

    expect(unwrapCommandResult<{ v: number }>({ ok: true, output: { v: 7 } })).toEqual({ v: 7 });
    expect(unwrapCommandResult<{ v: number }>({ v: 99 })).toEqual({ v: 99 });

    expect(() =>
      unwrapCommandResult({
        disposition: "tool_result",
        status: "failed",
        result: { ok: false, error: { code: "SEO_ERR", message: "Boom error" }, output: { partial: true } }
      })
    ).toThrow("Boom error");
  });

  it("mounts all 4 tabs, renders SVG CWV charts, routes all actions through composer.insert/file.open/settings.open without bypassing Session", async () => {
    const dom = installMiniDom();
    domRestore = dom.restore;
    const snapshot = createSampleSnapshot();
    const mock = createMockViewClient(snapshot);

    const handle = mountSeoWorkbench(dom.root as unknown as HTMLElement, mock.client);
    await flushMicrotasks(10);

    // Tab 1: Overview rendered site profile, P0 issue, and SVG CWV chart
    expect(handle.getActiveTab()).toBe("overview");
    expect(dom.root.textContent).toContain("docs.acme.example");
    expect(dom.root.textContent).toContain("SEO_ROBOTS_DISALLOW_ALL");
    const svgs = dom.root.findAll((el) => el.tagName.toLowerCase() === "svg");
    expect(svgs.length).toBeGreaterThanOrEqual(2);

    // Global publish_unconfirmed alert strip is visible immediately on Overview
    expect(dom.root.textContent).toContain("rel_timeout_42");

    // Click "打开文件" on Tab 1 issue -> calls cotree.seo.open-file with file + line
    const openFileBtn = dom.root.findAll(
      (el) => el.tagName === "BUTTON" && el.textContent.includes("打开文件")
    )[0];
    expect(openFileBtn).toBeDefined();
    openFileBtn!.click();
    await flushMicrotasks();
    expect(mock.commandCalls.some((c) => c.commandId === "cotree.seo.open-file")).toBe(true);

    // Tab 2: Articles & Review — verify Session-routed approval carries exact contentHash and NEVER calls approve-article directly!
    handle.setActiveTab("articles");
    await flushMicrotasks();
    expect(handle.getActiveTab()).toBe("articles");
    expect(mock.storageMap.get("seo.workbench.activeTab")).toBe("articles");
    expect(dom.root.textContent).toContain("Next.js Technical SEO Review Draft");

    const approvePromptBtn = dom.root.findAll(
      (el) => el.tagName === "BUTTON" && el.textContent.includes("发起人工批准")
    )[0];
    expect(approvePromptBtn).toBeDefined();
    approvePromptBtn!.click();
    await flushMicrotasks();
    const approveInsert = mock.commandCalls.find(
      (c) =>
        c.commandId === "cotree.seo.insert-prompt" &&
        typeof (c.input as { text?: string } | undefined)?.text === "string" &&
        (c.input as { text: string }).text.includes("sha256:" + "1".repeat(64))
    );
    expect(approveInsert).toBeDefined();
    expect(mock.commandCalls.some((c) => c.commandId === "cotree.seo.approve-article")).toBe(false);
    expect(mock.commandCalls.some((c) => c.commandId === "cotree.seo.publish-execute")).toBe(false);

    // Tab 3: Ledger — verify publish_unconfirmed reconciliation panel + indexing semantics banner
    handle.setActiveTab("ledger");
    await flushMicrotasks();
    expect(dom.root.textContent).toContain("回执已受理 ≠ 搜索引擎已收录 ≠ 已获得排名");
    const reconcileBtn = dom.root.findAll(
      (el) => el.tagName === "BUTTON" && el.textContent.includes("发起发布对账")
    )[0];
    expect(reconcileBtn).toBeDefined();
    reconcileBtn!.click();
    await flushMicrotasks();
    const reconcileInsert = mock.commandCalls.find(
      (c) =>
        c.commandId === "cotree.seo.insert-prompt" &&
        typeof (c.input as { text?: string } | undefined)?.text === "string" &&
        (c.input as { text: string }).text.includes("reconcile_unconfirmed")
    );
    expect(reconcileInsert).toBeDefined();

    // Tab 4: Schedule & Settings — verify scheduled job list, Automation settings button, and settings.update with expectedRevision!
    handle.setActiveTab("settings");
    await flushMicrotasks(8);
    expect(dom.root.textContent).toContain("cron_job_42");
    const autoBtn = dom.root.findAll(
      (el) => el.tagName === "BUTTON" && el.textContent.includes("定时任务面板")
    )[0];
    expect(autoBtn).toBeDefined();
    autoBtn!.click();
    await flushMicrotasks();
    expect(mock.commandCalls.some((c) => c.commandId === "cotree.seo.open-automation-settings")).toBe(true);

    // Submit settings form (siteId & primaryDomain cleared -> MUST be omitted from payload to satisfy JSON Schema minLength!)
    const siteIdInput = dom.root.findAll((el) => el.tagName === "INPUT" && el.name === "siteId")[0];
    const domainInput = dom.root.findAll((el) => el.tagName === "INPUT" && el.name === "primaryDomain")[0];
    if (siteIdInput) {
      siteIdInput.value = "";
      siteIdInput.dispatchEvent(new MiniEvent("input"));
    }
    if (domainInput) {
      domainInput.value = "";
      domainInput.dispatchEvent(new MiniEvent("input"));
    }
    const form = dom.root.findAll((el) => el.tagName === "FORM")[0];
    expect(form).toBeDefined();
    form!.dispatchEvent(new MiniEvent("submit"));
    await flushMicrotasks(8);

    expect(mock.settingsUpdates).toHaveLength(1);
    expect(mock.settingsUpdates[0]!.scope).toBe("workspace");
    expect(mock.settingsUpdates[0]!.expectedRevision).toBe("rev-workspace-1");
    expect("siteId" in mock.settingsUpdates[0]!.values).toBe(false);
    expect("primaryDomain" in mock.settingsUpdates[0]!.values).toBe(false);

    handle.dispose();
  });

  it("neutralizes XSS payloads in untrusted snapshot content, recovers non-destructively from settings revision conflicts, and degrades cleanly on Bridge v1", async () => {
    const dom = installMiniDom();
    domRestore = dom.restore;
    const xssPayload = `<script>window.__xss=1</script><img src=x onerror="alert(1)">`;
    const xssSnapshot = createSampleSnapshot({
      articles: [
        {
          articleId: "xss-article",
          slug: "xss-test",
          title: `Untrusted ${xssPayload}`,
          targetKeyword: xssPayload,
          canonicalUrl: "https://docs.acme.example/blog/xss-test",
          status: "pending_review",
          contentHash: "sha256:" + "5".repeat(64),
          updatedAt: "2026-12-10T04:00:00Z",
          draftPath: ".seo/articles/xss-article/draft.md",
          draftExcerpt: `Excerpt ${xssPayload}`
        }
      ],
      unconfirmedPublishes: [
        {
          articleId: "xss-article",
          title: xssPayload,
          releaseId: "rel_xss",
          evidence: xssPayload,
          remoteProbeHint: xssPayload,
          nextAction: "Reconcile",
          recordedAt: "2026-12-10T04:00:00Z"
        }
      ]
    });

    // 1. XSS + revision conflict recovery
    const conflictMock = createMockViewClient(xssSnapshot, { settingsConflictOnce: true });
    const h1 = mountSeoWorkbench(dom.root as unknown as HTMLElement, conflictMock.client);
    await flushMicrotasks(10);

    h1.setActiveTab("articles");
    await flushMicrotasks();
    // Zero <script> or <img> nodes may exist in DOM; payload must appear strictly as inert textContent!
    expect(dom.root.findAll((el) => el.tagName === "SCRIPT")).toHaveLength(0);
    expect(dom.root.findAll((el) => el.tagName === "IMG")).toHaveLength(0);
    expect(dom.root.textContent).toContain(xssPayload);

    // Revision conflict on save triggers re-read without crashing and succeeds on retry
    h1.setActiveTab("settings");
    await flushMicrotasks(8);
    const form = dom.root.findAll((el) => el.tagName === "FORM")[0]!;
    form.dispatchEvent(new MiniEvent("submit"));
    await flushMicrotasks(10);
    expect(conflictMock.settingsUpdates).toHaveLength(0);
    expect(dom.root.textContent).toContain("冲突");

    // Re-submit with refreshed revision succeeds
    const formAfterConflict = dom.root.findAll((el) => el.tagName === "FORM")[0]!;
    formAfterConflict.dispatchEvent(new MiniEvent("submit"));
    await flushMicrotasks(10);
    expect(conflictMock.settingsUpdates).toHaveLength(1);
    expect(conflictMock.settingsUpdates[0]!.expectedRevision).toBe("rev-workspace-2");
    h1.dispose();

    // 2. Bridge v1 fallback (settings unavailable -> read-only guidance, no crash)
    dom.root.replaceChildren();
    const v1Mock = createMockViewClient(createSampleSnapshot(), { bridgeV1NoSettings: true });
    const h2 = mountSeoWorkbench(dom.root as unknown as HTMLElement, v1Mock.client);
    await flushMicrotasks(10);
    h2.setActiveTab("settings");
    await flushMicrotasks(8);
    expect(dom.root.textContent).toContain("只读模式");
    expect(dom.root.textContent).toContain("COTREE_VIEW_BRIDGE_UNAVAILABLE");
    h2.dispose();
  });

  it("built Custom View bundle strictly honors connect-src: none CSP (zero external URLs, zero inline scripts, zero innerHTML sinks)", async () => {
    const built = await buildSeoPlugin();
    const indexHtml = readFileSync(path.join(built.packageDir, "ui/index.html"), "utf8");
    const appJs = readFileSync(path.join(built.packageDir, "ui/app.js"), "utf8");
    const appCss = readFileSync(path.join(built.packageDir, "ui/app.css"), "utf8");

    expect(indexHtml).toContain('href="app.css"');
    expect(indexHtml).toContain('src="app.js"');
    expect(indexHtml).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(indexHtml).not.toMatch(/\son[a-z]+\s*=/i);

    // Check for any external http(s) URLs in HTML, CSS, or JS (allowing only W3C SVG XML namespace)
    const strippedJs = appJs.replaceAll("http://www.w3.org/2000/svg", "");
    expect(indexHtml).not.toMatch(/https?:\/\//i);
    expect(appCss).not.toMatch(/https?:\/\//i);
    expect(strippedJs).not.toMatch(/https?:\/\//i);

    // Zero dangerous DOM HTML injection sinks in UI source
    const uiSource = readFileSync(path.resolve(built.packageDir, "../../../ui/app.ts"), "utf8");
    expect(uiSource).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/);
  });
});
