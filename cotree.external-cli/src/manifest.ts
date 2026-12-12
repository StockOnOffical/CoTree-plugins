import { PLUGIN_ID, PLUGIN_RESOURCE_QUOTAS, PLUGIN_VERSION, SERVICE_ID } from "./shared.js";

const str = { type: "string", minLength: 1, maxLength: 16_000 };
const shortStr = { type: "string", minLength: 1, maxLength: 256 };
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false
});

const engineProp = {
  type: "string",
  enum: ["codex", "claude", "antigravity", "gemini", "opencode", "qwen", "kiro", "goose", "acp"]
};

const permissionModeProp = {
  type: "string",
  enum: ["full_access", "auto", "accept_edits", "supervised"],
  description: "Default 'full_access' (needed for shell commands on antigravity)."
};

const interactionModeProp = {
  type: "string",
  enum: ["default", "plan"],
  description: "'default' (execute) or 'plan'."
};

const serviceTierProp = {
  type: "string",
  enum: ["default", "fast"],
  description: "Service tier (e.g. Codex fast)."
};

const reasoningEffortProp = {
  type: "string",
  enum: ["low", "medium", "high", "xhigh", "max", "ultra"],
  description: "Reasoning effort (codex/claude)."
};

const cwdProp = {
  type: "string",
  minLength: 1,
  maxLength: 1024,
  description: "Workspace-relative dir (default '.')."
};

const strArray32 = {
  type: "array",
  maxItems: 32,
  items: { type: "string", minLength: 1, maxLength: 2048 }
};

const approvalPolicyProp = {
  type: "string",
  enum: [
    "on-request",
    "untrusted",
    "never",
    "default",
    "acceptEdits",
    "accept-edits",
    "bypassPermissions",
    "auto",
    "plan",
    "dontAsk"
  ],
  description: "Legacy CLI approval override (prefer permissionMode)."
};

const attachmentsProp = {
  type: "array",
  maxItems: 12,
  description: "Optional file/image refs (max 12; only 'path' required).",
  items: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1, maxLength: 2048 },
      fileName: shortStr,
      attachmentId: shortStr,
      mimeType: shortStr,
      bytes: { type: "integer", minimum: 0 }
    },
    required: ["path"],
    additionalProperties: false
  }
};

const serviceBinding = { id: SERVICE_ID, method: "tool" };

const tool = (
  name: string,
  description: string,
  inputSchema: unknown,
  options: {
    riskLevel: "low" | "medium" | "high";
    idempotent: boolean;
    timeoutMs?: number;
    permissions?: Array<{ name: string }>;
  }
) => ({
  name,
  description,
  service: serviceBinding,
  inputSchema,
  permissions: options.permissions ?? [],
  riskLevel: options.riskLevel,
  idempotent: options.idempotent,
  requiresApproval: false,
  timeoutMs: options.timeoutMs ?? 60_000,
  resultBudget: { maxInlineBytes: 65_536, overflow: "artifact" }
});

