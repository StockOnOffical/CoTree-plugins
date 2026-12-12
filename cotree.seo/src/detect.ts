import type { PluginToolContext, PluginToolResult } from "@cotree/plugin-sdk";
import type { JsonObject } from "./types.js";
import { buildDetectSitePresentation } from "./presentation.js";
import {
  SCHEMA_VERSION,
  SeoToolError,
  assertSafeId,
  assertSafeRelativePath,
  isNonProductionHost,
  isRecord,
  normalizeOrigin,
  nowIso,
  okResult
} from "./shared.js";
import {
  listEntriesIfAccessible,
  loadSiteProfile,
  readTextIfAccessible,
  resolveEffectiveSettings,
  saveSiteProfile,
  writeStorageIndex
} from "./storage.js";
import type { PublishAdapterConfig, SeoDirectoryName, SiteProfile, SiteStackProfile } from "./types.js";

export type DetectSiteInput = {
  siteId?: string;
  siteRoot?: string;
  primaryDomain?: string;
  defaultLocale?: string;
  timezone?: string;
  writeProfile?: boolean;
  forceWrite?: boolean;
  verifiedByUser?: boolean;
  seoDirOverride?: SeoDirectoryName;
};

type CandidateMatch = {
  framework: string;
  routerKind: string;
  backend: string;
  ssrCapability: SiteStackProfile["ssrCapability"];
  score: number;
  evidence: string[];
  contentDir?: string;
  publicDir?: string;
};

const MONOREPO_PARENT_DIRS = [
  "apps",
  "packages",
  "web",
  "frontend",
  "backend",
  "server",
  "services",
  "site",
  "client"
] as const;

const IGNORED_SUBAPP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  ".seo",
  "seo",
  ".turbo"
]);

const SUBAPP_MARKER_REGEX =
  /^(?:package\.json|next\.config\.(?:mjs|cjs|js|ts)|nuxt\.config\.(?:ts|js|mjs)|astro\.config\.(?:mjs|cjs|js|ts)|vite\.config\.(?:ts|js|mjs|mts)|svelte\.config\.(?:js|ts|mjs)|hugo\.(?:toml|yaml|yml|json)|docusaurus\.config\.(?:js|ts|mjs|cjs)|gatsby-config\.(?:js|ts|mjs)|mkdocs\.yml|index\.html|go\.mod|pyproject\.toml|requirements\.txt|pom\.xml|build\.gradle(?:\.kts)?|composer\.json)$/i;

const WEB_CONFIG_MARKER_REGEX =
  /^(?:next\.config\.(?:mjs|cjs|js|ts)|nuxt\.config\.(?:ts|js|mjs)|astro\.config\.(?:mjs|cjs|js|ts)|vite\.config\.(?:ts|js|mjs|mts)|svelte\.config\.(?:js|ts|mjs)|hugo\.(?:toml|yaml|yml|json)|docusaurus\.config\.(?:js|ts|mjs|cjs)|gatsby-config\.(?:js|ts|mjs)|mkdocs\.yml|index\.html)$/i;

const WEB_FRAMEWORK_DEPS = [
  "next",
  "nuxt",
  "astro",
  "@sveltejs/kit",
  "@docusaurus/core",
  "gatsby",
  "vite",
  "express",
  "fastify",
  "@nestjs/core"
];

const DIRECT_PROBE_FILES = [
  "next.config.mjs",
  "next.config.ts",
  "next.config.js",
  "next.config.cjs",
  "nuxt.config.ts",
  "nuxt.config.js",
  "astro.config.mjs",
  "astro.config.ts",
  "vite.config.ts",
  "vite.config.js",
  "svelte.config.js",
  "hugo.toml",
  "docusaurus.config.ts",
  "gatsby-config.js",
  "mkdocs.yml",
  "index.html",
  "vercel.json",
  "netlify.toml",
  "build.gradle",
  "build.gradle.kts"
];

