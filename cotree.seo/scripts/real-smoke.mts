import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureAgentDirs, readEffectiveWorkspaceConfig, writeWorkspaceConfig } from "@cotree/agent-config";
import {
  buildPluginToolName,
  type JsonObject,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolContext
} from "@cotree/agent-core";
import { createKernel, resolveModelProvider, SessionInputHostService } from "@cotree/agent-kernel";
import { modelProviderOverridesFromWorkspaceConfig, type ModelProvider } from "@cotree/agent-models";
import { createExtensionContributionSnapshot, grantPluginExecutionTrust, installPluginPackageSource, setPluginEnabled } from "@cotree/agent-plugins";
import { ArtifactRepository, EventRepository, openAgentDatabase } from "@cotree/agent-state/db";
import { ArtifactStore, EventStore } from "@cotree/agent-state/events";
import { ToolDispatcher, ToolRegistry } from "@cotree/agent-tools";
import { defaultLeadMandate } from "@cotree/agent-agent";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pluginRoot, "../..");
const model = process.env.COTREE_SEO_SMOKE_MODEL ?? "glm-5.3-flash";
const providerName = process.env.COTREE_SEO_SMOKE_PROVIDER ?? "glm";

const buildReport = JSON.parse(readFileSync(path.join(pluginRoot, "artifacts/build-report.json"), "utf8")) as {
  archivePath: string;
  digest: string;
  version: string;
};

const config = readEffectiveWorkspaceConfig(repoRoot, { modelConfigScope: "global", ensureUserConfig: false }).config;
const actual = resolveModelProvider({
  workspace: repoRoot,
  config,
  modelConfigScope: "global",
  allowMockDefault: false,
  overrides: modelProviderOverridesFromWorkspaceConfig(config, {
    allowMockDefault: false,
    provider: providerName,
    model,
    reasoningEffort: "low"
  })
});
assert.equal(actual.profile?.provider, providerName);
assert.equal(actual.profile?.model, model);

const root = mkdtempSync(path.join(tmpdir(), "cotree-seo-real-smoke-"));
const workspace = path.join(root, "demo-site");
mkdirSync(workspace, { recursive: true });

const writeWs = (rel: string, content: string) => {
  const full = path.join(workspace, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
};
writeWs(
  "package.json",
  JSON.stringify(
    { name: "seo-demo-next", private: true, dependencies: { next: "15.1.0", react: "19.0.0", "react-dom": "19.0.0" } },
    null,
    2
  )
);
writeWs("next.config.mjs", "export default { images: { unoptimized: true } };\n");
writeWs("public/robots.txt", "User-agent: *\nDisallow: /\n");
writeWs(
  "app/layout.tsx",
  "export default function RootLayout({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }\n"
);
writeWs("app/page.tsx", "export default function HomePage() { return <main><h1>Acme Demo</h1><img src=\"/hero.png\" /></main>; }\n");

const prevHome = process.env.COTREE_HOME;
const prevControl = process.env.COTREE_CONTROL_STATE_DIR;
const prevStorage = process.env.COTREE_STORAGE_MODE;
process.env.COTREE_HOME = path.join(root, "home");
process.env.COTREE_CONTROL_STATE_DIR = path.join(root, "control");
process.env.COTREE_STORAGE_MODE = "workspace";
delete process.env.COTREE_INPUT_HOST_CONFIG;

const host = new SessionInputHostService({
  schemaVersion: 2,
  catalogPath: path.join(root, "catalog.sqlite"),
  http: { enabled: false }
});
host.provision(host.localPrincipal, { kind: "create", path: workspace }, "fixture");
writeWorkspaceConfig(workspace, {
  security: { approvalMode: "full_auto", trustMode: "trusted" },
  model: { provider: providerName, model, reasoningEffort: "low" }
});

const installed = await installPluginPackageSource(buildReport.archivePath, {
  workspace,
  yes: true,
  state: "disabled",
  reason: "Isolated real-model SEO smoke"
});
grantPluginExecutionTrust(installed.pluginId, {
  workspace,
  version: installed.version,
  yes: true,
  grantedBy: "seo-real-smoke",
  reason: "Isolated real-model SEO smoke"
});
setPluginEnabled(installed.pluginId, "enabled", { workspace, yes: true });

const responses: Array<{ runId: string; provider?: string; model?: string }> = [];
const record = (req: ModelRequest, res: ModelResponse) =>
  responses.push({ runId: req.runId, provider: res.provider, model: res.model });

const provider: ModelProvider = new Proxy(actual, {
  get(target, key) {
    if (key === "complete") {
      return async (request: ModelRequest) => {
        const res = await target.complete({ ...request, model });
        record(request, res);
        return res;
      };
    }
    if (key === "streamComplete" && target.streamComplete) {
      return async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        for await (const event of target.streamComplete!({ ...request, model })) {
          if (event.type === "completed") record(request, event.response);
          yield event;
        }
      };
    }
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  }
});

