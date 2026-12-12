import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ensureAgentDirs } from "@cotree/agent-config";
import { createId, parseToolResultPresentation, validateUiBlockDocument, type JsonObject, type JsonValue, type ToolContext, type ToolResult } from "@cotree/agent-core";
import { ArtifactRepository, EventRepository, openAgentDatabase, RunRepository } from "@cotree/agent-state/db";
import { ArtifactStore, EventStore } from "@cotree/agent-state/events";
import { ToolDispatcher, ToolRegistry } from "@cotree/agent-tools";
import {
  createExtensionContributionSnapshot,
  discoverPluginRegistry,
  evaluatePluginInstallGate,
  executePluginFileCapability,
  grantPluginExecutionTrust,
  installPluginPackageSource,
  listPluginAgentRecords,
  listPluginSkillRecords,
  readPluginPresentationAsset,
  readPluginPresentationDetails,
  registerDefaultAgentLoopPluginTools,
  setPluginEnabled,
  validatePluginManifest
} from "@cotree/agent-plugins";
import type { PluginNetworkResponse, PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import { buildSeoPlugin } from "../scripts/build.mjs";
import plugin from "../src/index.js";
import { createManifest } from "../src/manifest.js";

const cleanups: Array<() => Promise<void>> = [];
let builtPackage: Awaited<ReturnType<typeof buildSeoPlugin>>;
let isolatedHome: string;

beforeAll(async () => {
  isolatedHome = mkdtempSync(path.join(tmpdir(), "cotree-seo-install-"));
  vi.stubEnv("COTREE_HOME", isolatedHome);
  vi.stubEnv("COTREE_CONTROL_STATE_DIR", path.join(isolatedHome, "control"));
  builtPackage = await buildSeoPlugin();
  await installPluginPackageSource(builtPackage.archivePath, {
    workspace: process.cwd(),
    yes: true,
    state: "disabled"
  });
  grantPluginExecutionTrust("cotree.seo", {
    workspace: process.cwd(),
    yes: true,
    reason: "Isolated automated SEO plugin test"
  });
  setPluginEnabled("cotree.seo", "enabled", { workspace: process.cwd(), yes: true });
}, 30_000);

afterAll(async () => {
  for (const fn of cleanups.reverse()) await fn();
  rmSync(isolatedHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function createMemoryContext(
  initialFiles: Record<string, string> = {},
  overrides: {
    settings?: Record<string, JsonValue>;
    networkFetch?: (req: unknown) => Promise<PluginNetworkResponse>;
    credentialFetch?: (req: unknown) => Promise<PluginNetworkResponse>;
    browser?: Partial<PluginToolContext["browser"]>;
    automations?: Partial<PluginToolContext["automations"]>;
    toolsCall?: (name: string, input?: JsonValue) => Promise<JsonValue>;
  } = {}
) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const storage = new Map<string, JsonValue>();
  const artifacts: Array<{ id: string; content: string; summary?: string }> = [];
  const abortController = new AbortController();

  const context: PluginToolContext = {
    signal: abortController.signal,
    runId: "run_unit_test",
    agentId: "agent_unit_test",
    sessionId: "sess_unit_test",
    workspace: "/virtual/workspace",
    target: "local",
    capabilities: {
      describe: vi.fn().mockResolvedValue({ apiVersion: 1, context: "tool", capabilities: [], limits: {} })
    },
    settings: {
      read: vi.fn().mockResolvedValue({
        pluginId: "cotree.seo",
        scope: "effective",
        revision: "rev-1",
        values: overrides.settings ?? { seoDir: ".seo" },
        schema: {},
        scopes: ["user", "workspace"]
      }),
      update: vi.fn(),
      waitForChange: vi.fn()
    },
    files: {
      read: vi.fn(async (relPath: string) => {
        const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
        const content = files.get(normalized);
        if (content === undefined) {
          const err = new Error(`File not found: ${normalized}`) as Error & { code: string };
          err.code = "PLUGIN_FILE_NOT_FOUND";
          throw err;
        }
        return { path: normalized, encoding: "utf8" as const, bytes: Buffer.byteLength(content, "utf8"), content };
      }),
      write: vi.fn(async (relPath: string, content: string) => {
        const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
        files.set(normalized, content);
        return { path: normalized, bytes: Buffer.byteLength(content, "utf8"), written: true as const };
      }),
      list: vi.fn(async (relPath = ".", options?: { recursive?: boolean }) => {
        const prefix = relPath === "." ? "" : `${relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")}/`;
        const entries: Array<{ path: string; kind: "file" | "directory" | "symlink" | "other" }> = [];
        const seenDirs = new Set<string>();
        for (const key of files.keys()) {
          if (prefix && !key.startsWith(prefix)) continue;
          const rest = prefix ? key.slice(prefix.length) : key;
          const slash = rest.indexOf("/");
          if (slash === -1) {
            entries.push({ path: key, kind: "file" });
          } else {
            const firstDir = prefix ? `${prefix}${rest.slice(0, slash)}` : rest.slice(0, slash);
            if (!seenDirs.has(firstDir)) {
              seenDirs.add(firstDir);
              entries.push({ path: firstDir, kind: "directory" });
            }
            if (options?.recursive) {
              entries.push({ path: key, kind: "file" });
            }
          }
        }
        return { path: relPath, entries };
      })
    },
    storage: {
      get: vi.fn(async (key: string) => ({ key, found: storage.has(key), value: storage.get(key) ?? null })),
      set: vi.fn(async (key: string, value: JsonValue) => {
        storage.set(key, value);
        return { key, stored: true as const, bytes: JSON.stringify(value).length };
      }),
      delete: vi.fn(async (key: string) => ({ key, deleted: storage.delete(key) })),
      list: vi.fn(async (prefix = "") => ({ keys: [...storage.keys()].filter((k) => k.startsWith(prefix)) }))
    },
    artifacts: {
      create: vi.fn(async (input) => {
        const id = `art_${artifacts.length + 1}`;
        artifacts.push({ id, content: input.content, summary: input.summary });
        return { artifact: { id, type: input.type ?? "json", path: `.cotree/artifacts/${id}.json`, uri: `artifact://${id}` } };
      }),
      reference: vi.fn(),
      read: vi.fn()
    },
    network: {
      fetch: vi.fn(
        overrides.networkFetch ??
          (async (): Promise<PluginNetworkResponse> => ({
            url: "",
            status: 200,
            headers: {},
            bodyEncoding: "utf8",
            body: "{}",
            bytes: 2
          }))
      ),
      openStream: vi.fn(),
      readStream: vi.fn(),
      closeStream: vi.fn(),
      stream: vi.fn()
    },
    credentials: {
      fetch: vi.fn(
        overrides.credentialFetch ??
          (async (): Promise<PluginNetworkResponse> => ({
            url: "",
            status: 200,
            headers: {},
            bodyEncoding: "utf8",
            body: "{}",
            bytes: 2
          }))
      )
    },
    browser: {
      listTabs: vi.fn().mockResolvedValue({ tabs: [] }),
      snapshot: vi.fn().mockResolvedValue({ url: "", title: "", text: "" }),
      inspect: vi.fn().mockResolvedValue({}),
      devtools: vi.fn().mockResolvedValue({}),
      act: vi.fn().mockResolvedValue({}),
      screenshot: vi.fn().mockResolvedValue({ output: {} }),
      ...overrides.browser
    },
    tools: {
      list: vi.fn().mockResolvedValue({ tools: [] }),
      describe: vi.fn(),
      call: vi.fn(overrides.toolsCall ?? (async () => ({ status: 200, text: "" })))
    },
    automations: {
      list: vi.fn().mockResolvedValue({ jobs: [], currentTime: new Date().toISOString(), timezone: "Asia/Shanghai", executionHostAvailable: true }),
      get: vi.fn(),
      runs: vi.fn(),
      create: vi.fn(async (req) => ({
        id: "cron_job_01",
        jobId: "cron_job_01",
        name: req.name,
        prompt: req.prompt,
        schedule: req.schedule,
        enabled: true,
        revision: 1,
        nextRunAt: req.schedule.kind === "once" ? req.schedule.runAt : new Date(Date.now() + 900_000).toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        executionHostAvailable: true
      })),
      update: vi.fn(async (id, expectedRevision, patch) => ({
        id,
        jobId: id,
        prompt: "updated",
        schedule: patch.schedule ?? { kind: "once", runAt: new Date(Date.now() + 7200_000).toISOString() },
        enabled: true,
        revision: expectedRevision + 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        executionHostAvailable: true
      })),
      pause: vi.fn(),
      resume: vi.fn(),
      delete: vi.fn(async (id) => ({ id, deleted: true as const, running: [], executionHostAvailable: true })),
      runNow: vi.fn(async (id) => ({ accepted: true, jobId: id })),
      ...overrides.automations
    },
    tasks: {} as PluginToolContext["tasks"],
    process: {} as PluginToolContext["process"],
    questions: {} as PluginToolContext["questions"],
    approvals: {} as PluginToolContext["approvals"],
    sessions: {} as PluginToolContext["sessions"],
    workflows: {} as PluginToolContext["workflows"],
    models: {} as PluginToolContext["models"],
    connections: {} as PluginToolContext["connections"],
    computer: {} as PluginToolContext["computer"],
    services: {} as PluginToolContext["services"]
  };

  return { context, files, storage, artifacts };
}

function createHostFixture() {
  const workspace = mkdtempSync(path.join(tmpdir(), "cotree-seo-host-"));
  const db = openAgentDatabase(ensureAgentDirs(workspace).agentDir);
  const events = new EventRepository(db);
  const runs = new RunRepository(db);
  const root = new AbortController();
  const runId = createId("run");
  const sessionId = `seo-session-${runId}`;
  runs.create({
    id: runId,
    workspace,
    userCommand: "SEO plugin host integration",
    status: "running",
    metadata: { sessionId },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  });

  const eventStore = new EventStore(workspace, events);
  const artifactStore = new ArtifactStore(new ArtifactRepository(db), eventStore);
  const context: ToolContext = {
    runId,
    sessionId,
    workspace,
    agentId: "seo-test-agent",
    target: "local",
    abortSignal: root.signal,
    approvalPolicy: { authorize: async () => ({ status: "approved", reason: "Isolated test harness" }) },
    artifactStore,
    eventSink: eventStore
  };
  const registry = new ToolRegistry();
  registerDefaultAgentLoopPluginTools(registry, { workspace });
  const dispatcher = new ToolDispatcher(registry);

  async function invoke(suffix: string, input: JsonObject, overrides: Partial<ToolContext> = {}): Promise<ToolResult> {
    const dispatched = await dispatcher.dispatchProgrammatic({
      toolName: `PluginCoTreeSeo${suffix}`,
      input,
      context: { ...context, ...overrides }
    });
    return dispatched.result;
  }

  cleanups.push(async () => {
    root.abort();
    await dispatcher.closeRun(runId);
    db.close();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  return { workspace, registry, invoke };
}

function writeWorkspaceFile(workspace: string, rel: string, content: string) {
  const full = path.join(workspace, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

describe("cotree.seo Manifest, Install Gate, and Host Boundary", () => {
  it("validates Manifest v4 with zero errors and passes plugin gate with zero blockers", () => {
    const manifest = createManifest();
    const validation = validatePluginManifest(manifest);
    expect(validation.ok, JSON.stringify(validation.issues, null, 2)).toBe(true);
    expect(validation.issues.filter((i) => i.severity === "error")).toHaveLength(0);

    const gate = evaluatePluginInstallGate("cotree.seo", {
      workspace: process.cwd(),
      version: "0.2.0"
    });
    expect(gate.summary.blockers, JSON.stringify(gate.issues, null, 2)).toBe(0);
    expect(gate.installAllowed).toBe(true);
  });

  it("registers all 15 agent tools (plus never-exposed workbench_snapshot), 4 skills, 3 agents, 1 active Custom View, and presentation assets", () => {
    const host = createHostFixture();
    const expectedAgentTools = [
      "PluginCoTreeSeoDetectSite",
      "PluginCoTreeSeoAuditStatic",
      "PluginCoTreeSeoAuditRuntime",
      "PluginCoTreeSeoAuditPagespeed",
      "PluginCoTreeSeoArticleManage",
      "PluginCoTreeSeoApproveArticle",
      "PluginCoTreeSeoSchedulePublish",
      "PluginCoTreeSeoPublishExecute",
      "PluginCoTreeSeoVerifyRelease",
      "PluginCoTreeSeoSubmitIndexing",
      "PluginCoTreeSeoPlanKeywords",
      "PluginCoTreeSeoRedirectManage",
      "PluginCoTreeSeoLinksCheck",
      "PluginCoTreeSeoTrackMetrics",
      "PluginCoTreeSeoReport"
    ];
    for (const name of expectedAgentTools) {
      expect(host.registry.get(name), `missing registered tool ${name}`).toBeDefined();
    }
    expect(host.registry.get("PluginCoTreeSeoWorkbenchSnapshot")).toBeUndefined();
    expect(plugin.tools?.workbench_snapshot).toBeDefined();
    expect(host.registry.get("PluginCoTreeSeoApproveArticle")?.spec.requiresApproval).toBe(true);
    expect(host.registry.get("PluginCoTreeSeoPublishExecute")?.spec.requiresApproval).toBe(true);

    const skills = listPluginSkillRecords({ workspace: host.workspace }).filter((s) => s.metadata?.pluginId === "cotree.seo");
    expect(skills.map((s) => s.name).sort()).toEqual([
      "cotree.seo.seo-code-implementation",
      "cotree.seo.seo-content-pipeline",
      "cotree.seo.seo-ongoing-maintenance",
      "cotree.seo.seo-technical-audit"
    ]);

    const agents = listPluginAgentRecords({ workspace: host.workspace }).filter((a) => a.pluginId === "cotree.seo");
    expect(agents.find((a) => a.name === "cotree.seo.seo-auditor")?.toolMode).toBe("read_only");
    expect(agents.find((a) => a.name === "cotree.seo.seo-coder")?.toolMode).toBe("workspace_write");
    expect(agents.find((a) => a.name === "cotree.seo.seo-editor")?.toolMode).toBe("workspace_write");

    const desktopSnapshot = createExtensionContributionSnapshot({
      workspace: host.workspace,
      host: "desktop",
      kernelVersion: "0.1.0",
      hostVersion: "0.1.0"
    });
    const workbenchView = desktopSnapshot.views.find((v) => v.id === "cotree.seo.workbench");
    expect(workbenchView).toBeDefined();
    expect(workbenchView?.status).toBe("active");
    expect(workbenchView?.custom).toBe(true);
    const openCmd = desktopSnapshot.commands.find((c) => c.id === "cotree.seo.open-workbench");
    expect(openCmd?.status).toBe("active");
    expect(openCmd?.action).toEqual({ kind: "view.open", viewId: "cotree.seo.workbench" });

    // Verify CoTree Desktop Plugin Presentation loader reads icon, darkIcon, screenshots, and README cleanly
    const installedEntry = discoverPluginRegistry({ workspace: host.workspace }).entries.find(
      (e) => e.scope === "installed" && e.pluginId === "cotree.seo" && e.active
    );
    expect(installedEntry).toBeDefined();
    const details = readPluginPresentationDetails(installedEntry!);
    expect(details.diagnostics).toEqual([]);
    expect(details.readme?.markdown).toContain("cotree.seo");
    expect(details.screenshots).toEqual(["assets/preview-audit.svg", "assets/preview-workbench.svg"]);
    for (const assetPath of [
      "assets/icon.svg",
      "assets/icon-dark.svg",
      "assets/preview-audit.svg",
      "assets/preview-workbench.svg"
    ]) {
      const asset = readPluginPresentationAsset(installedEntry!, assetPath);
      expect(asset.dataUrl.startsWith("data:image/svg+xml;base64,")).toBe(true);
    }
  });

  it("verifies .seo/** dot-directory read/write under tight ToolPathPolicy and rejects out-of-scope writes", async () => {
    const host = createHostFixture();
    writeWorkspaceFile(
      host.workspace,
      "package.json",
      JSON.stringify({ name: "tight-policy-next", dependencies: { next: "15.1.0", react: "19.0.0" } })
    );
    writeWorkspaceFile(host.workspace, "next.config.mjs", "export default {};\n");
    writeWorkspaceFile(host.workspace, "app/layout.tsx", "export default function L({children}:any){return <html lang='en'><body>{children}</body></html>;}\n");

    const detect = await host.invoke(
      "DetectSite",
      { primaryDomain: "https://tight.acme.example", writeProfile: true },
      { pathPolicy: { allowedPaths: [".seo", "package.json", "next.config.mjs", "app"] } }
    );
    expect(detect.ok, JSON.stringify(detect)).toBe(true);
    expect(detect.output, JSON.stringify(detect)).toMatchObject({ status: "detected", profileWritten: true });
    const siteJson = JSON.parse(readFileSync(path.join(host.workspace, ".seo/site.json"), "utf8"));
    expect(siteJson.stack.framework).toBe("nextjs-app-router");

    // Out-of-scope write outside .seo/** / seo/** must be denied by capability broker
    const parsedManifest = validatePluginManifest(createManifest()).manifest!;
    await expect(
      executePluginFileCapability({
        capability: "files.write",
        requestInput: { path: "app/page.tsx", content: "// unauthorized" },
        manifest: parsedManifest,
        workspace: host.workspace,
        maxBytes: 65536
      })
    ).rejects.toThrow(/PLUGIN_CAPABILITY_PERMISSION_DENIED|Manifest does not grant/);
  });
});

describe("detect_site and 4-defect demo site audit closure", () => {
  it("flags monorepo as needs_confirmation and detects multiple stacks deterministically", async () => {
    const mono = createMemoryContext({
      "pnpm-workspace.yaml": "packages:\n  - apps/web\n  - services/api\n",
      "package.json": JSON.stringify({ name: "acme-mono", dependencies: { next: "15.0.0" } })
    });
    const monoRes = await plugin.tools!.detect_site!({ writeProfile: true }, mono.context);
    expect(monoRes.ok).toBe(true);
    expect((monoRes.output as JsonObject).status).toBe("needs_confirmation");
    expect((monoRes.output as JsonObject).profileWritten).toBe(false);

    const spring = createMemoryContext({
      "pom.xml": "<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>"
    });
    const springRes = await plugin.tools!.detect_site!({ writeProfile: false }, spring.context);
    expect(springRes.ok).toBe(true);
    expect(((springRes.output as JsonObject).stack as JsonObject).framework).toBe("java-spring-boot");
  });

  it("detects 4 planted Next.js defects plus Spring Security and cloaking, then drops to zero after fixing", async () => {
    const mem = createMemoryContext({
      "package.json": JSON.stringify({ name: "demo-site", dependencies: { next: "15.1.0", react: "19.0.0" } }),
      "next.config.mjs": "export default {};\n",
      "public/robots.txt": "User-agent: *\nDisallow: /\n",
      "app/layout.tsx": "export default function RootLayout({ children }: any) { return <html><body>{children}</body></html>; }\n",
      "app/page.tsx": "export default function Page() { return <main><h1>Welcome</h1><img src='/hero.png' /></main>; }\n"
    });

    const before = await plugin.tools!.audit_static!({ saveReport: true }, mem.context);
    expect(before.ok).toBe(true);
    const beforeIssues = ((before.output as JsonObject).issues as Array<{ rule: string; severity: string }>).map(
      (i) => i.rule
    );
    expect(beforeIssues).toEqual(
      expect.arrayContaining([
        "SEO_ROBOTS_DISALLOW_ALL",
        "SEO_SITEMAP_MISSING",
        "SEO_MISSING_CANONICAL",
        "SEO_MISSING_JSON_LD",
        "SEO_IMAGE_MISSING_ALT"
      ])
    );

    // Fix all planted defects
    mem.files.set("public/robots.txt", "User-agent: *\nAllow: /\nDisallow: /admin\nSitemap: https://docs.acme.example/sitemap.xml\n");
    mem.files.set(
      "app/sitemap.ts",
      "export default function sitemap() { return [{ url: 'https://docs.acme.example/', lastModified: new Date() }]; }\n"
    );
    mem.files.set(
      "app/layout.tsx",
      `export const metadata = {
        metadataBase: new URL("https://docs.acme.example"),
        title: { default: "Acme Docs", template: "%s | Acme Docs" },
        description: "Official engineering documentation for Acme platform.",
        alternates: { canonical: "https://docs.acme.example/" },
        openGraph: { title: "Acme Docs", description: "Official engineering documentation." }
      };
      export default function RootLayout({ children }: any) {
        return <html lang="en"><body><script type="application/ld+json">{JSON.stringify({"@context":"https://schema.org","@type":"WebSite","name":"Acme Docs"})}</script>{children}</body></html>;
      }\n`
    );
    mem.files.set(
      "app/page.tsx",
      "export default function Page() { return <main><h1>Welcome to Acme Docs</h1><img src='/hero.png' alt='Acme architecture overview' width={800} height={450} /></main>; }\n"
    );

    const after = await plugin.tools!.audit_static!({ saveReport: true }, mem.context);
    expect(after.ok).toBe(true);
    expect((after.output as JsonObject).counts).toEqual({ P0: 0, P1: 0, P2: 0, P3: 0 });
    expect((after.output as JsonObject).score).toBe(100);

    // Also verify P0 cloaking UA branch & Spring Security /robots.txt block detection
    const secMem = createMemoryContext({
      "src/middleware.ts": "export function middleware(req: any) { const ua = req.headers.get('user-agent'); if (/Googlebot/i.test(ua)) return renderSpecialBotHtml(); }\n",
      "src/main/java/SecurityConfig.java":
        "class SecurityConfig { void configure(HttpSecurity http) { http.authorizeHttpRequests(a -> a.anyRequest().authenticated()); } }\n"
    });
    const secRes = await plugin.tools!.audit_static!({ paths: ["src/middleware.ts", "src/main/java/SecurityConfig.java"] }, secMem.context);
    const secRules = ((secRes.output as JsonObject).issues as Array<{ rule: string }>).map((i) => i.rule);
    expect(secRules).toEqual(expect.arrayContaining(["SEO_CLOAKING_UA_BRANCH", "SEO_SPRING_SECURITY_BLOCKS_ROBOTS"]));
  });

  it("audits runtime via Plane B browser devtools + raw HTML comparison to expose CSR-only hydration gap and X-Robots-Tag", async () => {
    const renderedHtml = `<!doctype html><html lang="en"><head>
      <title>Acme SEO Runtime Guide</title>
      <meta name="description" content="Complete runtime guide for server rendered SEO metadata and structured data.">
      <link rel="canonical" href="https://docs.acme.example/guide">
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"Acme SEO Runtime Guide"}</script>
    </head><body><h1>Acme SEO Runtime Guide</h1><p>${"server rendered technical documentation content ".repeat(20)}</p></body></html>`;

    const rawHtml = `<!doctype html><html lang="en"><head><title>App</title></head><body><div id="root"></div></body></html>`;

    const mem = createMemoryContext(
      { ".seo/cache/raw.html": rawHtml },
      {
        browser: {
          listTabs: vi.fn().mockResolvedValue({ tabs: [{ tabId: "tab-1", url: "https://docs.acme.example/guide" }] }),
          snapshot: vi.fn().mockResolvedValue({ tabId: "tab-1", url: "https://docs.acme.example/guide", title: "Acme SEO Runtime Guide", text: "guide" }),
          devtools: vi.fn(async (req: unknown): Promise<JsonValue> => {
            const op = (req as { operation?: string }).operation;
            if (op === "dom.html") return { html: renderedHtml };
            if (op === "network.list") {
              return { requests: [{ requestId: "req-1", url: "https://docs.acme.example/guide", status: 200, resourceType: "Document" }] };
            }
            if (op === "network.request") {
              return { responseHeaders: { "x-robots-tag": "noindex, nofollow", "content-type": "text/html" } };
            }
            return {};
          })
        }
      }
    );

    const result = await plugin.tools!.audit_runtime!(
      { url: "https://docs.acme.example/guide", rawHtmlFile: ".seo/cache/raw.html" },
      mem.context
    );
    expect(result.ok).toBe(true);
    const out = result.output as JsonObject;
    expect(out.observationSource).toBe("browser_devtools");
    expect(out.httpStatus).toBe(200);
    expect(out.xRobotsTag).toBe("noindex, nofollow");
    expect((out.csrHydrationGap as JsonObject).csrOnlyDetected).toBe(true);
    const rules = (out.issues as Array<{ rule: string }>).map((i) => i.rule);
    expect(rules).toEqual(expect.arrayContaining(["SEO_CSR_HYDRATION_GAP", "SEO_RUNTIME_NOINDEX_ACTIVE"]));
  });

  it("queries PageSpeed Insights v5, appends CWV JSONL snapshot, and respects 429 Retry-After", async () => {
    const psiBody = JSON.stringify({
      lighthouseResult: {
        categories: { performance: { score: 0.92 }, seo: { score: 0.98 } },
        audits: {
          "largest-contentful-paint": { numericValue: 1850, score: 0.95, title: "LCP" },
          "cumulative-layout-shift": { numericValue: 0.03, score: 0.99, title: "CLS" },
          "server-response-time": { numericValue: 180, score: 0.97, title: "TTFB" },
          "render-blocking-resources": { numericValue: 420, score: 0.45, title: "Eliminate render-blocking resources", displayValue: "420 ms" }
        }
      },
      loadingExperience: { metrics: { INTERACTION_TO_NEXT_PAINT: { percentile: 112 } } }
    });

    const mem = createMemoryContext({}, {
      networkFetch: async () => ({
        url: "https://www.googleapis.com/pagespeedonline/v5/runPagespeed",
        status: 200,
        headers: {},
        bodyEncoding: "utf8",
        body: psiBody,
        bytes: psiBody.length
      })
    });

    const res = await plugin.tools!.audit_pagespeed!({ url: "https://docs.acme.example/", strategy: "mobile" }, mem.context);
    expect(res.ok).toBe(true);
    const out = res.output as JsonObject;
    expect((out.scores as JsonObject).seo).toBe(98);
    expect((out.cwv as JsonObject).inpMs).toBe(112);
    expect(out.snapshotWritten).toBe(true);

    // 429 test
    const rateMem = createMemoryContext({}, {
      networkFetch: async () => ({
        url: "https://www.googleapis.com/pagespeedonline/v5/runPagespeed",
        status: 429,
        headers: { "Retry-After": "120" },
        bodyEncoding: "utf8",
        body: "{}",
        bytes: 2
      })
    });
    const rateRes = await plugin.tools!.audit_pagespeed!({ url: "https://docs.acme.example/" }, rateMem.context);
    expect(rateRes.ok).toBe(false);
    expect(rateRes.error?.code).toBe("SEO_PAGESPEED_RATE_LIMITED");
    expect((rateRes.output as JsonObject).retryAfterSec).toBe(120);
  });
});

describe("End-to-end content pipeline, guardrails, hash drift, idempotency, reconciliation, verification, and indexing", () => {
  const validArticleBody = [
    "# Next.js App Router Technical SEO Playbook",
    "",
    "Building discoverable Next.js App Router applications requires server-rendered HTML, deterministic canonical tags, clean robots directives, and accurate XML sitemaps.",
    "",
    "## Metadata & Canonical Strategy",
    "",
    "Define `metadataBase` in the root layout and use `generateMetadata` on dynamic routes so crawlers always receive unique titles and descriptions on the initial HTML response. Review our [static audit checklist](/docs/static-audit) and [deployment verification guide](/docs/release-verify) for real-world examples.",
    "",
    "![Server-side metadata pipeline diagram](/images/metadata-flow.png)",
    "",
    "## Structured Data & Verification",
    "",
    "Render JSON-LD directly from Server Components so its headline, author, and publication date match the visible article text. Always compare raw curl HTML with hydrated DOM before marking a release healthy, and never expose localhost or preview domains in canonical URLs or sitemap entries."
  ].join("\n");

  it("enforces guardrails: keyword stuffing, schema mismatch, cannibalization, and near-duplicate similarity", async () => {
    const mem = createMemoryContext({
      ".seo/site.json": JSON.stringify({
        schemaVersion: 1,
        siteId: "acme-docs",
        primaryDomain: "https://docs.acme.example",
        defaultLocale: "en-US",
        timezone: "UTC",
        stack: { framework: "nextjs-app-router", routerKind: "app-router", backend: "node-nextjs", ssrCapability: "hybrid", cmsHints: [], ciHints: [], isMonorepo: false, detectedAt: "2026-12-05T00:00:00Z", confidence: 0.95, evidenceFiles: [], existingSeoFiles: [], verifiedByUser: true },
        publishAdapters: [{ id: "default-git-static", kind: "git_static", targetPathTemplate: "content/blog/{{slug}}.mdx" }],
        indexing: { sitemapUrl: "https://docs.acme.example/sitemap.xml" },
        guardrails: { protectedRoutes: ["/admin/*"], maxPostsPerDay: 2, requireHumanApproval: true, maxKeywordDensityPct: 2.5, blockerKeywordDensityPct: 4.5, similarityBlockerThreshold: 0.7, approvalWindowHours: 72 }
      })
    });

    // 1. Stuffed + Schema mismatch article fails submit_review
    await plugin.tools!.article_manage!(
      {
        action: "create",
        articleId: "bad-article",
        slug: "bad-article",
        title: "Widget Guide",
        description: "A test description with enough length to pass meta description length advisory checks cleanly.",
        targetKeyword: "turbo widget",
        frontmatter: {
          jsonLd: {
            "@context": "https://schema.org",
            "@type": "FAQPage",
            headline: "Completely Unrelated Fake Headline",
            mainEntity: [{ "@type": "Question", name: "Invisible FAQ question never shown in article?" }]
          }
        },
        markdown: "# Widget Guide\n\nturbo widget turbo widget turbo widget turbo widget turbo widget turbo widget.\n\n![](https://docs.acme.example/no-alt.png)\n"
      },
      mem.context
    );
    const badSubmit = await plugin.tools!.article_manage!({ action: "submit_review", articleId: "bad-article" }, mem.context);
    expect(badSubmit.ok).toBe(false);
    expect(badSubmit.error?.code).toBe("SEO_GUARDRAILS_FAILED");
    const blockerCodes = (((badSubmit.output as JsonObject).guardrails as JsonObject).blockers as Array<{ code: string }>).map(
      (b) => b.code
    );
    expect(blockerCodes).toEqual(
      expect.arrayContaining([
        "SEO_GUARDRAIL_KEYWORD_STUFFING",
        "SEO_GUARDRAIL_IMAGE_MISSING_ALT",
        "SEO_GUARDRAIL_SCHEMA_MISMATCH"
      ])
    );

    // 2. Create a valid baseline article, then a cannibalizing / near-duplicate second article
    await plugin.tools!.article_manage!(
      {
        action: "create",
        articleId: "good-article-1",
        slug: "nextjs-seo-playbook",
        title: "Next.js App Router Technical SEO Playbook",
        description: "Practical guide to Next.js App Router SEO metadata, canonical URLs, sitemaps, and verification.",
        targetKeyword: "Next.js App Router SEO",
        sources: ["https://nextjs.org/docs/app/api-reference/functions/generate-metadata"],
        markdown: validArticleBody
      },
      mem.context
    );
    const dupCreate = await plugin.tools!.article_manage!(
      {
        action: "create",
        articleId: "dup-article-2",
        slug: "nextjs-seo-playbook-copy",
        title: "Next.js App Router Technical SEO Playbook Copy",
        description: "Duplicate article testing cannibalization and n-gram similarity blocker guardrails.",
        targetKeyword: "Next.js App Router SEO",
        markdown: validArticleBody
      },
      mem.context
    );
    expect(dupCreate.ok).toBe(true);
    const dupLint = await plugin.tools!.article_manage!({ action: "lint", articleId: "dup-article-2" }, mem.context);
    const dupCodes = (((dupLint.output as JsonObject).guardrails as JsonObject).blockers as Array<{ code: string }>).map(
      (b) => b.code
    );
    expect(dupCodes).toEqual(expect.arrayContaining(["SEO_GUARDRAIL_CANNIBALIZATION", "SEO_GUARDRAIL_NEAR_DUPLICATE"]));
  });

  it("runs full lifecycle: submit -> approve -> drift block -> re-approve -> schedule -> idempotent publish -> stale-cache verify -> live verify -> IndexNow", async () => {
    const indexNowCalls: unknown[] = [];
    const mem = createMemoryContext(
      {
        ".seo/site.json": JSON.stringify({
          schemaVersion: 1,
          siteId: "acme-docs",
          primaryDomain: "https://docs.acme.example",
          defaultLocale: "en-US",
          timezone: "Asia/Shanghai",
          stack: { framework: "nextjs-app-router", routerKind: "app-router", backend: "node-nextjs", ssrCapability: "hybrid", cmsHints: [], ciHints: [], isMonorepo: false, detectedAt: "2026-12-05T00:00:00Z", confidence: 0.96, evidenceFiles: [], existingSeoFiles: [], verifiedByUser: true },
          publishAdapters: [
            { id: "default-git-static", kind: "git_static", targetPathTemplate: "content/blog/{{slug}}.mdx", buildVerifyCommand: "pnpm build" }
          ],
          indexing: {
            sitemapUrl: "https://docs.acme.example/sitemap.xml",
            indexNow: { enabled: true, host: "docs.acme.example", key: "acme-indexnow-key-2026", keyLocation: "https://docs.acme.example/acme-indexnow-key-2026.txt" }
          },
          guardrails: { protectedRoutes: ["/admin/*"], maxPostsPerDay: 2, requireHumanApproval: true, maxKeywordDensityPct: 2.5, blockerKeywordDensityPct: 4.5, similarityBlockerThreshold: 0.7, approvalWindowHours: 72 }
        })
      },
      {
        networkFetch: async (req) => {
          indexNowCalls.push(req);
          return { url: "https://api.indexnow.org/indexnow", status: 202, headers: {}, bodyEncoding: "utf8", body: "", bytes: 0 };
        }
      }
    );

    // 1. Create + submit_review
    await plugin.tools!.article_manage!(
      {
        action: "create",
        articleId: "release-post-01",
        slug: "nextjs-seo-playbook",
        title: "Next.js App Router Technical SEO Playbook",
        description: "Practical guide to Next.js App Router SEO metadata, canonical URLs, sitemaps, and verification.",
        targetKeyword: "Next.js App Router SEO",
        sources: ["https://nextjs.org/docs"],
        markdown: validArticleBody
      },
      mem.context
    );
    const submitted = await plugin.tools!.article_manage!({ action: "submit_review", articleId: "release-post-01" }, mem.context);
    expect(submitted.ok).toBe(true);
    const hash1 = (submitted.output as JsonObject).contentHash as string;

    // 2. Approve locally
    const approved = await plugin.tools!.approve_article!(
      { articleId: "release-post-01", expectedContentHash: hash1, reviewerNote: "Verified facts" },
      mem.context
    );
    expect(approved.ok).toBe(true);

    // 3. Reverse case: edit draft.md directly on disk after approval -> publish MUST refuse with SEO_CONTENT_HASH_DRIFT!
    const draftPath = ".seo/articles/release-post-01/draft.md";
    mem.files.set(draftPath, `${mem.files.get(draftPath)!}\nSneaky unapproved edit.\n`);
    const driftedPublish = await plugin.tools!.publish_execute!(
      { action: "execute", articleId: "release-post-01", expectedContentHash: hash1 },
      mem.context
    );
    expect(driftedPublish.ok).toBe(false);
    expect(driftedPublish.error?.code).toBe("SEO_CONTENT_HASH_DRIFT");

    // 4. Re-submit and re-approve updated draft
    const resubmitted = await plugin.tools!.article_manage!({ action: "submit_review", articleId: "release-post-01" }, mem.context);
    expect(resubmitted.ok).toBe(true);
    const hash2 = (resubmitted.output as JsonObject).contentHash as string;
    const reapproved = await plugin.tools!.approve_article!(
      { articleId: "release-post-01", expectedContentHash: hash2 },
      mem.context
    );
    expect(reapproved.ok).toBe(true);

    // 5. Schedule 10 minutes in the future (uses verified schedule kind "once" + target "task_session")
    const futureAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const scheduled = await plugin.tools!.schedule_publish!(
      { action: "schedule_article", articleId: "release-post-01", publishAt: futureAt, timezone: "Asia/Shanghai" },
      mem.context
    );
    expect(scheduled.ok, JSON.stringify(scheduled)).toBe(true);
    expect((scheduled.output as JsonObject).targetSessionKind).toBe("task_session");
    expect(((scheduled.output as JsonObject).schedule as JsonObject).kind).toBe("once");

    // Reverse case: rescheduling beyond 72h approval window is rejected!
    const tooLate = new Date(Date.now() + 96 * 3600_000).toISOString();
    const lateResched = await plugin.tools!.schedule_publish!(
      { action: "reschedule_article", articleId: "release-post-01", publishAt: tooLate, expectedRevision: 1 },
      mem.context
    );
    expect(lateResched.ok).toBe(false);
    expect(lateResched.error?.code).toBe("SEO_APPROVAL_WINDOW_EXCEEDED");

    // Re-approve & execute Plane C handoff
    await plugin.tools!.approve_article!({ articleId: "release-post-01", expectedContentHash: hash2 }, mem.context);
    const staged = await plugin.tools!.publish_execute!(
      { action: "execute", articleId: "release-post-01", expectedContentHash: hash2 },
      mem.context
    );
    expect(staged.ok).toBe(true);
    expect((staged.output as JsonObject).status).toBe("handoff_ready");
    const releaseId = (staged.output as JsonObject).releaseId as string;

    // Record handoff receipt -> lands in published_pending_verify (NOT published yet!)
    const recorded = await plugin.tools!.publish_execute!(
      {
        action: "record_handoff_receipt",
        articleId: "release-post-01",
        handoffOutcome: {
          status: "published_pending_verify",
          commitSha: "abc1234deadbeef",
          publishedUrl: "https://docs.acme.example/blog/nextjs-seo-playbook"
        }
      },
      mem.context
    );
    expect(recorded.ok).toBe(true);
    expect((recorded.output as JsonObject).status).toBe("published_pending_verify");

    // Reverse case: duplicate publish trigger returns idempotentReplay=true without re-staging!
    const dupTrigger = await plugin.tools!.publish_execute!(
      { action: "execute", articleId: "release-post-01", expectedContentHash: hash2 },
      mem.context
    );
    expect(dupTrigger.ok).toBe(true);
    expect((dupTrigger.output as JsonObject).idempotentReplay).toBe(true);

    // 6. Verify release with stale CDN HTML -> stays published_pending_verify!
    const staleVerify = await plugin.tools!.verify_release!(
      {
        releaseId,
        observedHttpStatus: 200,
        observedHtml: "<html><head><title>Old Cached Page</title></head><body><h1>Old</h1></body></html>",
        observedSitemapXml: "<urlset><url><loc>https://docs.acme.example/</loc></url></urlset>",
        useWebFetch: false
      },
      mem.context
    );
    expect(staleVerify.ok).toBe(true);
    expect((staleVerify.output as JsonObject).verified).toBe(false);
    expect((staleVerify.output as JsonObject).status).toBe("published_pending_verify");

    // 7. Verify release with live HTML + canonical + sitemap (resumed by releaseId alone!)
    const liveHtml = `<!doctype html><html lang="en"><head>
      <title>Next.js App Router Technical SEO Playbook</title>
      <link rel="canonical" href="https://docs.acme.example/blog/nextjs-seo-playbook">
    </head><body><h1>Next.js App Router Technical SEO Playbook</h1><p>Verified live body.</p></body></html>`;
    const liveSitemap = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://docs.acme.example/</loc></url>
      <url><loc>https://docs.acme.example/blog/nextjs-seo-playbook</loc></url>
    </urlset>`;
    const liveVerify = await plugin.tools!.verify_release!(
      {
        releaseId,
        observedHttpStatus: 200,
        observedHtml: liveHtml,
        observedSitemapXml: liveSitemap,
        useWebFetch: false
      },
      mem.context
    );
    expect(liveVerify.ok).toBe(true);
    expect((liveVerify.output as JsonObject).verified).toBe(true);
    expect((liveVerify.output as JsonObject).status).toBe("published");

    // 8. Submit indexing to IndexNow -> 202 accepted_pending_verification + ledger updated
    const indexed = await plugin.tools!.submit_indexing!(
      { channel: "indexnow", articleId: "release-post-01" },
      mem.context
    );
    expect(indexed.ok, JSON.stringify(indexed)).toBe(true);
    expect((indexed.output as JsonObject).status).toBe("accepted_pending_verification");
    expect(indexNowCalls).toHaveLength(1);
    expect(mem.files.get(".seo/logs/indexing-receipts.jsonl")).toContain("accepted_pending_verification");

    // 9. Baidu Plane C handoff writes URLs without leaking token
    const baidu = await plugin.tools!.submit_indexing!(
      { channel: "baidu_handoff", articleId: "release-post-01" },
      mem.context
    );
    expect(baidu.ok).toBe(true);
    expect((baidu.output as JsonObject).status).toBe("handoff_ready");
    expect(JSON.stringify(baidu.output)).toContain("SEO_BAIDU_TOKEN");
  });

  it("handles github_pr approval, post-dispatch timeout -> publish_unconfirmed, blocks blind retry, and reconciles via live read-only probe", async () => {
    let simulateTimeout = true;
    const mem = createMemoryContext(
      {
        ".seo/site.json": JSON.stringify({
          schemaVersion: 1,
          siteId: "acme-docs",
          primaryDomain: "https://docs.acme.example",
          defaultLocale: "en-US",
          timezone: "UTC",
          stack: { framework: "nextjs-app-router", routerKind: "app-router", backend: "node-nextjs", ssrCapability: "hybrid", cmsHints: [], ciHints: ["github-actions"], isMonorepo: false, detectedAt: "2026-12-05T00:00:00Z", confidence: 0.96, evidenceFiles: [], existingSeoFiles: [], verifiedByUser: true },
          publishAdapters: [
            { id: "github-pr-release", kind: "github_pr", repo: "acme/docs", baseBranch: "main", mergeMethod: "squash", minApprovals: 1, allowedPathPrefixes: ["content/blog/"] }
          ],
          indexing: { sitemapUrl: "https://docs.acme.example/sitemap.xml" },
          guardrails: { protectedRoutes: ["/admin/*"], maxPostsPerDay: 2, requireHumanApproval: true, maxKeywordDensityPct: 2.5, blockerKeywordDensityPct: 4.5, similarityBlockerThreshold: 0.7, approvalWindowHours: 72 }
        })
      },
      {
        credentialFetch: async (rawReq) => {
          const req = rawReq as { url: string; method?: string };
          if (req.url.endsWith("/pulls/42") && (req.method ?? "GET") === "GET") {
            return {
              url: req.url,
              status: 200,
              headers: {},
              bodyEncoding: "utf8",
              body: JSON.stringify({
                state: "open",
                draft: false,
                merged: !simulateTimeout,
                merge_commit_sha: !simulateTimeout ? "merged_sha_999" : null,
                head: { sha: "head_sha_123456" },
                base: { ref: "main" },
                user: { login: "author-alice" }
              }),
              bytes: 200
            };
          }
          if (req.url.includes("/pulls/42/files")) {
            return {
              url: req.url,
              status: 200,
              headers: {},
              bodyEncoding: "utf8",
              body: JSON.stringify([{ filename: "content/blog/gh-pr-post.mdx", status: "added" }]),
              bytes: 100
            };
          }
          if (req.url.includes("/pulls/42/reviews")) {
            return {
              url: req.url,
              status: 200,
              headers: {},
              bodyEncoding: "utf8",
              body: JSON.stringify([
                { id: 7001, state: "APPROVED", commit_id: "head_sha_123456", user: { login: "editor-bob", type: "User" } }
              ]),
              bytes: 120
            };
          }
          if (req.url.endsWith("/pulls/42/merge") && req.method === "PUT") {
            const timeoutErr = new Error("Upstream GitHub merge request timed out") as Error & { code: string };
            timeoutErr.code = "PLUGIN_NETWORK_TIMEOUT";
            throw timeoutErr;
          }
          return { url: req.url, status: 404, headers: {}, bodyEncoding: "utf8", body: "{}", bytes: 2 };
        }
      }
    );

    await plugin.tools!.article_manage!(
      {
        action: "create",
        articleId: "gh-pr-post",
        slug: "gh-pr-post",
        title: "GitHub PR Conditional Merge SEO Article",
        description: "End-to-end GitOps PR review and conditional expected-SHA merge verification.",
        targetKeyword: "GitOps SEO publishing",
        sources: ["https://docs.github.com/en/rest/pulls/pulls"],
        markdown: validArticleBody.replace("Next.js App Router Technical SEO Playbook", "GitHub PR Conditional Merge SEO Article")
      },
      mem.context
    );
    const sub = await plugin.tools!.article_manage!({ action: "submit_review", articleId: "gh-pr-post" }, mem.context);
    const hash = (sub.output as JsonObject).contentHash as string;

    const prApproved = await plugin.tools!.approve_article!(
      { articleId: "gh-pr-post", expectedContentHash: hash, mode: "github_pr", repo: "acme/docs", prNumber: 42 },
      mem.context
    );
    expect(prApproved.ok, JSON.stringify(prApproved)).toBe(true);
    expect((prApproved.output as JsonObject).headSha).toBe("head_sha_123456");

    // Simulate timeout during PUT /pulls/42/merge -> publish_unconfirmed with structured ExecutionUncertainty!
    const timedOut = await plugin.tools!.publish_execute!(
      { action: "execute", articleId: "gh-pr-post", expectedContentHash: hash, adapterId: "github-pr-release" },
      mem.context
    );
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error?.code).toBe("SEO_PUBLISH_UNCONFIRMED");
    expect(timedOut.uncertainty?.reason).toBe("timeout");

    // Reverse case: blind retry MUST be refused!
    const blindRetry = await plugin.tools!.publish_execute!(
      { action: "execute", articleId: "gh-pr-post", expectedContentHash: hash, adapterId: "github-pr-release" },
      mem.context
    );
    expect(blindRetry.ok).toBe(false);
    expect(blindRetry.error?.code).toBe("SEO_PUBLISH_RECONCILE_REQUIRED");

    // Reconcile via live read-only GitHub probe confirming PR actually merged!
    simulateTimeout = false;
    const reconciled = await plugin.tools!.publish_execute!(
      { action: "reconcile_unconfirmed", articleId: "gh-pr-post", liveGithubProbe: true },
      mem.context
    );
    expect(reconciled.ok, JSON.stringify(reconciled)).toBe(true);
    expect((reconciled.output as JsonObject).status).toBe("published_pending_verify");
    assertValidUiBlockPresentation(reconciled, "publish_execute reconcile");
  });
});

function assertValidUiBlockPresentation(result: PluginToolResult | ToolResult, label: string): void {
  expect(result.presentation, `${label} missing presentation`).toBeDefined();
  const parsed = parseToolResultPresentation(result.presentation);
  expect(parsed, `${label} presentation rejected by parseToolResultPresentation`).toBeDefined();
  expect(parsed?.kind, `${label} presentation must be ui_block`).toBe("ui_block");
  if (parsed?.kind === "ui_block") {
    const validated = validateUiBlockDocument(parsed.block);
    expect(validated.ok, `${label} invalid UiBlockDocument: ${validated.ok ? "" : validated.error}`).toBe(true);
  }
}

function assertHostCapturedUiBlockArtifact(result: ToolResult, workspace: string, label: string): void {
  const uiArtifact = (result.artifacts ?? []).find((a) => a.presentation?.kind === "ui_block");
  expect(uiArtifact, `${label} missing host-captured ui_block presentation artifact`).toBeDefined();
  expect(uiArtifact?.presentation?.mode).toBe("declarative");
  expect(uiArtifact?.presentation?.origin).toMatchObject({ kind: "plugin", sourceId: "cotree.seo" });
  if (uiArtifact?.path) {
    const absPath = path.isAbsolute(uiArtifact.path) ? uiArtifact.path : path.join(workspace, uiArtifact.path);
    const persisted = JSON.parse(readFileSync(absPath, "utf8")) as unknown;
    const validated = validateUiBlockDocument(persisted);
    expect(validated.ok, `${label} persisted ui_block invalid: ${validated.ok ? "" : validated.error}`).toBe(true);
  }
}

describe("cotree.seo P0: Native Inline Rich Cards & Monorepo siteRoot", () => {
  it("auto-detects single web sub-app in Monorepo, requires confirmation for multi-web monorepo, and scopes audit_static to siteRoot", async () => {
    // 1. Single web app under apps/web + shared lib under packages/utils
    const singleWebMem = createMemoryContext({
      "package.json": JSON.stringify({ name: "acme-monorepo", private: true, workspaces: ["apps/*", "packages/*"] }),
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
      "packages/utils/package.json": JSON.stringify({ name: "@acme/utils", version: "1.0.0" }),
      "apps/web/package.json": JSON.stringify({ name: "@acme/web", dependencies: { next: "15.2.0", react: "19.0.0" } }),
      "apps/web/next.config.mjs": "export default {};\n",
      "apps/web/app/layout.tsx": "export default function Root({children}:any){return <html><body>{children}</body></html>;}\n",
      "apps/web/app/page.tsx": "export default function Home(){return <main><h1>Web App</h1><img src='/a.png'/></main>;}\n",
      "apps/web/public/robots.txt": "User-agent: *\nDisallow: /\n"
    });

    const detected = await plugin.tools!.detect_site!(
      { primaryDomain: "https://web.acme.example", writeProfile: true },
      singleWebMem.context
    );
    expect(detected.ok, JSON.stringify(detected)).toBe(true);
    expect((detected.output as JsonObject).status).toBe("detected");
    expect(((detected.output as JsonObject).stack as JsonObject).framework).toBe("nextjs-app-router");
    expect(((detected.output as JsonObject).stack as JsonObject).siteRoot).toBe("apps/web");
    assertValidUiBlockPresentation(detected, "detect_site monorepo");

    // audit_static inherits siteRoot from .seo/site.json and detects apps/web/public/robots.txt P0!
    const staticAudit = await plugin.tools!.audit_static!({ saveReport: true }, singleWebMem.context);
    expect(staticAudit.ok, JSON.stringify(staticAudit)).toBe(true);
    const rules = ((staticAudit.output as JsonObject).issues as Array<Record<string, unknown>>).map((i) => i.rule);
    expect(rules).toContain("SEO_ROBOTS_DISALLOW_ALL");
    assertValidUiBlockPresentation(staticAudit, "audit_static monorepo");

    // 2. Multi web apps -> needs_confirmation until explicit siteRoot is passed
    const multiWebMem = createMemoryContext({
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
      "apps/web/package.json": JSON.stringify({ name: "@acme/web", dependencies: { next: "15.2.0", react: "19.0.0" } }),
      "apps/web/next.config.mjs": "export default {};\n",
      "apps/docs/package.json": JSON.stringify({ name: "@acme/docs", dependencies: { astro: "5.0.0" } }),
      "apps/docs/astro.config.mjs": "export default {};\n"
    });
    const ambiguous = await plugin.tools!.detect_site!({ writeProfile: true }, multiWebMem.context);
    expect(ambiguous.ok).toBe(true);
    expect((ambiguous.output as JsonObject).status).toBe("needs_confirmation");
    assertValidUiBlockPresentation(ambiguous, "detect_site ambiguous monorepo");

    const explicitDocs = await plugin.tools!.detect_site!(
      { siteRoot: "apps/docs", primaryDomain: "https://docs.acme.example", writeProfile: true },
      multiWebMem.context
    );
    expect(explicitDocs.ok).toBe(true);
    expect(((explicitDocs.output as JsonObject).stack as JsonObject).framework).toBe("astro");
    expect(((explicitDocs.output as JsonObject).stack as JsonObject).siteRoot).toBe("apps/docs");

    // 3. Reject path traversal siteRoot
    const traversal = await plugin.tools!.detect_site!({ siteRoot: "../outside" }, multiWebMem.context);
    expect(traversal.ok).toBe(false);
    expect(traversal.error?.code).toBe("SEO_INVALID_PATH");
  });

  it("attaches host-validated UiBlockDocument presentations on real host-brokered Monorepo detect_site and audit_static", async () => {
    const host = createHostFixture();
    writeWorkspaceFile(host.workspace, "pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n");
    writeWorkspaceFile(
      host.workspace,
      "apps/web/package.json",
      JSON.stringify({ name: "@acme/web", dependencies: { next: "15.1.0", react: "19.0.0" } })
    );
    writeWorkspaceFile(host.workspace, "apps/web/next.config.mjs", "export default {};\n");
    writeWorkspaceFile(host.workspace, "apps/web/app/layout.tsx", "export default function L({children}:any){return <html><body>{children}</body></html>;}\n");
    writeWorkspaceFile(host.workspace, "apps/web/public/robots.txt", "User-agent: *\nDisallow: /\n");

    const detectRes = await host.invoke("DetectSite", { primaryDomain: "https://mono.acme.example", writeProfile: true });
    expect(detectRes.ok, JSON.stringify(detectRes)).toBe(true);
    expect(((detectRes.output as JsonObject).stack as JsonObject).siteRoot).toBe("apps/web");
    assertHostCapturedUiBlockArtifact(detectRes, host.workspace, "host DetectSite");

    const auditRes = await host.invoke("AuditStatic", { saveReport: true });
    expect(auditRes.ok, JSON.stringify(auditRes)).toBe(true);
    expect(((auditRes.output as JsonObject).counts as JsonObject).P0).toBeGreaterThanOrEqual(1);
    assertHostCapturedUiBlockArtifact(auditRes, host.workspace, "host AuditStatic");
  });
});

describe("cotree.seo P2: Ongoing SEO Operations Tools", () => {
  it("plan_keywords enforces 1:1 keyword-to-URL mapping, detects CJK/EN cannibalization, and suggests internal links", async () => {
    const mem = createMemoryContext({});

    const c1 = await plugin.tools!.plan_keywords!(
      {
        action: "upsert",
        clusterId: "kw-nextjs-seo",
        primaryKeyword: "Next.js App Router SEO 指南",
        secondaryKeywords: ["generateMetadata", "sitemap.ts 配置"],
        intent: "informational",
        priority: "P0",
        targetUrl: "https://docs.acme.example/blog/nextjs-seo",
        status: "published"
      },
      mem.context
    );
    expect(c1.ok, JSON.stringify(c1)).toBe(true);
    assertValidUiBlockPresentation(c1, "plan_keywords upsert");

    // Duplicate primary keyword on a different URL must be blocked without allowOverride
    const dup = await plugin.tools!.plan_keywords!(
      {
        action: "upsert",
        primaryKeyword: "Next.js App Router SEO 指南",
        targetUrl: "https://docs.acme.example/blog/other-post"
      },
      mem.context
    );
    expect(dup.ok).toBe(false);
    expect(dup.error?.code).toBe("SEO_KEYWORD_CONFLICT");

    // Near-duplicate keyword cluster & cannibalization check
    const c2 = await plugin.tools!.plan_keywords!(
      {
        action: "upsert",
        clusterId: "kw-nextjs-seo-checklist",
        primaryKeyword: "Next.js App Router SEO 核对清单",
        intent: "commercial",
        priority: "P1",
        targetUrl: "/blog/nextjs-checklist"
      },
      mem.context
    );
    expect(c2.ok, JSON.stringify(c2)).toBe(true);

    const cannib = await plugin.tools!.plan_keywords!(
      {
        action: "check_cannibalization",
        candidateKeyword: "Next.js App Router SEO 指南",
        candidateUrl: "https://docs.acme.example/blog/duplicate-url"
      },
      mem.context
    );
    expect(cannib.ok, JSON.stringify(cannib)).toBe(true);
    expect((cannib.output as JsonObject).highCount).toBeGreaterThanOrEqual(1);
    assertValidUiBlockPresentation(cannib, "plan_keywords check_cannibalization");

    const suggest = await plugin.tools!.plan_keywords!(
      {
        action: "suggest_internal_links",
        sourceUrl: "https://docs.acme.example/blog/new-article",
        sourceText: "本文介绍如何通过 generateMetadata 与 sitemap.ts 配置优化 Next.js App Router SEO 指南 实践。"
      },
      mem.context
    );
    expect(suggest.ok, JSON.stringify(suggest)).toBe(true);
    expect(((suggest.output as JsonObject).suggestions as unknown[]).length).toBeGreaterThanOrEqual(1);
    assertValidUiBlockPresentation(suggest, "plan_keywords suggest_internal_links");

    const listed = await plugin.tools!.plan_keywords!({ action: "list" }, mem.context);
    expect(listed.ok).toBe(true);
    expect((listed.output as JsonObject).totalClusters).toBe(2);
    assertValidUiBlockPresentation(listed, "plan_keywords list");

    const deleted = await plugin.tools!.plan_keywords!({ action: "delete", clusterId: "kw-nextjs-seo-checklist" }, mem.context);
    expect(deleted.ok).toBe(true);
    assertValidUiBlockPresentation(deleted, "plan_keywords delete");
  });

  it("redirect_manage blocks self-loops, detects loops/chains/missing archive redirects, and exports read-only framework configs", async () => {
    const mem = createMemoryContext({
      ".seo/articles/archived-post/meta.json": JSON.stringify({
        schemaVersion: 1,
        articleId: "archived-post",
        siteId: "acme",
        slug: "legacy-guide",
        title: "Legacy Guide",
        description: "Archived article",
        canonicalUrl: "https://docs.acme.example/blog/legacy-guide",
        locale: "en-US",
        targetKeyword: "legacy guide",
        secondaryKeywords: [],
        sources: [],
        status: "archived",
        contentHash: "sha256:" + "a".repeat(64),
        createdAt: "2026-11-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        archiveRedirectTo: "https://docs.acme.example/blog/modern-guide",
        publish: { publishEpoch: 1 }
      })
    });

    // Self-loop rejected immediately
    const selfLoop = await plugin.tools!.redirect_manage!(
      { action: "upsert", from: "/same", to: "/same", statusCode: 301, reason: "bad self loop" },
      mem.context
    );
    expect(selfLoop.ok).toBe(false);
    expect(selfLoop.error?.code).toBe("SEO_REDIRECT_SELF_LOOP");

    // Chain: /a -> /b -> /c, and Loop: /x -> /y -> /x
    await plugin.tools!.redirect_manage!({ action: "upsert", id: "r1", from: "/a", to: "/b", statusCode: 301, reason: "step 1" }, mem.context);
    await plugin.tools!.redirect_manage!({ action: "upsert", id: "r2", from: "/b", to: "/c", statusCode: 301, reason: "step 2" }, mem.context);
    await plugin.tools!.redirect_manage!({ action: "upsert", id: "r3", from: "/x", to: "/y", statusCode: 301, reason: "loop 1" }, mem.context);
    await plugin.tools!.redirect_manage!({ action: "upsert", id: "r4", from: "/y", to: "/x", statusCode: 301, reason: "loop 2" }, mem.context);
    await plugin.tools!.redirect_manage!({ action: "upsert", id: "r5", from: "/removed", statusCode: 410, reason: "permanently gone" }, mem.context);

    const validated = await plugin.tools!.redirect_manage!({ action: "validate" }, mem.context);
    expect(validated.ok, JSON.stringify(validated)).toBe(true);
    const report = validated.output as JsonObject;
    expect(report.valid).toBe(false);
    expect((report.loops as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect((report.chains as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect((report.missingArchiveRedirects as unknown[]).length).toBe(1);
    assertValidUiBlockPresentation(validated, "redirect_manage validate");

    const fileCountBeforeExport = mem.files.size;
    const exported = await plugin.tools!.redirect_manage!({ action: "export", format: "all" }, mem.context);
    expect(exported.ok, JSON.stringify(exported)).toBe(true);
    const snippets = (exported.output as JsonObject).snippets as Record<string, string>;
    expect(snippets.nextjs).toContain("source:");
    expect(snippets.nuxt).toContain("routeRules");
    expect(snippets.nginx).toContain("return 301");
    expect(snippets.netlify).toContain("/a /b 301");
    expect(snippets.vercel).toContain("\"redirects\"");
    expect(mem.files.size).toBe(fileCountBeforeExport); // Strictly read-only export!
    assertValidUiBlockPresentation(exported, "redirect_manage export");
  });

  it("links_check detects orphan pages, broken links, 410 redirected targets, non-crawlable links, deep pages (>3 hops), and generic anchors", async () => {
    const mem = createMemoryContext({
      ".seo/redirects.json": JSON.stringify({
        schemaVersion: 1,
        siteId: "acme",
        updatedAt: "2026-12-01T00:00:00Z",
        rules: [
          { id: "r301", from: "/old-docs", to: "/docs", statusCode: 301, reason: "moved", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
          { id: "r410", from: "/deleted-page", statusCode: 410, reason: "gone", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }
        ]
      })
    });

    const result = await plugin.tools!.links_check!(
      {
        homePath: "/",
        maxDepth: 3,
        includeArticles: false,
        saveSnapshot: true,
        pages: [
          { path: "/", title: "Home", html: "<a href='/level-1'>Level 1</a><a href='/old-docs'>click here</a><a href='javascript:void(0)'>Bad JS</a>" },
          { path: "/level-1", title: "L1", html: "<a href='/level-2'>Level 2</a><a href='/missing-404'>Broken</a><a href='/deleted-page'>Gone</a>" },
          { path: "/level-2", title: "L2", html: "<a href='/level-3'>Level 3</a>" },
          { path: "/level-3", title: "L3", html: "<a href='/level-4'>Level 4 Deep</a>" },
          { path: "/level-4", title: "L4 Deep", html: "<a href='/'>Back Home</a>" },
          { path: "/docs", title: "Docs", html: "<a href='/'>Home</a>" },
          { path: "/orphan-guide", title: "Orphan Guide", html: "<a href='/'>Home</a>" }
        ]
      },
      mem.context
    );

    expect(result.ok, JSON.stringify(result)).toBe(true);
    const out = result.output as JsonObject;
    expect(out.orphanPages).toContain("/orphan-guide");
    expect((out.brokenLinks as Array<Record<string, unknown>>).map((b) => b.to)).toEqual(
      expect.arrayContaining(["/missing-404", "/deleted-page"])
    );
    expect((out.nonCrawlableLinks as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect((out.deepPages as Array<Record<string, unknown>>).map((d) => d.path)).toContain("/level-4");
    expect((out.redirectedInternalLinks as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect(mem.files.has(".seo/snapshots/crawl-graph.json")).toBe(true);
    assertValidUiBlockPresentation(result, "links_check");
  });

  it("track_metrics handles CSV/JSON import, refuses malformed rows without fabricating zeros, detects 28d decay + striking-distance queries, marks needs_refresh, and handles GSC auth/429/503", async () => {
    let gscStatus = 200;
    const mem = createMemoryContext(
      {
        ".seo/site.json": JSON.stringify({
          schemaVersion: 1,
          siteId: "acme",
          primaryDomain: "https://docs.acme.example",
          defaultLocale: "en-US",
          timezone: "UTC",
          stack: { framework: "nextjs-app-router", routerKind: "app-router", backend: "node-nextjs", ssrCapability: "hybrid", cmsHints: [], ciHints: [], isMonorepo: false, detectedAt: "2026-12-01T00:00:00Z", confidence: 0.95, evidenceFiles: [], existingSeoFiles: [], verifiedByUser: true },
          publishAdapters: [],
          indexing: { googleSearchConsole: { enabled: true, property: "sc-domain:docs.acme.example" } },
          guardrails: { protectedRoutes: [], maxPostsPerDay: 2, requireHumanApproval: true, maxKeywordDensityPct: 2.5, blockerKeywordDensityPct: 4.5, similarityBlockerThreshold: 0.7, approvalWindowHours: 72 }
        }),
        ".seo/articles/decay-post/meta.json": JSON.stringify({
          schemaVersion: 1,
          articleId: "decay-post",
          siteId: "acme",
          slug: "seo-guide",
          title: "SEO Guide",
          description: "Published article experiencing decay",
          canonicalUrl: "https://docs.acme.example/blog/seo-guide",
          locale: "en-US",
          targetKeyword: "seo guide",
          secondaryKeywords: [],
          sources: [],
          status: "published",
          contentHash: "sha256:" + "b".repeat(64),
          createdAt: "2026-09-01T00:00:00Z",
          updatedAt: "2026-10-01T00:00:00Z",
          publish: { publishEpoch: 1, publishedUrl: "https://docs.acme.example/blog/seo-guide" }
        })
      },
      {
        credentialFetch: async (rawReq): Promise<PluginNetworkResponse> => {
          const req = rawReq as { url: string };
          if (gscStatus === 401) {
            return { url: req.url, status: 401, headers: {} as Record<string, string>, bodyEncoding: "utf8", body: "{\"error\":\"invalid_token\"}", bytes: 25 };
          }
          if (gscStatus === 429) {
            return { url: req.url, status: 429, headers: { "retry-after": "60" }, bodyEncoding: "utf8", body: "rate limited", bytes: 12 };
          }
          if (gscStatus === 503) {
            return { url: req.url, status: 503, headers: {} as Record<string, string>, bodyEncoding: "utf8", body: "unavailable", bytes: 11 };
          }
          return {
            url: req.url,
            status: 200,
            headers: {} as Record<string, string>,
            bodyEncoding: "utf8",
            body: JSON.stringify({
              rows: [
                { keys: ["https://docs.acme.example/blog/gsc-live", "gsc live query"], clicks: 35, impressions: 500, ctr: 0.07, position: 6.2 }
              ]
            }),
            bytes: 160
          };
        }
      }
    );

    // Empty summary must truthfully report dataAvailable: false
    const emptySummary = await plugin.tools!.track_metrics!({ action: "summary" }, mem.context);
    expect(emptySummary.ok).toBe(true);
    expect((emptySummary.output as JsonObject).dataAvailable).toBe(false);
    assertValidUiBlockPresentation(emptySummary, "track_metrics empty summary");

    // Malformed CSV row must fail rather than fabricating 0
    const badCsv = await plugin.tools!.track_metrics!(
      {
        action: "import_snapshot",
        periodStart: "2026-10-01",
        periodEnd: "2026-10-28",
        csvText: "page,query,clicks,impressions,ctr,position\nhttps://docs.acme.example/blog/seo-guide,seo guide,not-a-number,1000,5%,4.2\n"
      },
      mem.context
    );
    expect(badCsv.ok).toBe(false);
    expect(badCsv.error?.code).toBe("SEO_METRICS_INVALID_INPUT");

    // Period 1 (baseline)
    const p1 = await plugin.tools!.track_metrics!(
      {
        action: "import_snapshot",
        periodStart: "2026-10-01",
        periodEnd: "2026-10-28",
        csvText:
          "page,query,clicks,impressions,ctr,position\n" +
          "https://docs.acme.example/blog/seo-guide,seo guide,100,1500,6.67%,4.1\n" +
          "https://docs.acme.example/blog/cwv-tips,cwv tips,12,600,2.0%,11.2\n"
      },
      mem.context
    );
    expect(p1.ok, JSON.stringify(p1)).toBe(true);
    assertValidUiBlockPresentation(p1, "track_metrics import p1");

    // Only 1 period -> detect_decay truthfully reports dataSufficient: false
    const onePeriodDecay = await plugin.tools!.track_metrics!({ action: "detect_decay" }, mem.context);
    expect(onePeriodDecay.ok).toBe(true);
    expect((onePeriodDecay.output as JsonObject).dataSufficient).toBe(false);

    // Period 2 (decay on /blog/seo-guide + striking distance opportunity on /blog/cwv-tips)
    const p2 = await plugin.tools!.track_metrics!(
      {
        action: "import_snapshot",
        periodStart: "2026-11-01",
        periodEnd: "2026-11-28",
        rows: [
          { page: "https://docs.acme.example/blog/seo-guide", query: "seo guide", clicks: 45, impressions: 1400, position: 9.4 },
          { page: "https://docs.acme.example/blog/cwv-tips", query: "cwv tips", clicks: 15, impressions: 920, position: 8.5 }
        ]
      },
      mem.context
    );
    expect(p2.ok, JSON.stringify(p2)).toBe(true);

    const decay = await plugin.tools!.track_metrics!(
      { action: "detect_decay", markArticlesNeedsRefresh: true },
      mem.context
    );
    expect(decay.ok, JSON.stringify(decay)).toBe(true);
    expect((decay.output as JsonObject).dataSufficient).toBe(true);
    expect(((decay.output as JsonObject).decayFindings as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect(((decay.output as JsonObject).strikingDistanceOpportunities as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect((decay.output as JsonObject).markedNeedsRefresh).toContain("decay-post");
    const updatedMeta = JSON.parse(mem.files.get(".seo/articles/decay-post/meta.json")!) as JsonObject;
    expect(updatedMeta.status).toBe("needs_refresh");
    expect(mem.files.has(".seo/calendar.json")).toBe(true);
    assertValidUiBlockPresentation(decay, "track_metrics detect_decay");

    // GSC sync success + 401 expiry + 429 rate-limit + 503 uncertainty
    const gscOk = await plugin.tools!.track_metrics!(
      { action: "sync_gsc", startDate: "2026-11-01", endDate: "2026-11-28" },
      mem.context
    );
    expect(gscOk.ok, JSON.stringify(gscOk)).toBe(true);
    expect((gscOk.output as JsonObject).syncedCount).toBe(1);
    assertValidUiBlockPresentation(gscOk, "track_metrics sync_gsc");

    gscStatus = 401;
    const gsc401 = await plugin.tools!.track_metrics!(
      { action: "sync_gsc", startDate: "2026-11-01", endDate: "2026-11-28" },
      mem.context
    );
    expect(gsc401.ok).toBe(false);
    expect(gsc401.error?.code).toBe("SEO_GSC_AUTH_EXPIRED");

    gscStatus = 429;
    const gsc429 = await plugin.tools!.track_metrics!(
      { action: "sync_gsc", startDate: "2026-11-01", endDate: "2026-11-28" },
      mem.context
    );
    expect(gsc429.ok).toBe(false);
    expect(gsc429.error?.code).toBe("SEO_GSC_RATE_LIMITED");
    expect((gsc429.output as JsonObject).retryAfterSec).toBe(60);

    gscStatus = 503;
    const gsc503 = await plugin.tools!.track_metrics!(
      { action: "sync_gsc", startDate: "2026-11-01", endDate: "2026-11-28" },
      mem.context
    );
    expect(gsc503.ok).toBe(false);
    expect(gsc503.error?.code).toBe("SEO_GSC_UNAVAILABLE");
    expect(gsc503.uncertainty).toBeDefined();
  });

  it("report and workbench_snapshot aggregate all 4 evidence layers and surface unresolved publish_unconfirmed alerts", async () => {
    const mem = createMemoryContext({
      ".seo/site.json": JSON.stringify({
        schemaVersion: 1,
        siteId: "acme-main",
        primaryDomain: "https://docs.acme.example",
        defaultLocale: "zh-CN",
        timezone: "Asia/Shanghai",
        stack: { framework: "nextjs-app-router", routerKind: "app-router", backend: "node-nextjs", ssrCapability: "hybrid", siteRoot: "apps/web", cmsHints: [], ciHints: [], isMonorepo: true, detectedAt: "2026-12-01T00:00:00Z", confidence: 0.96, evidenceFiles: [], existingSeoFiles: [], verifiedByUser: true },
        publishAdapters: [],
        indexing: {},
        guardrails: { protectedRoutes: [], maxPostsPerDay: 2, requireHumanApproval: true, maxKeywordDensityPct: 2.5, blockerKeywordDensityPct: 4.5, similarityBlockerThreshold: 0.7, approvalWindowHours: 72 }
      }),
      ".seo/audits/static_20261209_001/summary.json": JSON.stringify({
        schemaVersion: 1,
        auditId: "static_20261209_001",
        kind: "static",
        createdAt: "2026-12-09T10:00:00Z",
        score: 82,
        counts: { P0: 1, P1: 1, P2: 0, P3: 0 },
        scannedFiles: 18,
        issues: [{ id: "STATIC-001", severity: "P0", category: "indexability", rule: "SEO_ROBOTS_DISALLOW_ALL", file: "public/robots.txt", line: 2, evidence: "Disallow: /", proposedChange: "Allow public routes", acceptance: "200 ok", rollback: "git checkout", fixGuidance: "fix" }],
        notes: []
      }),
      ".seo/articles/unconf-1/meta.json": JSON.stringify({
        schemaVersion: 1,
        articleId: "unconf-1",
        siteId: "acme-main",
        slug: "unconfirmed-release",
        title: "Unconfirmed Release Post",
        description: "Timed out during merge",
        canonicalUrl: "https://docs.acme.example/blog/unconfirmed-release",
        locale: "zh-CN",
        targetKeyword: "unconfirmed test",
        secondaryKeywords: [],
        sources: [],
        status: "publish_unconfirmed",
        contentHash: "sha256:" + "c".repeat(64),
        createdAt: "2026-12-08T00:00:00Z",
        updatedAt: "2026-12-09T09:00:00Z",
        publish: {
          adapterId: "github-pr-release",
          publishEpoch: 1,
          releaseId: "rel_unconf_1",
          idempotencyKey: "acme-main:unconf-1:sha256:ccc:1",
          uncertainty: {
            reason: "timeout",
            phase: "execution",
            evidence: "PUT /pulls/42/merge timed out",
            nextAction: "Run read-only probe before retry",
            remoteProbeHint: "GET /repos/acme/docs/pulls/42",
            recordedAt: "2026-12-09T09:00:00Z"
          }
        }
      }),
      ".seo/articles/unconf-1/draft.md": "---\ntitle: Unconfirmed Release Post\n---\n\n# Unconfirmed Release Post\n\nBody excerpt content for workbench preview.\n"
    });

    const rep = await plugin.tools!.report!({ periodLabel: "2026-12 Weekly", saveReport: true }, mem.context);
    expect(rep.ok, JSON.stringify(rep)).toBe(true);
    const repOut = rep.output as JsonObject;
    expect(typeof repOut.markdownReportPath).toBe("string");
    expect(mem.files.has(repOut.markdownReportPath as string)).toBe(true);
    const layers = repOut.layers as JsonObject;
    expect(((layers.publishingAndIndexingLedger as JsonObject).unconfirmedPublishCount as number)).toBe(1);
    assertValidUiBlockPresentation(rep, "report");

    // Verify workbench_snapshot executes strictly sequentially and surfaces unconfirmedPublishes + draftExcerpt
    let inFlight = 0;
    let maxInFlight = 0;
    const origRead = mem.context.files.read;
    const origList = mem.context.files.list;
    mem.context.files.read = vi.fn(async (filePath: string, options?: { encoding?: "utf8" | "base64"; maxBytes?: number }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await origRead(filePath, options);
      } finally {
        inFlight -= 1;
      }
    });
    mem.context.files.list = vi.fn(async (dirPath?: string, options?: { recursive?: boolean; maxEntries?: number }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await origList(dirPath, options);
      } finally {
        inFlight -= 1;
      }
    });

    const snap = await plugin.tools!.workbench_snapshot!({}, mem.context);
    expect(snap.ok, JSON.stringify(snap)).toBe(true);
    expect(maxInFlight).toBeLessThanOrEqual(1);
    const snapOut = snap.output as JsonObject;
    expect((snapOut.unconfirmedPublishes as unknown[]).length).toBe(1);
    expect(((snapOut.articles as Array<JsonObject>)[0]?.draftExcerpt as string)).toContain("Body excerpt content");
    expect(snapOut.latestReportPath).toBe(repOut.markdownReportPath);
  });
});

describe("cotree.seo Real Local HTTP Server E2E Verification", () => {
  it("audits, verifies release, and builds link graph from live HTTP responses served by a real Node HTTP server", async () => {
    const server = createServer((req, res) => {
      const host = req.headers.host ?? "127.0.0.1";
      const base = `http://${host}`;
      const pathname = new URL(req.url ?? "/", base).pathname;
      if (pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html lang="en"><head><title>Live Demo Home</title><meta name="description" content="Live HTTP server home page for CoTree SEO E2E testing."><link rel="canonical" href="${base}/"></head><body><h1>Live Demo Home</h1><a href="/blog/live-seo-guide">Live SEO Guide</a><a href="/missing-route">Broken Link</a></body></html>`
        );
        return;
      }
      if (pathname === "/csr-shell") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html lang="en"><head><title>App</title></head><body><div id="root"></div></body></html>`);
        return;
      }
      if (pathname === "/blog/live-seo-guide") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-robots-tag": "index, follow" });
        res.end(
          `<!doctype html><html lang="en"><head><title>Live HTTP SEO Verification Guide</title><meta name="description" content="Complete live HTTP release verification guide with canonical, JSON-LD, and sitemap coverage."><link rel="canonical" href="${base}/blog/live-seo-guide"><script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"Live HTTP SEO Verification Guide"}</script></head><body><h1>Live HTTP SEO Verification Guide</h1><p>LIVE_MARKER_TOKEN_2026 verifies that real HTTP HTML matches the approved content hash, exposes a self-referencing canonical URL, has valid JSON-LD structured data, and links back to the <a href="/">homepage</a> cleanly without accidental noindex headers.</p></body></html>`
        );
        return;
      }
      if (pathname === "/old-guide") {
        res.writeHead(301, { location: "/blog/live-seo-guide" });
        res.end();
        return;
      }
      if (pathname === "/robots.txt") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(`User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml\n`);
        return;
      }
      if (pathname === "/sitemap.xml") {
        res.writeHead(200, { "content-type": "application/xml; charset=utf-8" });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${base}/</loc></url><url><loc>${base}/blog/live-seo-guide</loc></url></urlset>`
        );
        return;
      }
      res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
      res.end("<h1>404 Not Found</h1>");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;

    try {
      // Fetch real HTTP responses from the live local server
      const homeRes = await fetch(`${origin}/`);
      const homeHtml = await homeRes.text();
      const csrRes = await fetch(`${origin}/csr-shell`);
      const csrRawHtml = await csrRes.text();
      const postRes = await fetch(`${origin}/blog/live-seo-guide`);
      const postHtml = await postRes.text();
      const postHeaders: Record<string, string> = {};
      postRes.headers.forEach((value, key) => {
        postHeaders[key] = value;
      });
      const sitemapRes = await fetch(`${origin}/sitemap.xml`);
      const sitemapXml = await sitemapRes.text();
      const redirectRes = await fetch(`${origin}/old-guide`, { redirect: "manual" });
      expect(redirectRes.status).toBe(301);
      expect(redirectRes.headers.get("location")).toBe("/blog/live-seo-guide");

      const mem = createMemoryContext({
        ".seo/articles/live-http-post/meta.json": JSON.stringify({
          schemaVersion: 1,
          articleId: "live-http-post",
          siteId: "live-local-demo",
          slug: "live-seo-guide",
          title: "Live HTTP SEO Verification Guide",
          description: "Complete live HTTP release verification guide.",
          canonicalUrl: `${origin}/blog/live-seo-guide`,
          locale: "en-US",
          targetKeyword: "live HTTP SEO verification",
          secondaryKeywords: [],
          sources: [],
          status: "published_pending_verify",
          contentHash: "sha256:" + "d".repeat(64),
          createdAt: "2026-12-10T00:00:00Z",
          updatedAt: "2026-12-10T00:00:00Z",
          publish: {
            adapterId: "git-static",
            publishEpoch: 1,
            releaseId: "rel_live_http_1",
            commitSha: "commit_live_123",
            publishedUrl: `${origin}/blog/live-seo-guide`
          }
        })
      });

      // 1. audit_runtime against real CSR raw HTML vs live SSR rendered HTML
      const runtimeAudit = await plugin.tools!.audit_runtime!(
        {
          url: `${origin}/blog/live-seo-guide`,
          rawHtml: csrRawHtml,
          renderedHtml: postHtml,
          observedHttpStatus: postRes.status,
          observedHeaders: postHeaders,
          useBrowser: false,
          saveReport: true
        },
        mem.context
      );
      expect(runtimeAudit.ok, JSON.stringify(runtimeAudit)).toBe(true);
      expect(((runtimeAudit.output as JsonObject).csrHydrationGap as JsonObject).csrOnlyDetected).toBe(true);
      assertValidUiBlockPresentation(runtimeAudit, "live HTTP audit_runtime");

      // 2. verify_release against real fetched HTML + headers + sitemap.xml -> transitions to published!
      const verified = await plugin.tools!.verify_release!(
        {
          articleId: "live-http-post",
          publicUrl: `${origin}/blog/live-seo-guide`,
          expectedMarker: "LIVE_MARKER_TOKEN_2026",
          observedHtml: postHtml,
          observedHttpStatus: postRes.status,
          observedHeaders: postHeaders,
          observedSitemapXml: sitemapXml,
          observedDeploymentId: "deploy_live_http_1",
          useBrowser: false,
          useWebFetch: false
        },
        mem.context
      );
      expect(verified.ok, JSON.stringify(verified)).toBe(true);
      expect((verified.output as JsonObject).status).toBe("published");
      assertValidUiBlockPresentation(verified, "live HTTP verify_release");

      // 3. links_check over real fetched HTML pages detects live broken link /missing-route!
      const linkGraph = await plugin.tools!.links_check!(
        {
          homePath: "/",
          includeArticles: false,
          pages: [
            { path: "/", html: homeHtml },
            { path: "/blog/live-seo-guide", html: postHtml }
          ]
        },
        mem.context
      );
      expect(linkGraph.ok, JSON.stringify(linkGraph)).toBe(true);
      expect(((linkGraph.output as JsonObject).brokenLinks as Array<Record<string, unknown>>).map((b) => b.to)).toContain(
        "/missing-route"
      );
      assertValidUiBlockPresentation(linkGraph, "live HTTP links_check");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
