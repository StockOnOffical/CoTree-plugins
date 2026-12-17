<!-- STOCKON-INTERNAL-ARCHIVE:START -->
# Internal Repository Archive / 对内仓库档案

> Internal bilingual archive for StockOnOffical. Keep below the original README body. Do not delete this block without review.
> 本区块为 StockOnOffical 对内双语档案，置于原有 README 正文之上；非评审勿删。
> Archive verified on / 档案核对日期：`2026-12-16`

## English

### Project Overview
Public dedicated plugin registry for the CoTree agent platform.

### Origin & History
Public dedicated plugin registry for CoTree. Upstream personal repo ly-jq/CoTree-plugins; forked into StockOnOffical during consolidation.
Earliest commit measured in clone: `94c6cab` on 2026-11-07T21:54:23+08:00 — Initial commit

### Previous Names & Renames
Name CoTree-plugins retained. Upstream: ly-jq/CoTree-plugins.

### Fork & Upstream Source
Yes — GitHub fork of `ly-jq/CoTree-plugins`.

### Current Version & Status
Measured version signal: `1.2.0` (file `cotree.voice-tools/package.json`). Default branch `main` @ `e5dfbd5` (2026-12-12T14:04:50Z).
Default branch: `main`. Latest commit: `e5dfbd5` — feat(seo): add cotree.seo plugin with technical audits, content pipeline, and workbench UI (author: Li Jiaquan, date: 2026-12-12T14:04:50Z). Repo created_at=2026-12-14T14:15:39Z, pushed_at=2026-12-12T14:05:00Z. Topics: cofamily.
Measured version details:
- Manifest: `1.2.0` from `cotree.voice-tools/package.json`
- Manifest: `0.1.2` from `cotree.app-studio/package.json`
- Manifest: `0.1.0` from `cotree.app-studio/templates/web-app/package.json`
- Manifest: `0.1.0` from `cotree.seo/package.json`
- Manifest: `0.2.3` from `cotree.feishu-dingtalk/bridge/package.json`
- Manifest: `1.2.0` from `cotree.multimodal-tools/package.json`

## 中文

### 项目定位
智能体插件库：CoTree 智能体平台的公开专属插件库。

### 项目来历
CoTree 公开专属插件库。上游个人仓 ly-jq/CoTree-plugins；组织归并时 fork 进入 StockOnOffical。
克隆中测得最早提交：`94c6cab`（2026-11-07T21:54:23+08:00）— Initial commit

### 曾用名与改名记录
名称保持 CoTree-plugins。上游：ly-jq/CoTree-plugins。

### Fork 来源
是 — GitHub fork，来源 `ly-jq/CoTree-plugins`。

### 当前版本与最新状态
实测版本信号：`1.2.0`（文件 `cotree.voice-tools/package.json`）。默认分支 `main` @ `e5dfbd5`（2026-12-12T14:04:50Z）。
默认分支：`main`。最新提交：`e5dfbd5` — feat(seo): add cotree.seo plugin with technical audits, content pipeline, and workbench UI（作者：Li Jiaquan，日期：2026-12-12T14:04:50Z）。仓库 created_at=2026-12-14T14:15:39Z，pushed_at=2026-12-12T14:05:00Z。Topics：cofamily。
实测版本细节：
- 清单文件：`1.2.0`（来自 `cotree.voice-tools/package.json`）
- 清单文件：`0.1.2`（来自 `cotree.app-studio/package.json`）
- 清单文件：`0.1.0`（来自 `cotree.app-studio/templates/web-app/package.json`）
- 清单文件：`0.1.0`（来自 `cotree.seo/package.json`）
- 清单文件：`0.2.3`（来自 `cotree.feishu-dingtalk/bridge/package.json`）
- 清单文件：`1.2.0`（来自 `cotree.multimodal-tools/package.json`）

<!-- STOCKON-INTERNAL-ARCHIVE:END -->

# CoTree Plugins (source)

`codex-provider/` is the executable **ChatGPT plan Provider**. Version 0.2.1
uses the host's SIWC registration and public Responses implementation, retaining
`cotree.codex.subscription` and restoring session/turn routing for cache reuse.
The update preserves an existing 0.2.0 account authorization; cache hits remain
subject to upstream availability.
See [installation, authorization and packaging](codex-provider/README.md).

This directory is an independent Git repository. The CoTree host repository
ignores `plugins/`; commit plugin sources from this repository, and host changes
from the parent repository. Local build and integration scripts expect this
checkout at `<CoTree>/plugins`, so keep that layout and run host commands from
the parent directory. Install dependencies with `pnpm install` from that parent
after checking out both repositories. Downloaded offline runtimes, credentials,
dependencies and build output remain untracked.

Hand-authored plugin sources, including declarative packages and executable SDK extensions. Each subdirectory is one plugin package
(`<id>/plugin.json` plus optional `README.md`, `evals/`, assets). These are the
version-controlled *sources*; installing **materializes** them into a workspace or
global plugin registry (local runtime state, not committed).

`pre-transfer/` contains deduplicated CoTree capability families with stable
`cotree.*` identities (82 active `native-adapted` packages after the 2026-12-04
pruning of 11 unused/superseded/demo packages and unreferenced upstream resource
archives). Upstream hosts are provenance, not separate products.
See the [catalog and batch queue](pre-transfer/README.md). Installation checks
and real service evidence are recorded separately. These packages are not bundled
or enabled automatically. Retained upstream examples are excluded from the host
TypeScript build.