const kernel = await createKernel({
  workspace,
  provider,
  env: { ...process.env, COTREE_ARM_GATE: "0" },
  sessionInputHost: { ...host.executionHost(workspace)!, pollIntervalMs: 20 }
});

try {
  const session = await kernel.openSession({ title: "SEO Plugin Real Smoke" });
  const run = await session.send({
    text: "请用 ToolSearch 发现 cotree.seo 插件工具，依次调用 PluginCoTreeSeoDetectSite（primaryDomain='https://demo.acme.example', writeProfile=true）、PluginCoTreeSeoAuditStatic 和 PluginCoTreeSeoReport（saveReport=true），然后简明列出检出的 P0/P1/P2 问题与报告路径。不要修改业务代码。",
    mandate: { ...defaultLeadMandate(), model, reasoningEffort: "low" },
    abortSignal: AbortSignal.timeout(120_000)
  });
  const outcome = await run.attemptResult();
  const inspected = kernel.inspectRun(run.runId);
  const toolCalls = inspected.events
    .filter((e) => e.type === "tool_call")
    .map((e) => String((e.payload as JsonObject).toolName));

  // Verify real host captured UiBlockDocument presentation artifacts in SQLite during the model run!
  const db = openAgentDatabase(ensureAgentDirs(workspace).agentDir);
  const artifactRepo = new ArtifactRepository(db);
  const runArtifacts = artifactRepo.listByRun(run.runId);
  const capturedUiBlocks = runArtifacts
    .filter((a) => a.presentation?.kind === "ui_block")
    .map((a) => ({ id: a.id, toolName: a.presentation?.origin?.toolName, title: a.presentation?.title, mode: a.presentation?.mode }));

  // Verify Custom View is active on Desktop contributions snapshot
  const desktopSnapshot = createExtensionContributionSnapshot({
    workspace,
    host: "desktop",
    kernelVersion: "0.1.0",
    hostVersion: "0.1.0"
  });
  const workbenchView = desktopSnapshot.views.find((v) => v.id === "cotree.seo.workbench");
  assert.equal(workbenchView?.status, "active", JSON.stringify(desktopSnapshot.views));

  // Verify real Session Automation scheduling + P2 ongoing ops + P1 workbench_snapshot command!
  const events = new EventStore(workspace, new EventRepository(db));
  const artifactStore = new ArtifactStore(artifactRepo, events);
  const approvalPrompts: string[] = [];
  const ctx: ToolContext = {
    workspace,
    sessionId: session.id,
    runId: run.runId,
    agentId: "seo-real-smoke",
    target: "local",
    abortSignal: AbortSignal.timeout(60_000),
    approvalPolicy: {
      authorize: async (request) => {
        approvalPrompts.push(request.toolName);
        return { status: "approved", reason: "Explicit simulated human approval in isolated smoke" };
      }
    },
    artifactStore,
    eventSink: events,
    runtimeState: { authorityEnvelope: inspected.run.metadata.authorityEnvelope! }
  };
  const dispatcher = new ToolDispatcher(new ToolRegistry(kernel.tools));
  const callTool = async (sourceName: string, input: JsonObject) => {
    const { result } = await dispatcher.dispatchProgrammatic({
      toolName: buildPluginToolName("cotree.seo", sourceName),
      input,
      context: ctx
    });
    return result;
  };

  const created = await callTool("article_manage", {
    action: "create",
    articleId: "smoke-post-1",
    slug: "smoke-post-1",
    title: "Real Session SEO Scheduling Smoke Post",
    description: "End-to-end real Kernel Session automation scheduling verification for cotree.seo plugin.",
    targetKeyword: "CoTree SEO scheduling",
    sources: ["https://docs.acme.example/seo"],
    markdown:
      "# Real Session SEO Scheduling Smoke Post\n\nCoTree SEO scheduling uses host Automation jobs bound to an approved content hash.\n\n## Details\n\nSee our [audit guide](/docs/audit) and [release checklist](/docs/release).\n\n![Workflow diagram](/images/workflow.png)\n"
  });
  assert.equal(created.ok, true, JSON.stringify(created));

  const submitted = await callTool("article_manage", { action: "submit_review", articleId: "smoke-post-1" });
  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  const hash = (submitted.output as JsonObject).contentHash as string;

  const approved = await callTool("approve_article", { articleId: "smoke-post-1", expectedContentHash: hash });
  assert.equal(approved.ok, true, JSON.stringify(approved));

  const publishAt = new Date(Date.now() + 30 * 60_000).toISOString();
  const scheduled = await callTool("schedule_publish", {
    action: "schedule_article",
    articleId: "smoke-post-1",
    publishAt,
    timezone: "Asia/Shanghai"
  });
  assert.equal(scheduled.ok, true, JSON.stringify(scheduled));
  const schedOut = scheduled.output as JsonObject;
  const jobId = schedOut.jobId as string;
  const revision = schedOut.revision as number;

  const rescheduled = await callTool("schedule_publish", {
    action: "reschedule_article",
    articleId: "smoke-post-1",
    publishAt: new Date(Date.now() + 45 * 60_000).toISOString(),
    expectedRevision: revision
  });
  assert.equal(rescheduled.ok, true, JSON.stringify(rescheduled));
  const nextRevision = (rescheduled.output as JsonObject).revision as number;

  const cancelled = await callTool("schedule_publish", {
    action: "cancel_article",
    articleId: "smoke-post-1",
    jobId,
    expectedRevision: nextRevision
  });
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));

  // Verify P2 ongoing operations + P1 workbench_snapshot command
  const kwUpsert = await callTool("plan_keywords", {
    action: "upsert",
    clusterId: "kw-smoke-1",
    primaryKeyword: "CoTree SEO scheduling",
    targetUrl: "https://demo.acme.example/blog/smoke-post-1",
    priority: "P1",
    allowOverride: true
  });
  assert.equal(kwUpsert.ok, true, JSON.stringify(kwUpsert));

  const redirUpsert = await callTool("redirect_manage", {
    action: "upsert",
    id: "redir-smoke-1",
    from: "/old-smoke-post",
    to: "/blog/smoke-post-1",
    statusCode: 301,
    reason: "Smoke redirect verification"
  });
  assert.equal(redirUpsert.ok, true, JSON.stringify(redirUpsert));

  const linksRes = await callTool("links_check", { saveSnapshot: true });
  assert.equal(linksRes.ok, true, JSON.stringify(linksRes));

  const workbenchCmd = await kernel.executeExtensionCommand({
    commandId: "cotree.seo.workbench-snapshot",
    input: {},
    sourceHost: "desktop"
  });
  assert.equal(workbenchCmd.disposition, "tool_result", JSON.stringify(workbenchCmd));
  assert.equal(workbenchCmd.result.ok, true, JSON.stringify(workbenchCmd));
  const wbOut = workbenchCmd.result.output as JsonObject;

  db.close();
  console.log(
    JSON.stringify(
      {
        ok: true,
        packageId: installed.pluginId,
        version: installed.version,
        digest: installed.digest,
        requestedModel: { provider: providerName, model },
        observedResponses: responses,
        runStatus: outcome.status,
        modelToolCalls: toolCalls,
        capturedUiBlockCount: capturedUiBlocks.length,
        capturedUiBlocks,
        customViewStatus: workbenchView?.status,
        workbenchSnapshotSummary: {
          seoDir: wbOut.seoDir,
          articlesCount: Array.isArray(wbOut.articles) ? wbOut.articles.length : 0,
          keywordsSummary: wbOut.keywordsSummary,
          redirectsSummary: wbOut.redirectsSummary
        },
        approvalCardTriggeredFor: approvalPrompts,
        siteProfileWritten: readFileSync(path.join(workspace, ".seo/site.json"), "utf8").includes("nextjs-app-router"),
        realSessionAutomation: {
          createdJobId: jobId,
          initialRevision: revision,
          rescheduledRevision: nextRevision,
          cancelled: (cancelled.output as JsonObject).deleted
        }
      },
      null,
      2
    )
  );
} finally {
  await kernel.close();
  host.close();
  if (prevHome === undefined) delete process.env.COTREE_HOME;
  else process.env.COTREE_HOME = prevHome;
  if (prevControl === undefined) delete process.env.COTREE_CONTROL_STATE_DIR;
  else process.env.COTREE_CONTROL_STATE_DIR = prevControl;
  if (prevStorage === undefined) delete process.env.COTREE_STORAGE_MODE;
  else process.env.COTREE_STORAGE_MODE = prevStorage;
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  } catch {
    // Windows SQLite WAL handle may linger briefly after close.
  }
}