export async function runDetectSite(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as DetectSiteInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir: SeoDirectoryName = input.seoDirOverride ?? settings.seoDir;
  const existingProfile = await loadSiteProfile(context, seoDir);

  let explicitSiteRoot: string | undefined;
  let explicitRootRequested = false;
  if (input.siteRoot !== undefined) {
    if (typeof input.siteRoot !== "string") {
      throw new SeoToolError("SEO_INVALID_PATH", "siteRoot must be a safe workspace-relative path string.", {
        output: { execution: "not_started", executionSettled: true, field: "siteRoot" }
      });
    }
    const validated = assertSafeRelativePath(input.siteRoot, "siteRoot").replace(/\/+$/, "");
    if (!validated) {
      throw new SeoToolError("SEO_INVALID_PATH", "siteRoot must not be empty.", {
        output: { execution: "not_started", executionSettled: true, field: "siteRoot" }
      });
    }
    if (validated === ".") {
      explicitRootRequested = true;
    } else {
      explicitSiteRoot = validated;
    }
  }

  let primaryDomain = input.primaryDomain ?? existingProfile?.primaryDomain ?? settings.primaryDomain;
  const domainWarnings: string[] = [];
  if (primaryDomain) {
    primaryDomain = normalizeOrigin(primaryDomain);
    const hostCheck = isNonProductionHost(new URL(primaryDomain).hostname);
    if (hostCheck.isNonProduction) {
      domainWarnings.push(
        `Configured primaryDomain (${primaryDomain}) appears to be a ${hostCheck.reason}; replace it with your canonical production origin before publishing.`
      );
    }
  }

  const skippedOutOfScope = new Set<string>();
  const rootEntries = await listEntriesIfAccessible(context, ".", skippedOutOfScope, { recursive: false, maxEntries: 200 });
  const rootFiles = new Set(rootEntries.filter((e) => e.kind === "file").map((e) => e.path));
  const rootDirs = new Set(rootEntries.filter((e) => e.kind === "directory").map((e) => e.path));

  const rootPkgText = await readTextIfAccessible(context, "package.json", skippedOutOfScope, 262144);
  const rootPkg = parseJsonObjectSafe(rootPkgText);
  const rootDeps = collectPackageDependencies(rootPkg);

  // If workspace root '.' was excluded by a narrowed ToolPathPolicy, probe only targeted config files first.
  if (skippedOutOfScope.has(".") && !explicitSiteRoot) {
    const targetedProbes: string[] = [];
    if (rootDeps.has("next")) {
      targetedProbes.push("next.config.mjs", "next.config.ts", "next.config.js", "next.config.cjs");
    } else if (rootDeps.has("nuxt")) {
      targetedProbes.push("nuxt.config.ts", "nuxt.config.js");
    } else if (rootDeps.has("astro")) {
      targetedProbes.push("astro.config.mjs", "astro.config.ts");
    } else if (rootDeps.has("@sveltejs/kit")) {
      targetedProbes.push("svelte.config.js");
    } else if (rootDeps.has("@docusaurus/core")) {
      targetedProbes.push("docusaurus.config.ts");
    } else if (rootDeps.has("gatsby")) {
      targetedProbes.push("gatsby-config.js");
    } else if (rootDeps.has("vite")) {
      targetedProbes.push("vite.config.ts", "vite.config.js", "index.html");
    } else {
      targetedProbes.push(...DIRECT_PROBE_FILES);
    }
    for (const candidate of targetedProbes) {
      context.signal.throwIfAborted();
      const probed = await readTextIfAccessible(context, candidate, skippedOutOfScope, 4096);
      if (probed !== undefined) {
        rootFiles.add(candidate);
        if (rootDeps.size > 0 && WEB_CONFIG_MARKER_REGEX.test(candidate)) break;
      }
    }
  }

  const evidenceFiles = new Set<string>();
  const existingSeoFiles = new Set<string>();
  const cmsHints = new Set<string>();
  const ciHints = new Set<string>();

  // Detect monorepo signals from workspace config files and common parent directories (sequentially)
  const pnpmWorkspace = await readTextIfAccessible(context, "pnpm-workspace.yaml", skippedOutOfScope, 32768);
  const workspacesField = rootPkg?.workspaces;
  const declaredWorkspaceEntries: string[] = [];
  if (pnpmWorkspace) {
    evidenceFiles.add("pnpm-workspace.yaml");
    for (const match of pnpmWorkspace.matchAll(/^\s*-\s*["']?([^"'\r\n]+)["']?/gm)) {
      if (match[1]) declaredWorkspaceEntries.push(match[1].trim());
    }
  }
  if (Array.isArray(workspacesField)) {
    for (const item of workspacesField) {
      if (typeof item === "string" && item.trim()) declaredWorkspaceEntries.push(item.trim());
    }
  }

  const discoveredSubApps: Array<{ path: string; isWeb: boolean }> = [];
  const discoveredSet = new Set<string>();
  for (const parentDir of MONOREPO_PARENT_DIRS) {
    context.signal.throwIfAborted();
    if (!rootDirs.has(parentDir)) continue;
    const parentEntries = await listEntriesIfAccessible(context, parentDir, skippedOutOfScope, {
      recursive: false,
      maxEntries: 60
    });
    const parentFileNames = parentEntries.filter((e) => e.kind === "file").map((e) => basenameRel(e.path));
    if (parentFileNames.some((name) => SUBAPP_MARKER_REGEX.test(name))) {
      const isWeb = await isWebSubApp(context, parentDir, parentFileNames, skippedOutOfScope);
      if (!discoveredSet.has(parentDir)) {
        discoveredSet.add(parentDir);
        discoveredSubApps.push({ path: parentDir, isWeb });
      }
    }
    const childDirs = parentEntries
      .filter((e) => e.kind === "directory" && !IGNORED_SUBAPP_DIRS.has(basenameRel(e.path)))
      .slice(0, 20);
    for (const childDir of childDirs) {
      context.signal.throwIfAborted();
      const childEntries = await listEntriesIfAccessible(context, childDir.path, skippedOutOfScope, {
        recursive: false,
        maxEntries: 60
      });
      const childFileNames = childEntries.filter((e) => e.kind === "file").map((e) => basenameRel(e.path));
      if (childFileNames.some((name) => SUBAPP_MARKER_REGEX.test(name))) {
        const isWeb = await isWebSubApp(context, childDir.path, childFileNames, skippedOutOfScope);
        if (!discoveredSet.has(childDir.path)) {
          discoveredSet.add(childDir.path);
          discoveredSubApps.push({ path: childDir.path, isWeb });
        }
      }
    }
  }

  const isMonorepo =
    Boolean(pnpmWorkspace) ||
    Boolean(workspacesField) ||
    discoveredSubApps.length >= 2;

  const monorepoCandidates = mergeMonorepoCandidates(
    declaredWorkspaceEntries,
    discoveredSubApps.map((item) => item.path)
  );

  // Determine whether workspace root itself has a web/app framework
  const rootHasFramework =
    WEB_FRAMEWORK_DEPS.some((dep) => rootDeps.has(dep)) ||
    hasMatchingFile(rootFiles, WEB_CONFIG_MARKER_REGEX) ||
    hasMatchingFile(rootFiles, /^(?:go\.mod|pyproject\.toml|requirements\.txt|pom\.xml|build\.gradle(?:\.kts)?|composer\.json)$/i);

  const webSubAppCandidates = discoveredSubApps.filter((item) => item.isWeb).map((item) => item.path);

  let effectiveSiteRoot: string | undefined;
  if (explicitSiteRoot) {
    effectiveSiteRoot = explicitSiteRoot;
  } else if (!explicitRootRequested && existingProfile?.stack.siteRoot) {
    const saved = assertSafeRelativePath(existingProfile.stack.siteRoot, "siteProfile.stack.siteRoot").replace(/\/+$/, "");
    if (saved && saved !== ".") effectiveSiteRoot = saved;
  } else if (!explicitRootRequested && !rootHasFramework && webSubAppCandidates.length === 1) {
    effectiveSiteRoot = webSubAppCandidates[0];
  }

  const joinSiteRoot = (rel: string): string => (effectiveSiteRoot ? `${effectiveSiteRoot}/${rel}` : rel);
  const stripSiteRoot = (fullPath: string): string => {
    if (!effectiveSiteRoot) return fullPath;
    const prefix = `${effectiveSiteRoot}/`;
    return fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : fullPath;
  };

  // Resolve target files, dirs, and package.json relative to effectiveSiteRoot (or workspace root)
  let targetFiles: Set<string>;
  let targetDirs: Set<string>;
  let pkg: Record<string, unknown> | undefined;
  let targetSkippedRoot = false;

  if (effectiveSiteRoot) {
    const subEntries = await listEntriesIfAccessible(context, effectiveSiteRoot, skippedOutOfScope, {
      recursive: false,
      maxEntries: 200
    });
    targetSkippedRoot = skippedOutOfScope.has(effectiveSiteRoot);
    targetFiles = new Set(subEntries.filter((e) => e.kind === "file").map((e) => stripSiteRoot(e.path)));
    targetDirs = new Set(subEntries.filter((e) => e.kind === "directory").map((e) => stripSiteRoot(e.path)));
    if (targetSkippedRoot) {
      for (const candidate of DIRECT_PROBE_FILES) {
        context.signal.throwIfAborted();
        const probed = await readTextIfAccessible(context, joinSiteRoot(candidate), skippedOutOfScope, 4096);
        if (probed !== undefined) targetFiles.add(candidate);
      }
    }
    const subPkgText = await readTextIfAccessible(context, joinSiteRoot("package.json"), skippedOutOfScope, 262144);
    pkg = parseJsonObjectSafe(subPkgText);
    if (pkg) evidenceFiles.add(joinSiteRoot("package.json"));
  } else {
    targetFiles = rootFiles;
    targetDirs = rootDirs;
    targetSkippedRoot = skippedOutOfScope.has(".");
    pkg = rootPkg;
    if (pkg) evidenceFiles.add("package.json");
  }

  const allDeps = collectPackageDependencies(pkg);

  // Gather subdirectory structures sequentially (respecting broker maxConcurrentCapabilities)
  const probeTargetDir = (dir: string, maxEntries: number) =>
    targetDirs.has(dir) || targetSkippedRoot
      ? listEntriesIfAccessible(context, joinSiteRoot(dir), skippedOutOfScope, { recursive: true, maxEntries })
      : Promise.resolve([]);

  context.signal.throwIfAborted();
  const appEntries = await probeTargetDir("app", 120);
  context.signal.throwIfAborted();
  const pagesEntries = await probeTargetDir("pages", 120);
  context.signal.throwIfAborted();
  const srcEntries = await probeTargetDir("src", 200);
  context.signal.throwIfAborted();
  const publicEntries = await probeTargetDir("public", 120);
  context.signal.throwIfAborted();
  const contentEntries = await probeTargetDir("content", 120);
  context.signal.throwIfAborted();
  const staticEntries = await probeTargetDir("static", 80);
  context.signal.throwIfAborted();
  const workflowEntries = await listEntriesIfAccessible(context, ".github/workflows", skippedOutOfScope, {
    recursive: false,
    maxEntries: 40
  });

  if (appEntries.length > 0) targetDirs.add("app");
  if (pagesEntries.length > 0) targetDirs.add("pages");
  if (srcEntries.length > 0) targetDirs.add("src");
  if (publicEntries.length > 0) targetDirs.add("public");
  if (contentEntries.length > 0) targetDirs.add("content");
  if (staticEntries.length > 0) targetDirs.add("static");

  // Target-relative file paths for framework matching
  const targetTreeFiles = new Set<string>([
    ...targetFiles,
    ...appEntries.filter((e) => e.kind === "file").map((e) => stripSiteRoot(e.path)),
    ...pagesEntries.filter((e) => e.kind === "file").map((e) => stripSiteRoot(e.path)),
    ...srcEntries.filter((e) => e.kind === "file").map((e) => stripSiteRoot(e.path)),
    ...publicEntries.filter((e) => e.kind === "file").map((e) => stripSiteRoot(e.path)),
    ...contentEntries.filter((e) => e.kind === "file").map((e) => stripSiteRoot(e.path)),
    ...staticEntries.filter((e) => e.kind === "file").map((e) => stripSiteRoot(e.path))
  ]);

  // Workspace-relative file paths for existing SEO files reporting
  const workspaceTreeFiles = new Set<string>([
    ...rootFiles,
    ...[...targetFiles].map((f) => joinSiteRoot(f)),
    ...appEntries.filter((e) => e.kind === "file").map((e) => e.path),
    ...pagesEntries.filter((e) => e.kind === "file").map((e) => e.path),
    ...srcEntries.filter((e) => e.kind === "file").map((e) => e.path),
    ...publicEntries.filter((e) => e.kind === "file").map((e) => e.path),
    ...contentEntries.filter((e) => e.kind === "file").map((e) => e.path),
    ...staticEntries.filter((e) => e.kind === "file").map((e) => e.path)
  ]);

  // Existing SEO files
  for (const filePath of workspaceTreeFiles) {
    if (
      /(?:^|\/)(?:robots\.(?:txt|ts|tsx|js|mjs)|sitemap(?:-\d+)?\.(?:xml|ts|tsx|js|mjs)|_redirects)$/i.test(filePath)
    ) {
      existingSeoFiles.add(filePath);
    }
  }

  // CI/CD hints (check workspace root and siteRoot)
  if (workflowEntries.length > 0) {
    ciHints.add("github-actions");
    for (const entry of workflowEntries.slice(0, 5)) evidenceFiles.add(entry.path);
  }
  if (rootFiles.has("vercel.json")) {
    ciHints.add("vercel");
    evidenceFiles.add("vercel.json");
  }
  if (effectiveSiteRoot && targetFiles.has("vercel.json")) {
    ciHints.add("vercel");
    evidenceFiles.add(joinSiteRoot("vercel.json"));
  }
  if (rootFiles.has("netlify.toml")) {
    ciHints.add("netlify");
    evidenceFiles.add("netlify.toml");
  }
  if (effectiveSiteRoot && targetFiles.has("netlify.toml")) {
    ciHints.add("netlify");
    evidenceFiles.add(joinSiteRoot("netlify.toml"));
  }

  // CMS signals (read only .env.example key names — never .env!)
  const envExamplePath = effectiveSiteRoot && targetFiles.has(".env.example") ? joinSiteRoot(".env.example") : ".env.example";
  const envExample = await readTextIfAccessible(context, envExamplePath, skippedOutOfScope, 32768);
  if (envExample) {
    evidenceFiles.add(envExamplePath);
    const envKeys = envExample
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.split("=")[0]?.trim().toUpperCase() ?? "");
    if (envKeys.some((k) => k.includes("SANITY"))) cmsHints.add("sanity");
    if (envKeys.some((k) => k.includes("STRAPI"))) cmsHints.add("strapi");
    if (envKeys.some((k) => k.includes("CONTENTFUL"))) cmsHints.add("contentful");
    if (envKeys.some((k) => k.includes("GHOST"))) cmsHints.add("ghost");
    if (envKeys.some((k) => k.includes("WORDPRESS") || k.includes("WP_"))) cmsHints.add("wordpress");
    if (envKeys.some((k) => k.includes("PAYLOAD"))) cmsHints.add("payload");
  }
  if (allDeps.has("@sanity/client") || allDeps.has("sanity") || hasMatchingFile(targetFiles, /^sanity\.config\./)) {
    cmsHints.add("sanity");
  }
  if (allDeps.has("@strapi/strapi") || allDeps.has("strapi")) cmsHints.add("strapi");
  if (allDeps.has("contentful")) cmsHints.add("contentful");
  if (allDeps.has("@tryghost/content-api")) cmsHints.add("ghost");
  if (allDeps.has("payload")) cmsHints.add("payload");
  if (allDeps.has("contentlayer") || allDeps.has("velite") || allDeps.has("@next/mdx") || allDeps.has("gray-matter")) {
    cmsHints.add("markdown-repo");
  }

  const pkgLabel = joinSiteRoot("package.json");
  const relativeContentEntries = contentEntries.map((e) => ({ ...e, path: stripSiteRoot(e.path) }));
  const detectedRelContentDir = detectContentDir(targetDirs, relativeContentEntries);
  const fullContentDir = detectedRelContentDir ? joinSiteRoot(detectedRelContentDir) : undefined;
  const fullPublicDir = targetDirs.has("public") ? joinSiteRoot("public") : undefined;
  const fullStaticDir = targetDirs.has("static") ? joinSiteRoot("static") : undefined;

  const candidates: CandidateMatch[] = [];

  // 1. Next.js
  const nextConfig = findMatchingFile(targetFiles, /^next\.config\.(?:mjs|cjs|js|ts)$/);
  const hasAppLayout = hasMatchingFile(targetTreeFiles, /^(?:src\/)?app\/layout\.(?:tsx|ts|jsx|js)$/);
  const hasPagesEntry = hasMatchingFile(targetTreeFiles, /^(?:src\/)?pages\/(?:_app|_document|index)\.(?:tsx|ts|jsx|js)$/);
  if (allDeps.has("next") || nextConfig) {
    const ev: string[] = [];
    let score = 0;
    if (allDeps.has("next")) {
      score += 0.55;
      ev.push(`${pkgLabel}#next`);
    }
    if (nextConfig) {
      score += 0.25;
      ev.push(joinSiteRoot(nextConfig));
    }
    let routerKind = "unconfirmed";
    let framework = "nextjs";
    if (hasAppLayout && hasPagesEntry) {
      routerKind = "hybrid-app-and-pages-router";
      framework = "nextjs-app-router";
      score += 0.16;
      ev.push(`${joinSiteRoot("app/layout")} + ${joinSiteRoot("pages/")}`);
    } else if (hasAppLayout) {
      routerKind = "app-router";
      framework = "nextjs-app-router";
      score += 0.18;
      const layoutFile = findMatchingFile(targetTreeFiles, /^(?:src\/)?app\/layout\.(?:tsx|ts|jsx|js)$/) ?? "app/layout";
      ev.push(joinSiteRoot(layoutFile));
    } else if (hasPagesEntry) {
      routerKind = "pages-router";
      framework = "nextjs-pages-router";
      score += 0.16;
      ev.push(joinSiteRoot("pages/"));
    }
    candidates.push({
      framework,
      routerKind,
      backend: "node-nextjs",
      ssrCapability: "hybrid",
      score: Math.min(0.98, score),
      evidence: ev,
      contentDir: fullContentDir,
      publicDir: fullPublicDir
    });
  }

  // 2. Nuxt 3
  const nuxtConfig = findMatchingFile(targetFiles, /^nuxt\.config\.(?:ts|js|mjs)$/);
  if (allDeps.has("nuxt") || nuxtConfig) {
    const ev: string[] = [];
    let score = 0;
    if (allDeps.has("nuxt")) {
      score += 0.55;
      ev.push(`${pkgLabel}#nuxt`);
    }
    if (nuxtConfig) {
      score += 0.32;
      ev.push(joinSiteRoot(nuxtConfig));
    }
    if (targetTreeFiles.has("app.vue") || targetTreeFiles.has("src/app.vue")) {
      score += 0.08;
      ev.push(joinSiteRoot("app.vue"));
    }
    candidates.push({
      framework: "nuxt",
      routerKind: "file-based-pages",
      backend: "node-nitro",
      ssrCapability: "hybrid",
      score: Math.min(0.97, score),
      evidence: ev,
      contentDir: fullContentDir,
      publicDir: fullPublicDir
    });
  }

  // 3. Astro
  const astroConfig = findMatchingFile(targetFiles, /^astro\.config\.(?:mjs|cjs|js|ts)$/);
  if (allDeps.has("astro") || astroConfig) {
    const ev: string[] = [];
    let score = 0;
    if (allDeps.has("astro")) {
      score += 0.55;
      ev.push(`${pkgLabel}#astro`);
    }
    if (astroConfig) {
      score += 0.35;
      ev.push(joinSiteRoot(astroConfig));
    }
    const astroContent = hasMatchingFile(targetTreeFiles, /^src\/content\//);
    if (astroContent) {
      score += 0.07;
      ev.push(joinSiteRoot("src/content/"));
    }
    candidates.push({
      framework: "astro",
      routerKind: "file-based-pages",
      backend: "node-astro",
      ssrCapability: "ssg",
      score: Math.min(0.98, score),
      evidence: ev,
      contentDir: astroContent ? joinSiteRoot("src/content") : fullContentDir,
      publicDir: fullPublicDir
    });
  }

  // 4. SvelteKit
  const svelteConfig = findMatchingFile(targetFiles, /^svelte\.config\.(?:js|ts|mjs)$/);
  if (allDeps.has("@sveltejs/kit") || svelteConfig) {
    const ev: string[] = [];
    let score = 0;
    if (allDeps.has("@sveltejs/kit")) {
      score += 0.55;
      ev.push(`${pkgLabel}#@sveltejs/kit`);
    }
    if (svelteConfig) {
      score += 0.3;
      ev.push(joinSiteRoot(svelteConfig));
    }
    candidates.push({
      framework: "sveltekit",
      routerKind: "src-routes",
      backend: "node-sveltekit",
      ssrCapability: "hybrid",
      score: Math.min(0.95, score),
      evidence: ev,
      contentDir: fullContentDir,
      publicDir: fullStaticDir
    });
  }

  // 5. Static Site Generators (Docusaurus / Hugo / Gatsby / Eleventy / MkDocs)
  const docusaurusConfig = findMatchingFile(targetFiles, /^docusaurus\.config\.(?:js|ts|mjs|cjs)$/);
  if (allDeps.has("@docusaurus/core") || docusaurusConfig) {
    candidates.push({
      framework: "docusaurus",
      routerKind: "docs-and-blog",
      backend: "static-ssg",
      ssrCapability: "ssg",
      score: allDeps.has("@docusaurus/core") && docusaurusConfig ? 0.96 : 0.78,
      evidence: [
        allDeps.has("@docusaurus/core") ? `${pkgLabel}#@docusaurus/core` : "",
        docusaurusConfig ? joinSiteRoot(docusaurusConfig) : ""
      ].filter(Boolean),
      contentDir: joinSiteRoot(targetDirs.has("docs") ? "docs" : "blog"),
      publicDir: fullStaticDir
    });
  }
  const hugoConfig = findMatchingFile(targetFiles, /^hugo\.(?:toml|yaml|yml|json)$/);
  if (hugoConfig) {
    candidates.push({
      framework: "hugo",
      routerKind: "content-sections",
      backend: "static-ssg",
      ssrCapability: "ssg",
      score: targetDirs.has("content") ? 0.94 : 0.82,
      evidence: [joinSiteRoot(hugoConfig), ...(targetDirs.has("content") ? [joinSiteRoot("content/")] : [])],
      contentDir: joinSiteRoot("content"),
      publicDir: joinSiteRoot("static")
    });
  }
  const gatsbyConfig = findMatchingFile(targetFiles, /^gatsby-config\.(?:js|ts|mjs)$/);
  if (allDeps.has("gatsby") || gatsbyConfig) {
    candidates.push({
      framework: "gatsby",
      routerKind: "pages-and-graphql",
      backend: "static-ssg",
      ssrCapability: "ssg",
      score: allDeps.has("gatsby") && gatsbyConfig ? 0.94 : 0.78,
      evidence: [
        allDeps.has("gatsby") ? `${pkgLabel}#gatsby` : "",
        gatsbyConfig ? joinSiteRoot(gatsbyConfig) : ""
      ].filter(Boolean),
      contentDir: fullContentDir,
      publicDir: fullStaticDir
    });
  }
  if (targetFiles.has("mkdocs.yml")) {
    candidates.push({
      framework: "mkdocs",
      routerKind: "docs-nav",
      backend: "python-ssg",
      ssrCapability: "ssg",
      score: 0.9,
      evidence: [joinSiteRoot("mkdocs.yml")],
      contentDir: joinSiteRoot("docs")
    });
  }

  // 6. Vite / React / Vue SPA
  const viteConfig = findMatchingFile(targetFiles, /^vite\.config\.(?:ts|js|mjs|mts)$/);
  if ((allDeps.has("vite") || viteConfig) && candidates.length === 0) {
    const isReact = allDeps.has("react") || allDeps.has("react-dom");
    const isVue = allDeps.has("vue");
    const hasPrerender = allDeps.has("vite-ssg") || allDeps.has("vite-plugin-prerender") || allDeps.has("vike");
    const ev = [
      allDeps.has("vite") ? `${pkgLabel}#vite` : "",
      viteConfig ? joinSiteRoot(viteConfig) : "",
      isReact ? `${pkgLabel}#react` : "",
      isVue ? `${pkgLabel}#vue` : "",
      targetFiles.has("index.html") ? joinSiteRoot("index.html") : ""
    ].filter(Boolean);
    candidates.push({
      framework: isReact ? "react-vite-spa" : isVue ? "vue-vite-spa" : "vite-spa",
      routerKind: "client-router",
      backend: "static-spa",
      ssrCapability: hasPrerender ? "ssg" : "csr_only",
      score: viteConfig && (isReact || isVue) ? 0.9 : 0.78,
      evidence: ev,
      publicDir: fullPublicDir
    });
  }

  // 7. Backend / Server Templates (Node / Go / Python / Java / PHP)
  const goModPath = joinSiteRoot("go.mod");
  const goMod = await readTextIfAccessible(context, goModPath, skippedOutOfScope, 32768);
  if (goMod) {
    evidenceFiles.add(goModPath);
    const fw = /github\.com\/gin-gonic\/gin/.test(goMod)
      ? "go-gin"
      : /github\.com\/labstack\/echo/.test(goMod)
        ? "go-echo"
        : /github\.com\/gofiber\/fiber/.test(goMod)
          ? "go-fiber"
          : "go-net-http";
    candidates.push({
      framework: fw,
      routerKind: "server-handlers",
      backend: fw,
      ssrCapability: "server_templates",
      score: 0.85,
      evidence: [goModPath],
      publicDir: fullStaticDir ?? fullPublicDir
    });
  }

  const pyProjectPath = joinSiteRoot("pyproject.toml");
  const reqTxtPath = joinSiteRoot("requirements.txt");
  const pyProject = (await readTextIfAccessible(context, pyProjectPath, skippedOutOfScope, 32768)) ?? "";
  const reqTxt = (await readTextIfAccessible(context, reqTxtPath, skippedOutOfScope, 32768)) ?? "";
  const pyCombined = `${pyProject}\n${reqTxt}`;
  if (pyCombined.trim()) {
    if (pyProject) evidenceFiles.add(pyProjectPath);
    if (reqTxt) evidenceFiles.add(reqTxtPath);
    const fw = /\bdjango\b/i.test(pyCombined)
      ? "python-django"
      : /\bfastapi\b/i.test(pyCombined)
        ? "python-fastapi"
        : /\bflask\b/i.test(pyCombined)
          ? "python-flask"
          : "python-web";
    candidates.push({
      framework: fw,
      routerKind: "server-views",
      backend: fw,
      ssrCapability: "server_templates",
      score: fw === "python-web" ? 0.65 : 0.86,
      evidence: [pyProject ? pyProjectPath : "", reqTxt ? reqTxtPath : ""].filter(Boolean),
      publicDir: fullStaticDir
    });
  }

  const pomXmlPath = joinSiteRoot("pom.xml");
  const pomXml = await readTextIfAccessible(context, pomXmlPath, skippedOutOfScope, 65536);
  const gradleFile = findMatchingFile(targetFiles, /^build\.gradle(?:\.kts)?$/);
  const gradlePath = gradleFile ? joinSiteRoot(gradleFile) : undefined;
  const gradleText = gradlePath ? (await readTextIfAccessible(context, gradlePath, skippedOutOfScope, 65536)) ?? "" : "";
  if (pomXml || gradleText) {
    if (pomXml) evidenceFiles.add(pomXmlPath);
    if (gradlePath) evidenceFiles.add(gradlePath);
    const javaSpec = `${pomXml ?? ""}\n${gradleText}`;
    const isSpring = /spring-boot/i.test(javaSpec);
    candidates.push({
      framework: isSpring ? "java-spring-boot" : "java-web",
      routerKind: isSpring ? "spring-mvc" : "servlet",
      backend: isSpring ? "java-spring-boot" : "java-web",
      ssrCapability: "server_templates",
      score: isSpring ? 0.88 : 0.65,
      evidence: [pomXml ? pomXmlPath : "", gradlePath ?? ""].filter(Boolean)
    });
  }

  const composerPath = joinSiteRoot("composer.json");
  const composerText = await readTextIfAccessible(context, composerPath, skippedOutOfScope, 65536);
  const composerJson = parseJsonObjectSafe(composerText);
  if (composerJson) {
    evidenceFiles.add(composerPath);
    const requireMap = isRecord(composerJson.require) ? composerJson.require : {};
    const isLaravel = "laravel/framework" in requireMap;
    candidates.push({
      framework: isLaravel ? "php-laravel" : "php-web",
      routerKind: isLaravel ? "laravel-routes" : "php-scripts",
      backend: isLaravel ? "php-laravel" : "php",
      ssrCapability: "server_templates",
      score: isLaravel ? 0.88 : 0.65,
      evidence: [composerPath],
      publicDir: fullPublicDir
    });
  }

  if (candidates.length === 0 && (allDeps.has("express") || allDeps.has("fastify") || allDeps.has("@nestjs/core"))) {
    const fw = allDeps.has("@nestjs/core") ? "node-nestjs" : allDeps.has("fastify") ? "node-fastify" : "node-express";
    candidates.push({
      framework: fw,
      routerKind: "server-routes",
      backend: fw,
      ssrCapability: "server_templates",
      score: 0.82,
      evidence: [`${pkgLabel}#${fw}`],
      publicDir: fullPublicDir
    });
  }

  // Fallback static HTML site
  if (candidates.length === 0 && (targetFiles.has("index.html") || targetTreeFiles.has("public/index.html"))) {
    const htmlFile = joinSiteRoot(targetFiles.has("index.html") ? "index.html" : "public/index.html");
    evidenceFiles.add(htmlFile);
    candidates.push({
      framework: "static-html",
      routerKind: "static-files",
      backend: "static",
      ssrCapability: "ssg",
      score: 0.78,
      evidence: [htmlFile],
      publicDir: fullPublicDir ?? (effectiveSiteRoot ?? ".")
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const top = candidates[0];
  let confidence = top?.score ?? 0.25;
  if (isMonorepo && !effectiveSiteRoot && confidence > 0.7) {
    confidence = 0.7;
  }
  if (candidates.length > 1 && top && candidates[1] && top.score - candidates[1].score < 0.1) {
    confidence = Math.min(confidence, 0.7);
  }

  for (const cand of candidates) {
    for (const ev of cand.evidence) evidenceFiles.add(ev);
  }

  const stack: SiteStackProfile = {
    framework: top?.framework ?? "unidentified",
    routerKind: top?.routerKind ?? "unidentified",
    backend: top?.backend ?? "unidentified",
    ssrCapability: top?.ssrCapability ?? "unclassified",
    ...(effectiveSiteRoot ? { siteRoot: effectiveSiteRoot } : {}),
    ...(top?.contentDir ? { contentDir: top.contentDir } : {}),
    ...(top?.publicDir ? { publicDir: top.publicDir } : {}),
    cmsHints: [...cmsHints].sort(),
    ciHints: [...ciHints].sort(),
    isMonorepo,
    ...(monorepoCandidates.length > 0 ? { monorepoCandidates } : {}),
    detectedAt: nowIso(),
    confidence: Number(confidence.toFixed(2)),
    evidenceFiles: [...evidenceFiles].sort(),
    existingSeoFiles: [...existingSeoFiles].sort(),
    verifiedByUser: input.verifiedByUser ?? existingProfile?.stack.verifiedByUser ?? false
  };

  const recommendedAdapters = buildRecommendedAdapters(stack, existingProfile);
  const needsConfirmation = stack.confidence < 0.75;
  const shouldWrite = input.writeProfile !== false && (!needsConfirmation || input.forceWrite === true);

  const siteId = assertSafeId(
    input.siteId ?? existingProfile?.siteId ?? settings.siteId ?? deriveSiteId(pkg ?? rootPkg, primaryDomain),
    "siteId"
  );

  const profile: SiteProfile = {
    schemaVersion: SCHEMA_VERSION,
    siteId,
    ...(primaryDomain ? { primaryDomain } : {}),
    defaultLocale: input.defaultLocale ?? existingProfile?.defaultLocale ?? settings.defaultLocale,
    timezone: input.timezone ?? existingProfile?.timezone ?? settings.timezone,
    stack,
    publishAdapters: existingProfile?.publishAdapters?.length ? existingProfile.publishAdapters : recommendedAdapters,
    indexing: existingProfile?.indexing ?? {
      ...(primaryDomain ? { sitemapUrl: `${primaryDomain}/sitemap.xml` } : {}),
      indexNow: { enabled: false },
      googleSearchConsole: { enabled: false },
      googleIndexingApi: { enabled: false, eligibleSchemaTypes: ["JobPosting", "BroadcastEvent"] },
      baiduPush: { enabled: false, plane: "workspace_cli", tokenEnvVar: "SEO_BAIDU_TOKEN" }
    },
    guardrails: existingProfile?.guardrails ?? {
      protectedRoutes: ["/login", "/admin/*", "/checkout/*", "/account/*", "/api/*"],
      maxPostsPerDay: settings.maxPostsPerDay,
      requireHumanApproval: true,
      maxKeywordDensityPct: settings.maxKeywordDensityPct,
      blockerKeywordDensityPct: settings.blockerKeywordDensityPct,
      similarityBlockerThreshold: settings.similarityBlockerThreshold,
      approvalWindowHours: settings.approvalWindowHours
    }
  };

  let profilePath: string | undefined;
  if (shouldWrite) {
    profilePath = await saveSiteProfile(context, seoDir, profile);
    await writeStorageIndex(context, "cache.site_fingerprint", {
      siteId: profile.siteId,
      ...(stack.siteRoot ? { siteRoot: stack.siteRoot } : {}),
      framework: stack.framework,
      confidence: stack.confidence,
      detectedAt: stack.detectedAt
    });
  }

  const status = needsConfirmation && !input.forceWrite ? "needs_confirmation" : "detected";
  const nextAction =
    status === "needs_confirmation"
      ? "Detection confidence is below 0.75 (or monorepo/multi-stack detected). Confirm the target site root, framework, primaryDomain, and publish adapter with the user, then rerun detect_site with siteRoot, forceWrite=true, and verifiedByUser=true."
      : "Run PluginCoTreeSeoAuditStatic to inspect source-level P0-P3 SEO issues, then audit_runtime against a running local/preview server.";

  const presentation = buildDetectSitePresentation({
    status,
    siteId: profile.siteId,
    ...(primaryDomain ? { primaryDomain } : {}),
    seoDir,
    ...(profilePath ? { profilePath } : {}),
    stack,
    recommendedAdapters,
    domainWarnings,
    nextAction
  });

  return okResult(
    {
      status,
      seoDir,
      siteId: profile.siteId,
      ...(profilePath ? { profilePath } : {}),
      profileWritten: Boolean(profilePath),
      stack,
      candidates: candidates.map((c) => ({
        framework: c.framework,
        routerKind: c.routerKind,
        ssrCapability: c.ssrCapability,
        score: Number(c.score.toFixed(2)),
        evidence: c.evidence
      })),
      recommendedAdapters,
      warnings: domainWarnings,
      ...(skippedOutOfScope.size > 0 ? { skippedOutOfScopePaths: [...skippedOutOfScope].sort() } : {}),
      nextAction
    } as unknown as JsonObject,
    status === "needs_confirmation"
      ? `Site stack detection needs confirmation (confidence=${stack.confidence}, top=${stack.framework}).`
      : `Detected ${stack.framework} (${stack.routerKind}${stack.siteRoot ? `, siteRoot=${stack.siteRoot}` : ""}, confidence=${stack.confidence})${profilePath ? ` and wrote ${profilePath}` : ""}.`,
    { ...(presentation ? { presentation } : {}) }
  );
}

function parseJsonObjectSafe(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function basenameRel(relPath: string): string {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

async function isWebSubApp(
  context: PluginToolContext,
  subAppPath: string,
  fileNames: string[],
  skippedOutOfScope: Set<string>
): Promise<boolean> {
  if (fileNames.some((name) => WEB_CONFIG_MARKER_REGEX.test(name))) {
    return true;
  }
  if (fileNames.includes("package.json")) {
    const pkgText = await readTextIfAccessible(context, `${subAppPath}/package.json`, skippedOutOfScope, 131072);
    const parsed = parseJsonObjectSafe(pkgText);
    const deps = collectPackageDependencies(parsed);
    if (WEB_FRAMEWORK_DEPS.some((dep) => deps.has(dep))) {
      return true;
    }
  }
  return false;
}

function mergeMonorepoCandidates(declared: string[], discovered: string[]): string[] {
  const result = new Set<string>(discovered);
  for (const entry of declared) {
    const cleaned = entry.replace(/\/+$/, "");
    if (!cleaned) continue;
    if (cleaned.includes("*")) {
      const prefix = cleaned.split("*")[0]?.replace(/\/+$/, "") ?? "";
      const hasConcreteMatch = discovered.some((path) => (prefix ? path.startsWith(`${prefix}/`) : true));
      if (!hasConcreteMatch) result.add(cleaned);
    } else {
      result.add(cleaned);
    }
  }
  return [...result].sort();
}

function collectPackageDependencies(pkg: Record<string, unknown> | undefined): Set<string> {
  const deps = new Set<string>();
  if (!pkg) return deps;
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    const group = pkg[field];
    if (isRecord(group)) {
      for (const name of Object.keys(group)) deps.add(name);
    }
  }
  return deps;
}

function hasMatchingFile(files: Set<string>, regex: RegExp): boolean {
  for (const file of files) {
    if (regex.test(file)) return true;
  }
  return false;
}

function findMatchingFile(files: Set<string>, regex: RegExp): string | undefined {
  for (const file of files) {
    if (regex.test(file)) return file;
  }
  return undefined;
}

function detectContentDir(
  rootDirs: Set<string>,
  contentEntries: Array<{ path: string; kind: string }>
): string | undefined {
  if (rootDirs.has("content")) {
    const blogEntry = contentEntries.find((e) => e.path.startsWith("content/blog/"));
    if (blogEntry) return "content/blog";
    const postsEntry = contentEntries.find((e) => e.path.startsWith("content/posts/"));
    if (postsEntry) return "content/posts";
    return "content";
  }
  if (rootDirs.has("docs")) return "docs";
  return undefined;
}

function deriveSiteId(pkg: Record<string, unknown> | undefined, primaryDomain: string | undefined): string {
  if (primaryDomain) {
    try {
      const host = new URL(primaryDomain).hostname.replace(/[^a-z0-9.-]/gi, "-");
      if (host) return host.slice(0, 64);
    } catch {
      // fall through
    }
  }
  if (pkg && typeof pkg.name === "string" && pkg.name.trim()) {
    const cleaned = pkg.name
      .trim()
      .replace(/^@/, "")
      .replace(/[^a-z0-9._-]+/gi, "-")
      .replace(/^-+|-+$/g, "");
    if (cleaned) return cleaned.slice(0, 64);
  }
  return "default-site";
}

function buildRecommendedAdapters(stack: SiteStackProfile, existingProfile?: SiteProfile): PublishAdapterConfig[] {
  if (existingProfile?.publishAdapters?.length) return existingProfile.publishAdapters;
  const adapters: PublishAdapterConfig[] = [];
  const defaultContent = stack.siteRoot ? `${stack.siteRoot}/content/blog` : "content/blog";
  const contentDir = stack.contentDir ?? defaultContent;
  const publicPrefix = stack.publicDir ? `${stack.publicDir}/` : stack.siteRoot ? `${stack.siteRoot}/public/` : "public/";
  const ext = stack.framework.startsWith("nextjs") || stack.framework === "astro" ? "mdx" : "md";

  adapters.push({
    id: "default-git-static",
    kind: "git_static",
    targetPathTemplate: `${contentDir}/{{slug}}.${ext}`,
    frontmatterMapping: {
      title: "title",
      description: "description",
      canonicalUrl: "canonical",
      publishedAt: "date",
      targetKeyword: "keyword"
    },
    branchPrefix: "seo/post-",
    buildVerifyCommand: stack.framework.startsWith("nextjs") || stack.framework === "nuxt" || stack.framework === "astro" ? "pnpm build" : "",
    deployTrigger: "manual_git_push"
  });

  if (stack.ciHints.includes("github-actions")) {
    adapters.push({
      id: "github-pr-release",
      kind: "github_pr",
      baseBranch: "main",
      mergeMethod: "squash",
      minApprovals: 1,
      allowedPathPrefixes: [`${contentDir}/`, publicPrefix],
      targetPathTemplate: `${contentDir}/{{slug}}.${ext}`
    });
  }

  const headlessCms = stack.cmsHints.find((hint) => hint !== "markdown-repo");
  if (headlessCms) {
    adapters.push({
      id: `cms-mcp-${headlessCms}`,
      kind: "mcp_bridge",
      serverId: headlessCms,
      fieldMapping: { title: "title", slug: "slug", body: "markdown", description: "metaDescription" }
    });
  }

  if (stack.ssrCapability === "server_templates") {
    adapters.push({
      id: "workspace-cli-publisher",
      kind: "workspace_cli_adapter",
      scriptPath: ".seo/adapters/publish.mjs",
      tokenEnvVar: "CMS_PUBLISH_TOKEN"
    });
  }

  return adapters;
}

export function ensureSiteNotBlockedByError(error: unknown): never {
  if (error instanceof SeoToolError) throw error;
  throw new SeoToolError("SEO_DETECT_FAILED", error instanceof Error ? error.message : String(error));
}