export function createManifest() {
  return {
    manifestVersion: 4,
    sdk: {
      apiVersion: 1,
      requiredCapabilities: [
        "process.inspect",
        "process.execute",
        "process.spawn",
        "process.read",
        "process.write",
        "process.end",
        "process.stop",
        "services.call",
        "services.state"
      ]
    },
    id: PLUGIN_ID,
    name: "外部 Agent CLI 管理器",
    version: PLUGIN_VERSION,
    description:
      "直接托管 Codex CLI、Claude Code CLI、Antigravity CLI (agy)、Gemini CLI、OpenCode CLI、Qwen Code CLI、Kiro、Goose 及通用 ACP Agent 的完整生命周期（零套壳子智能体直调、原生 git worktree 隔离、多 CLI 自治 Peer Room 协作：Workflow 工作流环 + Envelope 信封路由 + 原生 Peer-Bus MCP 工具直连、事件驱动唤醒、运行中插话、排队、Plan 规划、审批干预、跨引擎交接与 Turn 级检查点），提供右侧 Sidecar 监控栏与主画布多引擎会话详情页。",
    minKernelVersion: "0.1.0",
    entry: "dist/index.mjs",
    presentation: {
      icon: "assets/icon.svg",
      readme: "README.md"
    },
    publisher: {
      id: "cotree",
      displayName: "CoTree"
    },
    execution: {
      runtime: "node",
      abi: "cotree.plugin.tool.v2",
      isolation: "brokered-process",
      resources: {
        memoryMb: PLUGIN_RESOURCE_QUOTAS.memoryMb,
        maxCapabilityRequests: PLUGIN_RESOURCE_QUOTAS.maxCapabilityRequests,
        maxConcurrentCapabilities: PLUGIN_RESOURCE_QUOTAS.maxConcurrentCapabilities,
        maxCapabilityOutputBytes: PLUGIN_RESOURCE_QUOTAS.maxCapabilityOutputBytes,
        maxStdoutBytes: PLUGIN_RESOURCE_QUOTAS.maxStdoutBytes,
        maxStorageBytes: PLUGIN_RESOURCE_QUOTAS.maxStorageBytes
      }
    },
    capabilities: {
      tools: true,
      services: true,
      skills: true,
      agents: false,
      ui: true,
      evals: true
    },
    permissions: {
      filesystem: {
        read: [".", "**"]
      },
      shell: "none",
      browser: "none",
      nativeExecutables: [
        "codex",
        "claude",
        "antigravity",
        "gemini",
        "opencode",
        "qwen",
        "kiro",
        "goose",
        "acp",
        "aider",
        "cline",
        "cursor-agent",
        "copilot",
        "amp",
        "droid",
        "git"
      ],
      processEnvironment: [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "CLAUDE_CODE_GIT_BASH_PATH",
        "CODEX_HOME",
        "AGY_ADC_AUTH",
        "NO_COLOR",
        "CLICOLOR",
        "MISE_OFFLINE",
        "CLAUDE_CODE_AUTO_CONNECT_IDE",
        "ENABLE_CLAUDEAI_MCP_SERVERS",
        "CLAUDE_CODE_ENTRYPOINT",
        "COTREE_PEER_URL",
        "COTREE_PEER_TOKEN"
      ],
      processEnvironmentInherit: [
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_MODEL",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "OPENAI_MODEL",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "DASHSCOPE_API_KEY",
        "QWEN_API_KEY",
        "QWEN_MODEL",
        "OPENROUTER_API_KEY",
        "DEEPSEEK_API_KEY",
        "ZHIPU_API_KEY",
        "GROQ_API_KEY",
        "XAI_API_KEY",
        "OPENCODE_API_KEY",
        "OPENCODE_CONFIG",
        "OPENCODE_CONFIG_DIR",
        "OPENCODE_MODEL",
        "AGY_ADC_AUTH",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
        "CLAUDE_CODE_GIT_BASH_PATH",
        "CODEX_HOME"
      ],
      services: [SERVICE_ID],
      hostCapabilities: ["tool.capability", "session.wake", "peer.bridge", "workspace.worktree"],
      settings: ["read"],
      ui: {
        customViews: true
      },
      storage: {
        maxBytes: PLUGIN_RESOURCE_QUOTAS.maxStorageBytes
      }
    },
    settings: {
      scopes: ["user", "workspace"],
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          allowedWorkspaceRoots: {
            type: "array",
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 1024 },
            description: "Additional host-verified absolute workspace root directories permitted for CLI cwd (default empty: caller workspace only)."
          },
          extraEnvAllowlist: {
            type: "array",
            maxItems: 64,
            items: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]{0,127}$" },
            description: "Extra host environment variable names inherited directly into spawned CLIs (values never enter plugin JS or logs)."
          },
          defaultPermissionMode: {
            type: "string",
            enum: ["supervised", "accept_edits", "auto", "full_access"],
            description: "Default permission mode for new CLI sessions (defaults to 'full_access'; set to 'supervised', 'accept_edits', or 'auto' for stricter approval)."
          },
          acpSilenceTimeoutMs: {
            type: "integer",
            minimum: 60_000,
            maximum: 3_600_000,
            description: "Activity-renewed silence timeout in ms for ACP session/prompt turns (default 900000, range 60000..3600000)."
          },
          interactiveIdleTimeoutMs: {
            type: "integer",
            minimum: 0,
            maximum: 7_200_000,
            description: "Idle hibernation timeout in ms for interactive CLI subprocesses that support native externalSessionId resume (default 1500000 = 25m; set 0 to disable; never hibernates sessions with pending interventions)."
          },
          historyLimits: {
            type: "object",
            additionalProperties: false,
            properties: {
              maxSessions: { type: "integer", minimum: 1, maximum: 500 },
              maxTurnsPerSession: { type: "integer", minimum: 1, maximum: 500 },
              hotWindowTurns: { type: "integer", minimum: 2, maximum: 200 },
              maxHotHistoryBytes: { type: "integer", minimum: 16_384, maximum: 134_217_728 }
            },
            description: "Persisted session & turn history retention limits plus hot-memory paging budgets (default 48 sessions / 64 turns / 16 hot window turns / 16 MiB hot history budget)."
          },
          acpCommandOverride: {
            type: "string",
            maxLength: 128,
            description: "Optional default command override for engine='acp' (must match declared nativeExecutables)."
          },
          customCliAllowlist: {
            type: "array",
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 128 },
            description: "Optional allowlist of executable IDs/commands permitted for engine='acp' command override."
          }
        }
      },
      defaults: {
        allowedWorkspaceRoots: [],
        extraEnvAllowlist: [],
        defaultPermissionMode: "full_access",
        acpSilenceTimeoutMs: 900_000,
        interactiveIdleTimeoutMs: 1_500_000,
        historyLimits: {
          maxSessions: 48,
          maxTurnsPerSession: 64,
          hotWindowTurns: 16,
          maxHotHistoryBytes: 16 * 1024 * 1024
        },
        acpCommandOverride: "",
        customCliAllowlist: []
      }
    },
    nativeExecutables: [
      {
        id: "codex",
        source: "system",
        command: "codex",
        searchPaths: [
          "${LOCALAPPDATA}/Microsoft/WinGet/Links/codex",
          "${USERPROFILE}/AppData/Roaming/npm/codex",
          "${USERPROFILE}/.local/bin/codex",
          "${HOME}/.local/bin/codex",
          "${HOME}/.npm-global/bin/codex",
          "/usr/local/bin/codex",
          "/opt/homebrew/bin/codex"
        ],
        argumentPolicy: { mode: "any" }
      },
      {
        id: "claude",
        source: "system",
        command: "claude",
        searchPaths: [
          "${USERPROFILE}/AppData/Roaming/npm/claude",
          "${USERPROFILE}/.local/bin/claude",
          "${HOME}/.local/bin/claude",
          "${HOME}/.npm-global/bin/claude",
          "/usr/local/bin/claude",
          "/opt/homebrew/bin/claude"
        ],
        argumentPolicy: { mode: "any" }
      },
      {
        id: "antigravity",
        source: "system",
        command: "agy",
        searchPaths: [
          "${LOCALAPPDATA}/agy/bin/agy",
          "${USERPROFILE}/.local/bin/agy",
          "${HOME}/.local/bin/agy",
          "/usr/local/bin/agy",
          "/opt/homebrew/bin/agy"
        ],
        argumentPolicy: { mode: "any" }
      },
      {
        id: "gemini",
        source: "system",
        command: "gemini",
        searchPaths: [
          "${USERPROFILE}/AppData/Roaming/npm/gemini",
          "${USERPROFILE}/.local/bin/gemini",
          "${HOME}/.local/bin/gemini",
          "/usr/local/bin/gemini",
          "/opt/homebrew/bin/gemini"
        ],
        argumentPolicy: { mode: "any" }
      },
      {
        id: "opencode",
        source: "system",
        command: "opencode",
        searchPaths: [
          "${USERPROFILE}/.opencode/bin/opencode",
          "${USERPROFILE}/AppData/Roaming/npm/opencode",
          "${USERPROFILE}/.local/bin/opencode",
          "${HOME}/.opencode/bin/opencode",
          "${HOME}/.local/bin/opencode",
          "/usr/local/bin/opencode",
          "/opt/homebrew/bin/opencode"
        ],
        argumentPolicy: { mode: "any" }
      },
      {
        id: "qwen",
        source: "system",
        command: "qwen",
        searchPaths: [
          "${USERPROFILE}/AppData/Roaming/npm/qwen",
          "${LOCALAPPDATA}/Microsoft/WinGet/Links/qwen",
          "${USERPROFILE}/.local/bin/qwen",
          "${HOME}/.local/bin/qwen",
          "${HOME}/.npm-global/bin/qwen",
          "/usr/local/bin/qwen",
          "/opt/homebrew/bin/qwen"
        ],
        argumentPolicy: { mode: "any" }
      },
      {
        id: "kiro",
        source: "system",
        command: "kiro-cli",
        searchPaths: [
          "${USERPROFILE}/.local/bin/kiro-cli",
          "${HOME}/.local/bin/kiro-cli",
          "/usr/local/bin/kiro-cli",
          "/opt/homebrew/bin/kiro-cli"
        ],
        argumentPolicy: { mode: "any" }
      },
      {
        id: "goose",
        source: "system",
        command: "goose",
        searchPaths: [
          "${USERPROFILE}/.local/bin/goose",
          "${HOME}/.local/bin/goose",
          "/usr/local/bin/goose",
          "/opt/homebrew/bin/goose"
        ],
        argumentPolicy: { mode: "any" }
      },
      {
        id: "acp",
        source: "system",
        command: "acp-agent",
        searchPaths: [
          "${USERPROFILE}/.local/bin/acp-agent",
          "${HOME}/.local/bin/acp-agent",
          "/usr/local/bin/acp-agent",
          "/opt/homebrew/bin/acp-agent"
        ],
        argumentPolicy: { mode: "any" }
      },
      {
        id: "aider",
        source: "system",
        command: "aider",
        argumentPolicy: { mode: "any" }
      },
      {
        id: "cline",
        source: "system",
        command: "cline",
        argumentPolicy: { mode: "any" }
      },
      {
        id: "cursor-agent",
        source: "system",
        command: "cursor-agent",
        argumentPolicy: { mode: "any" }
      },
      {
        id: "copilot",
        source: "system",
        command: "copilot",
        argumentPolicy: { mode: "any" }
      },
      {
        id: "amp",
        source: "system",
        command: "amp",
        argumentPolicy: { mode: "any" }
      },
      {
        id: "droid",
        source: "system",
        command: "droid",
        argumentPolicy: { mode: "any" }
      },
      {
        id: "git",
        source: "system",
        command: "git",
        searchPaths: [
          "C:/Program Files/Git/cmd/git.exe",
          "C:/Program Files/Git/bin/git.exe",
          "/usr/bin/git",
          "/usr/local/bin/git",
          "/opt/homebrew/bin/git"
        ],
        argumentPolicy: { mode: "any" }
      }
    ],
    services: [
      {
        id: SERVICE_ID,
        entry: "dist/service.mjs",
        runtime: "node",
        protocol: "cotree.plugin.service.v1",
        workspaceScope: "control",
        activationEvents: [
          `onView:${PLUGIN_ID}.panel`,
          `onView:${PLUGIN_ID}.transcript`
        ],
        idleTimeoutMs: PLUGIN_RESOURCE_QUOTAS.idleTimeoutMs,
        hostCapabilities: ["tool.capability", "session.wake", "peer.bridge", "workspace.worktree"],
        resources: {
          memoryMb: PLUGIN_RESOURCE_QUOTAS.memoryMb,
          maxPendingCalls: PLUGIN_RESOURCE_QUOTAS.maxPendingCalls,
          maxEventBytes: PLUGIN_RESOURCE_QUOTAS.maxEventBytes
        }
      }
    ],
    tools: [
      { ...tool(
        "inspect",
        "List installed external CLIs, auth status, model IDs, managed sessions, and peer rooms. Pass view='nativeSessions' for native CLI threads.",
        { ...schema({
          engine: engineProp,
          includeHistory: { type: "boolean", description: "Include historical sessions (default true)." },
          includeModels: { type: "boolean", description: "Include cached model catalogs (default true)." },
          refreshModels: { type: "boolean", description: "Bypass cache and re-probe models." },
          view: { const: "nativeSessions", description: "List native provider sessions instead." },
          limit: { type: "integer", minimum: 1, maximum: 100, description: "Max native sessions per engine (default 25)." }
        }), dependencies: { limit: ["view"] }, if: { required: ["view"] },
          then: { not: { anyOf: ["includeHistory", "includeModels", "refreshModels"].map(key => ({ required: [key] })) } } },
        { riskLevel: "low", idempotent: true, timeoutMs: 60_000 }
      ), discovery: { intents: ["inspect external CLI engines and models", "list managed CLI sessions", "list native CLI sessions"] } },
      { ...tool(
        "start",
        "Start a managed external CLI directly (defaults: interactive, full_access, autoSubscribe). Returns cliSessionId + waitRef for Task.wait. Minimal: {\"engine\":\"codex\",\"prompt\":\"...\"}.",
        schema(
          {
            engine: engineProp,
            prompt: { ...str, description: "Initial task prompt." },
            cwd: cwdProp,
            isolation: {
              type: "string",
              enum: ["shared", "worktree"],
              description: "'shared' (default) or isolated external git 'worktree'."
            },
            model: { ...shortStr, description: "Optional model ID (call inspect to list)." },
            reasoningEffort: reasoningEffortProp,
            permissionMode: permissionModeProp,
            interactionMode: interactionModeProp,
            label: { ...shortStr, description: "Short display label." },
            attachments: attachmentsProp,
            advanced: {
              ...schema({
                mode: { type: "string", enum: ["interactive", "oneshot"], description: "Default 'interactive'." },
                resumeSessionId: { ...shortStr, description: "External thread/session/conversation ID to resume." },
                worktreeBaseRef: { ...shortStr, description: "Git ref for worktree (default HEAD)." },
                keepWorktreeOnStop: { type: "boolean", description: "Keep worktree after kill (default true)." },
                serviceTier: serviceTierProp,
                approvalPolicy: approvalPolicyProp,
                sandbox: { type: "string", enum: ["workspace-write", "read-only", "danger-full-access"] },
                command: { ...shortStr, description: "Allowlisted executable override for engine='acp'." },
                args: strArray32,
                extraArgs: strArray32,
                env: { type: "object", maxProperties: 16, additionalProperties: { type: "string", maxLength: 4096 } },
                waitMs: { type: "integer", minimum: 0, maximum: 30_000, description: "Short inline wait in ms (default 0)." },
                autoSubscribe: { type: "boolean", description: "Return push waitRef (default true)." }
              }),
              description: "Rare launch overrides (oneshot, resume, ACP command, worktree baseRef, waitMs)."
            }
          },
          ["engine", "prompt"]
        ),
        {
          riskLevel: "high",
          idempotent: false,
          timeoutMs: 150_000,
          permissions: [{ name: "file.read" }, { name: "process.exec" }]
        }
      ), discovery: { intents: ["start external CLI session", "run codex claude gemini opencode antigravity CLI", "launch isolated worktree CLI task"] } },
      { ...tool(
        "wait",
        "Compatibility wait/subscription helper (hidden from agents; use start/steer/room waitRef with Task.wait).",
        schema(
          {
            cliSessionId: { ...shortStr, description: "Managed CLI session ID." },
            until: { type: "string", enum: ["turn_or_intervention", "change", "settled"] },
            afterSeq: { type: "integer", minimum: 0 },
            mode: { type: "string", enum: ["block", "subscribe"] },
            timeoutMs: { type: "integer", minimum: 100, maximum: 870_000 },
            eventLimit: { type: "integer", minimum: 1, maximum: 200 }
          },
          ["cliSessionId"]
        ),
        { riskLevel: "low", idempotent: true, timeoutMs: 890_000 }
      ), agentExposure: "never" },
      { ...tool(
        "steer",
        "Send a follow-up or mid-turn instruction to a managed CLI (auto-queues when busy). Optionally switch model/effort/mode. Returns waitRef.",
        schema(
          {
            cliSessionId: { ...shortStr, description: "Managed CLI session ID." },
            message: { ...str, description: "Follow-up or steering text." },
            strategy: {
              type: "string",
              enum: ["auto", "in_turn", "next_turn", "interrupt_and_resume", "queue"],
              description: "Default 'auto' ('queue' enqueues behind active turn)."
            },
            model: { ...shortStr, description: "Switch model ID for this turn." },
            reasoningEffort: reasoningEffortProp,
            permissionMode: permissionModeProp,
            interactionMode: interactionModeProp,
            serviceTier: serviceTierProp,
            attachments: attachmentsProp,
            autoSubscribe: { type: "boolean", description: "Return push waitRef (default true)." }
          },
          ["cliSessionId", "message"]
        ),
        {
          riskLevel: "high",
          idempotent: false,
          timeoutMs: 150_000,
          permissions: [{ name: "process.exec" }]
        }
      ), discovery: { intents: ["send follow-up message to external CLI", "steer or queue running CLI session"] } },
      { ...tool(
        "respond",
        "Reply to a pending approval (decision) or user-input prompt (text or answers) on a waiting CLI session. Defaults to oldest pending item.",
        schema(
          {
            cliSessionId: { ...shortStr, description: "Managed CLI session ID." },
            decision: { type: "string", enum: ["accept", "accept_for_session", "decline", "cancel"], description: "Approval decision." },
            text: { type: "string", maxLength: 8000, description: "Freeform reply (required for antigravity)." },
            answers: {
              type: "object",
              additionalProperties: {
                oneOf: [
                  { type: "string", maxLength: 8000 },
                  { type: "array", maxItems: 16, items: { type: "string", maxLength: 4000 } }
                ]
              },
              description: "Answers keyed by question id."
            },
            interventionId: { ...shortStr, description: "Optional specific pending ID." },
            optionId: { ...shortStr, description: "Explicit ACP option ID." },
            autoSubscribe: { type: "boolean", description: "Return push waitRef (default true)." }
          },
          ["cliSessionId"]
        ),
        {
          riskLevel: "high",
          idempotent: false,
          timeoutMs: 60_000,
          permissions: [{ name: "process.exec" }]
        }
      ), discovery: { intents: ["approve or decline CLI permission request", "answer external CLI intervention prompt"] } },
      { ...tool(
        "stop",
        "Interrupt active turn (mode='interrupt', default) or terminate the CLI process tree (mode='kill').",
        schema(
          {
            cliSessionId: { ...shortStr, description: "Managed CLI session ID." },
            mode: { type: "string", enum: ["interrupt", "kill"], description: "Default 'interrupt'." },
            forceAfterMs: { type: "integer", minimum: 500, maximum: 30_000, description: "Soft interrupt grace window in ms (default 5000)." }
          },
          ["cliSessionId"]
        ),
        {
          riskLevel: "high",
          idempotent: false,
          timeoutMs: 60_000,
          permissions: [{ name: "process.exec" }]
        }
      ), discovery: { intents: ["interrupt or kill external CLI session", "stop running CLI"] } },
      { ...tool(
        "read",
        "Read a CLI session's status, transcript, events, or log tail. Omit cliSessionId to list all managed sessions.",
        schema({
          cliSessionId: { ...shortStr, description: "Omit to list all managed sessions." },
          afterSeq: { type: "integer", minimum: 0, description: "Events strictly after seq." },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "Max events (default 50)." },
          includeTranscript: { type: "boolean", description: "Include full turns/blocks." },
          includeRawTail: { type: "boolean", description: "Include stdout/stderr tail." }
        }),
        { riskLevel: "low", idempotent: true, timeoutMs: 60_000 }
      ), discovery: { intents: ["read external CLI output or transcript", "check CLI session status"] } },
      { ...tool(
        "handoff",
        "Transfer a managed CLI session's structured context to another engine (e.g. claude -> codex). Returns new cliSessionId + waitRef.",
        schema(
          {
            cliSessionId: { ...shortStr, description: "Source CLI session ID." },
            targetEngine: engineProp,
            targetModel: shortStr,
            reasoningEffort: reasoningEffortProp,
            prompt: { ...str, description: "Optional first prompt on target engine." },
            label: shortStr,
            autoSubscribe: { type: "boolean", description: "Return push waitRef when prompt set (default true)." }
          },
          ["cliSessionId", "targetEngine"]
        ),
        {
          riskLevel: "high",
          idempotent: false,
          timeoutMs: 120_000,
          permissions: [{ name: "file.read" }, { name: "file.write" }, { name: "process.exec" }]
        }
      ), discovery: { intents: ["hand off CLI session to another engine", "transfer session between claude and codex"] } },
      { ...tool(
        "fork",
        "Fork a managed external CLI session at a turn index (UI action; hidden from agents).",
        schema(
          {
            cliSessionId: shortStr,
            atTurnIndex: { type: "integer", minimum: 0 },
            label: shortStr
          },
          ["cliSessionId"]
        ),
        {
          riskLevel: "high",
          idempotent: false,
          timeoutMs: 120_000,
          permissions: [{ name: "file.read" }, { name: "file.write" }, { name: "process.exec" }]
        }
      ), agentExposure: "never" },
      { ...tool(
        "compact",
        "Trigger native context compaction on a managed external CLI session (UI action; hidden from agents).",
        schema(
          {
            cliSessionId: shortStr
          },
          ["cliSessionId"]
        ),
        {
          riskLevel: "medium",
          idempotent: false,
          timeoutMs: 90_000,
          permissions: [{ name: "process.exec" }]
        }
      ), agentExposure: "never" },
      { ...tool(
        "undoTurn",
        "Undo a managed CLI turn and optionally restore files from a hidden Git checkpoint (UI action; hidden from agents).",
        schema(
          {
            cliSessionId: shortStr,
            turnIndex: { type: "integer", minimum: 1 },
            revertFiles: { type: "boolean" },
            forceRevertFiles: { type: "boolean" }
          },
          ["cliSessionId"]
        ),
        {
          riskLevel: "high",
          idempotent: false,
          timeoutMs: 120_000,
          permissions: [{ name: "file.read" }, { name: "file.write" }, { name: "process.exec" }]
        }
      ), agentExposure: "never" },
      { ...tool(
        "queue",
        "Manage a CLI session's follow-up queue (UI/compat action; hidden from agents — use steer instead).",
        schema(
          {
            cliSessionId: shortStr,
            action: { type: "string", enum: ["add", "edit", "remove", "clear", "resume", "promote"] },
            message: str,
            queueId: shortStr,
            model: shortStr,
            reasoningEffort: reasoningEffortProp,
            permissionMode: permissionModeProp,
            interactionMode: interactionModeProp,
            serviceTier: serviceTierProp,
            attachments: attachmentsProp
          },
          ["cliSessionId", "action"]
        ),
        {
          riskLevel: "medium",
          idempotent: false,
          timeoutMs: 60_000,
          permissions: [{ name: "process.exec" }]
        }
      ), agentExposure: "never" },
      { ...tool(
        "listNativeSessions",
        "Compatibility alias for inspect({ view: 'nativeSessions' }) (hidden from agents).",
        schema({
          engine: engineProp,
          limit: { type: "integer", minimum: 1, maximum: 100 }
        }),
        { riskLevel: "low", idempotent: true, timeoutMs: 60_000 }
      ), agentExposure: "never" },
      { ...tool(
        "importNative",
        "Import an external CLI native session into CoTree (UI action; hidden from agents — use start.advanced.resumeSessionId to resume).",
        schema(
          {
            engine: engineProp,
            externalSessionId: shortStr,
            title: shortStr,
            model: shortStr,
            autoResume: { type: "boolean" }
          },
          ["engine", "externalSessionId"]
        ),
        {
          riskLevel: "medium",
          idempotent: false,
          timeoutMs: 120_000,
          permissions: [{ name: "file.read" }, { name: "process.exec" }]
        }
      ), agentExposure: "never" },
      { ...tool(
        "room",
        "Autonomous multi-CLI Peer Room (direct CLI-to-CLI messaging, zero CoTree middleman). Quick create: {\"action\":\"create\",\"preset\":\"dev_review\",\"members\":[\"codex\",\"claude\"],\"task\":\"...\"}. Returns one room waitRef.",
        schema(
          {
            action: {
              type: "string",
              enum: ["create", "status", "send", "join", "leave", "pause", "resume", "close"]
            },
            roomId: { ...shortStr, description: "Target room ID (omit on status to list all)." },
            preset: {
              type: "string",
              enum: ["dev_review", "dev_test_fix", "debate"],
              description: "For create: auto-assigns roles, aliases, write policy & rules."
            },
            members: {
              type: "array",
              minItems: 1,
              maxItems: 8,
              description: "For create/join: engine names (e.g. ['codex','claude']), 'cli_...' IDs, or member objects.",
              items: {
                oneOf: [
                  {
                    type: "string",
                    minLength: 1,
                    maxLength: 64,
                    description: "Engine name or existing cliSessionId."
                  },
                  schema({
                    alias: { type: "string", minLength: 1, maxLength: 48, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$" },
                    engine: engineProp,
                    cliSessionId: shortStr,
                    role: shortStr,
                    canWrite: { type: "boolean", description: "Max 1 writer per shared dir unless isolation='worktree'." },
                    isolation: { type: "string", enum: ["shared", "worktree"] },
                    model: shortStr,
                    cwd: cwdProp,
                    prompt: str,
                    label: shortStr,
                    transport: { type: "string", enum: ["auto", "mcp", "envelope"] },
                    advanced: schema({
                      reasoningEffort: reasoningEffortProp,
                      permissionMode: permissionModeProp,
                      interactionMode: interactionModeProp,
                      serviceTier: serviceTierProp,
                      worktreeBaseRef: shortStr,
                      keepWorktreeOnStop: { type: "boolean" },
                      command: shortStr,
                      args: strArray32,
                      extraArgs: strArray32
                    })
                  })
                ]
              }
            },
            task: { ...str, description: "For create: shorthand kickoff prompt sent to dev / first member." },
            title: shortStr,
            mode: { type: "string", enum: ["hybrid", "workflow", "mesh"], description: "Default 'hybrid'." },
            kickoff: schema({ toAlias: shortStr, message: str }, ["toAlias", "message"]),
            rules: {
              type: "array",
              maxItems: 24,
              description: "Optional custom edges overriding preset.",
              items: schema(
                {
                  from: shortStr,
                  to: shortStr,
                  on: { type: "string", enum: ["turn_completed", "review_changes_requested", "review_approved"] },
                  template: { type: "string", maxLength: 4000 }
                },
                ["from", "to"]
              )
            },
            guards: schema({
              maxHops: { type: "integer", minimum: 1, maximum: 32, description: "Default 8." },
              maxWallTimeMs: { type: "integer", minimum: 10_000, maximum: 14_400_000 },
              maxNoDiffRounds: { type: "integer", minimum: 0, maximum: 16 },
              dedupeWindowMs: { type: "integer", minimum: 0, maximum: 600_000 },
              allowConcurrentSharedWrites: { type: "boolean" },
              autoPauseOnHumanSteer: { type: "boolean" }
            }),
            toAlias: { ...shortStr, description: "For send: target alias or '*'." },
            message: { ...str, description: "For send (or pause reason)." },
            fromAlias: shortStr,
            kind: { type: "string", enum: ["request", "reply", "handoff", "review", "done"] },
            verdict: { type: "string", enum: ["approved", "changes_requested"] },
            alias: { type: "string", minLength: 1, maxLength: 48, description: "For leave." },
            limit: { type: "integer", minimum: 1, maximum: 200, description: "For status ledger (default 50)." },
            stopMembers: { type: "boolean", description: "For close: kill member CLIs." },
            removeWorktrees: { type: "boolean", description: "For close: remove worktrees." },
            autoSubscribe: { type: "boolean", description: "For create/resume (default true)." }
          },
          ["action"]
        ),
        {
          riskLevel: "high",
          idempotent: false,
          timeoutMs: 180_000,
          permissions: [{ name: "file.read" }, { name: "file.write" }, { name: "process.exec" }]
        }
      ), discovery: { intents: ["multi CLI peer collaboration room", "autonomous CLI review loop", "direct CLI to CLI messaging"] } }
    ],
    skills: [
      {
        name: `${PLUGIN_ID}.external-cli`,
        description:
          "直接托管并控制外部 Agent CLI（Codex、Claude Code、Antigravity / agy、Gemini、OpenCode、Qwen Code、Kiro、Goose 及通用 ACP）的完整生命周期：零套壳子智能体直调、原生 git worktree 隔离，以及多 CLI 自治 Peer Room（Workflow 工作流环 + Envelope 信封路由 + Peer-Bus MCP 工具直连，无需 CoTree 中间传话）。",
        path: "skills/external-cli/SKILL.md",
        disableModelInvocation: false,
        retrievalHints: [
          "codex",
          "codex cli",
          "派遣 codex",
          "用 codex",
          "claude cli",
          "用 claude",
          "antigravity cli",
          "agy",
          "gemini cli",
          "opencode",
          "opencode cli",
          "qwen",
          "qwen cli",
          "qwen code",
          "通义千问 cli",
          "kiro",
          "goose",
          "acp",
          "外部 cli",
          "external agent cli",
          "插话",
          "steer cli",
          "handoff",
          "fork",
          "undoTurn",
          "compact",
          "queue",
          "peer room",
          "多 cli 协作",
          "cli 互审",
          "worktree"
        ],
        tags: ["external-cli", "codex", "claude", "antigravity", "gemini", "opencode", "qwen", "kiro", "goose", "acp", "peer-room", "worktree"]
      }
    ],
    contributes: {
      commands: [
        {
          id: `${PLUGIN_ID}.open`,
          title: "外部 CLI 侧栏",
          action: {
            kind: "view.open",
            viewId: `${PLUGIN_ID}.panel`
          }
        },
        {
          id: `${PLUGIN_ID}.open-transcript`,
          title: "外部 CLI 会话详情",
          action: {
            kind: "view.open",
            viewId: `${PLUGIN_ID}.transcript`
          }
        },
        {
          id: `${PLUGIN_ID}.open-file`,
          title: "在 CoTree 文件面板打开",
          action: {
            kind: "file.open"
          }
        },
        {
          id: `${PLUGIN_ID}.open-review`,
          title: "在 CoTree 审阅面板查看差异",
          action: {
            kind: "review.open"
          }
        },
        {
          id: `${PLUGIN_ID}.notify`,
          title: "发送外部 CLI 桌面通知",
          action: {
            kind: "notification.show"
          }
        }
      ],
      placements: [
        {
          command: `${PLUGIN_ID}.open`,
          location: "desktop.sidebar.secondary",
          group: "tools",
          order: 40
        },
        {
          command: `${PLUGIN_ID}.open-transcript`,
          location: "desktop.surface.primary",
          group: "tools",
          order: 41
        }
      ]
    },
    ui: {
      designSystem: "cotree.plugin-ui.v1",
      views: [
        {
          id: `${PLUGIN_ID}.panel`,
          title: "外部 CLI 侧栏",
          entry: "ui/index.html",
          location: "desktop.sidebar.secondary"
        },
        {
          id: `${PLUGIN_ID}.transcript`,
          title: "外部 CLI 会话详情",
          entry: "ui/transcript.html",
          location: "desktop.surface.primary"
        }
      ]
    },
    evals: ["evals/smoke.json"],
    integrity: {
      algorithm: "sha256",
      digest: "0".repeat(64)
    }
  };
}