Native analytics packages retain the original validator and offline report reader,
with audited runtime path patches and standalone Node helpers. Recheck them using
`pnpm exec tsx scripts/verify-native-analytics-resources.mts`; the
[analytics evidence](pre-transfer/analytics-resource-validation.json) records
local synthetic-data rendering separately from account validation. Track service
requirements in the [authentication checklist](pre-transfer/auth-followup.html).

Remote HTTP/SSE MCP servers declared by installed plugins automatically receive
host-managed OAuth account bindings (`scope: "plugin"`), allowing interactive
PKCE/DCR sign-in, token refresh, discovery probing and sign-out via the host
`McpOAuthService` without embedding client secrets in manifests. Static
`headersEnv` tokens and anonymous remote MCP endpoints continue to work when no
OAuth account is signed in.

## Declarative packages and SDK extensions

Most `pre-transfer/` packages contribute Skills, Agent templates and MCP declarations.
Their Manifest v3 remains supported by the same host runtime. They do not need an npm
SDK dependency merely because the public SDK has advanced.

Executable extensions can use `@cotree/plugin-sdk@0.13.0` / API 1 and Manifest v4.
The public Tool, Service, UI and Provider entries support host-owned tasks, managed
processes, model/HTTP streams, interactions, sessions/workflows and ComputerDriver.
Availability and authorization remain specific to the caller's context; process isolation
does not itself provide an OS sandbox. Code extensions must not create another host
AgentLoop or persistence authority. See the [SDK manual](../docs/plugin-sdk-manual/README.md)
and [pre-transfer adaptation report](pre-transfer/sdk-compatibility.md).

Existing declaration categories remain useful where they fit the feature:

| Slot | Cost | What you write |
|------|------|----------------|
| `modelProviders` | lowest (zero runtime code) | one provider/profile declaration |
| `tools` | low | a governed code tool using host capabilities |
| `memoryProviders` | medium | implement the 5 `MemoryProvider` methods |
| `platformAdapters` | high | a long-lived connection adapter |

## Layout

```
plugins/<id>/
  plugin.json        # manifest (no integrity; the digest is computed at install)
  README.md          # usage (recommended; silences PLUGIN_README_RECOMMENDED)
  evals/*.json       # eval-gate smoke cases (recommended; silences PLUGIN_EVALS_RECOMMENDED)
```

## Add a new OpenAI-compatible provider (roadmap P0-A)

1. Create `plugins/<cotree.your-provider>/plugin.json` declaring `id`, `name`,
   `description`, `modelProviders.providers.<name>` (`runtimeProvider: "openai-compatible"`,
   `defaultBaseUrl`, `defaultApiKeyEnv`) and `profiles` (model ids, `baseUrl`, `apiKeyEnv`).
2. **Never embed a key** — reference `apiKeyEnv` / `defaultApiKeyEnv` only (the kernel rejects
   any literal `apiKey`).
3. Install + verify from the workspace root:

```bash
cotree plugin install plugins/<id> --yes
node --import tsx scripts/verify-plugin.mts --plugin <id> --workspace .
```

Plugins have one installation authority under `$COTREE_HOME/plugins/installed`
(default: `~/.cotree/plugins/installed`); workspace-local package discovery is
removed. When developing inside this repository, `scripts/install-declarative-plugin.mts`
remains a compatibility wrapper around the same installer. The Desktop import panel
accepts either a plugin directory or a `.zip` containing `plugin.json` at its root
(or inside one wrapper directory). Governed proposal installation accepts
`cotree plugin install-proposal <proposal-id> --yes`.

Create a standalone distributable from any version-controlled plugin source with:

```bash
pnpm package:plugin -- <plugin-id>
```

Archives and their SHA-256 sidecars are written under `.cotree/releases/plugins/`.
Feature plugins are not implicitly bundled into Desktop installers; importing,
enabling, disabling, upgrading and removing them all go through the normal registry.

## Built-in capabilities are not plugins

`cotree.autonomy` (目标 / 敬天) and `cotree.team-modes` (串行/并行/混合/审议/头脑风暴) used to live
here as declarative plugin sources. They declared no tools, hooks, or services, so the plugin host
never ran their code — they were manifest data pointing at kernel-owned runtimes. They now ship as
built-in system capabilities (`packages/plugins/src/builtin-capabilities.ts`), are available in
every workspace with no install, and cannot be packaged or published.

Both ids are **reserved**. Installing a package that claims one is not an error, but the built-in
wins: the installed copy contributes nothing, the contribution snapshot reports
`PLUGIN_SUPERSEDED_BY_BUILTIN`, and the package can be uninstalled. This is what keeps a leftover
copy of the old 1.2.0 / 1.4.0 zips from colliding with (and thereby disabling) the built-in.

A clean result is `validation.ok: true`, `package.ok: true`, `digestMatch: true`, with the
only warning being `PLUGIN_SECRETS_RISK` (expected whenever a plugin declares secret access).

## Allowed `runtimeProvider` values

`mock`, `openai-compatible`, `openai-responses`, `anthropic`, `azure-openai`,
`google-gemini`, `aws-bedrock`, `anthropic-vertex`.
