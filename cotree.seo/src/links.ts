import {
  parseToolResultPresentation,
  type PluginToolContext,
  type PluginToolResult,
  type ToolResultPresentation,
  type UiBlockAction,
  type UiBlockDiagramEdge,
  type UiBlockDiagramNode,
  type UiBlockSection,
  type UiBlockTone
} from "@cotree/plugin-sdk";
import { analyzeHtmlDocument, stripHtmlTags } from "./html.js";
import {
  SCHEMA_VERSION,
  assertSafeRelativePath,
  isRecord,
  normalizeLineEndings,
  nowIso,
  okResult
} from "./shared.js";
import {
  articleDraftPath,
  createRetainedJsonArtifact,
  listArticleMetas,
  listEntriesIfAccessible,
  loadSiteProfile,
  readJsonIfExists,
  readTextIfAccessible,
  readTextIfExists,
  resolveEffectiveSettings,
  seoPath,
  writeJsonGuarded
} from "./storage.js";
import type {
  CrawlGraphEdge,
  CrawlGraphNode,
  CrawlGraphSnapshot,
  JsonObject,
  RedirectRule,
  RedirectsStore
} from "./types.js";

export type LinksCheckPageInput = {
  path: string;
  title?: string;
  html?: string;
  markdown?: string;
  links?: Array<{ href: string; anchor?: string }>;
};

export type LinksCheckInput = {
  siteRoot?: string;
  paths?: string[];
  pages?: LinksCheckPageInput[];
  includeArticles?: boolean;
  homePath?: string;
  maxDepth?: number;
  maxFiles?: number;
  saveSnapshot?: boolean;
};

type RawExtractedLink = {
  href: string;
  anchor: string;
  sourceFile?: string;
  line?: number;
};

type RedirectedInternalLink = {
  from: string;
  to: string;
  redirectTarget?: string;
  statusCode: RedirectRule["statusCode"];
  targetExists: boolean | null;
  anchor: string;
  sourceFile?: string;
  line?: number;
};

const SCANNABLE_FILE_EXT = /\.(?:html?|tsx?|jsx?|mdx?|vue|svelte|astro)$/i;
const MARKDOWN_EXT = /\.mdx?$/i;
const HTML_EXT = /\.html?$/i;
const STATIC_ASSET_EXT =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|css|js|mjs|cjs|map|pdf|xml|txt|json|woff2?|ttf|eot|mp4|webm|mp3|zip|gz)$/i;

const GENERIC_ANCHORS = new Set([
  "click here",
  "here",
  "read more",
  "more",
  "learn more",
  "link",
  "this link",
  "view more",
  "see more",
  "details",
  "more info",
  "website",
  "page",
  "点击这里",
  "点此",
  "点击查看",
  "查看更多",
  "阅读更多",
  "了解更多",
  "详情",
  "查看详情",
  "这里",
  "链接"
]);

export async function runLinksCheck(rawInput: unknown, context: PluginToolContext): Promise<PluginToolResult> {
  context.signal.throwIfAborted();
  const input = (isRecord(rawInput) ? rawInput : {}) as LinksCheckInput;
  const settings = await resolveEffectiveSettings(context);
  const seoDir = settings.seoDir;
  const siteProfile = await loadSiteProfile(context, seoDir);

  const siteRoot =
    typeof input.siteRoot === "string" && input.siteRoot.trim()
      ? assertSafeRelativePath(input.siteRoot, "siteRoot").replace(/\/+$/, "")
      : siteProfile?.stack.siteRoot
        ? siteProfile.stack.siteRoot.replace(/\/+$/, "")
        : undefined;

  const homePath = normalizeRoutePath(typeof input.homePath === "string" && input.homePath.trim() ? input.homePath : "/");
  const maxDepth = clampInt(input.maxDepth, 1, 10, 3);
  const maxFiles = clampInt(input.maxFiles, 1, 400, 200);
  const includeArticles = input.includeArticles !== false;
  const saveSnapshot = input.saveSnapshot !== false;
  const primaryOrigin = safeOrigin(siteProfile?.primaryDomain ?? settings.primaryDomain);

  const redirectsStore = await readJsonIfExists<RedirectsStore>(context, seoPath(seoDir, "redirects.json"));
  const redirectByFrom = new Map<string, RedirectRule>();
  if (redirectsStore && Array.isArray(redirectsStore.rules)) {
    for (const rule of redirectsStore.rules) {
      if (typeof rule.from === "string" && rule.from.trim()) {
        const key = normalizeRoutePath(rule.from);
        if (!redirectByFrom.has(key)) redirectByFrom.set(key, rule);
      }
    }
  }

  type NodeDraft = {
    path: string;
    sourceFile?: string;
    title?: string;
    isDynamicPattern: boolean;
  };
  const nodeMap = new Map<string, NodeDraft>();
  const rawLinksBySource = new Map<string, RawExtractedLink[]>();
  const skippedOutOfScope = new Set<string>();
  const notes: string[] = [];

  const registerNode = (pathKey: string, info: { sourceFile?: string; title?: string }) => {
    const existing = nodeMap.get(pathKey);
    const isDynamicPattern = isDynamicRoutePath(pathKey);
    if (!existing) {
      nodeMap.set(pathKey, {
        path: pathKey,
        ...(info.sourceFile ? { sourceFile: info.sourceFile } : {}),
        ...(info.title ? { title: info.title } : {}),
        isDynamicPattern
      });
    } else {
      if (!existing.sourceFile && info.sourceFile) existing.sourceFile = info.sourceFile;
      if (!existing.title && info.title) existing.title = info.title;
    }
  };

  const addExtractedLinks = (fromPath: string, links: RawExtractedLink[]) => {
    if (links.length === 0) return;
    const list = rawLinksBySource.get(fromPath) ?? [];
    list.push(...links);
    rawLinksBySource.set(fromPath, list);
  };

  // 1. Scan workspace files (unless caller supplied explicit pages without paths/siteRoot)
  const shouldScanWorkspace = !input.pages?.length || Boolean(input.paths?.length) || Boolean(input.siteRoot);
  let scannedWorkspaceFiles = 0;
  if (shouldScanWorkspace) {
    const candidateFiles = await collectWorkspaceFiles(context, input.paths, siteRoot, maxFiles, skippedOutOfScope);
    for (const relPath of candidateFiles) {
      context.signal.throwIfAborted();
      const rawContent = await readTextIfAccessible(context, relPath, skippedOutOfScope, 262144);
      if (rawContent === undefined) continue;
      scannedWorkspaceFiles += 1;
      const content = normalizeLineEndings(rawContent);
      const routeInfo = inferRouteFromFilePath(relPath, siteRoot, homePath);
      if (!routeInfo) continue;

      if (!routeInfo.isSharedLayout) {
        const title = extractDocumentTitle(content, relPath);
        registerNode(routeInfo.routePath, { sourceFile: relPath, ...(title ? { title } : {}) });
      }
      const extracted = extractLinksFromContent(content, relPath, primaryOrigin);
      addExtractedLinks(routeInfo.routePath, extracted);
    }
  }

  // 2. Scan .seo/articles/*/meta.json + draft.md when includeArticles is enabled
  let scannedArticles = 0;
  if (includeArticles) {
    const articles = await listArticleMetas(context, seoDir);
    for (const article of articles) {
      context.signal.throwIfAborted();
      if (article.status === "archived") continue;
      const articlePath = extractPathFromCanonical(article.publish.publishedUrl ?? article.canonicalUrl) ?? `/blog/${article.slug}`;
      const draftPath = articleDraftPath(seoDir, article.articleId);
      registerNode(articlePath, { sourceFile: draftPath, title: article.title });
      const draft = await readTextIfExists(context, draftPath, 262144);
      if (draft) {
        scannedArticles += 1;
        const normalized = normalizeLineEndings(draft);
        const extracted = extractLinksFromMarkdown(normalized, draftPath);
        addExtractedLinks(articlePath, extracted);
      }
    }
  }

  // 3. Process caller-supplied pages directly
  if (Array.isArray(input.pages)) {
    for (const page of input.pages) {
      context.signal.throwIfAborted();
      if (!page || typeof page.path !== "string" || !page.path.trim()) continue;
      const routePath = normalizeRoutePath(page.path);
      const htmlTitle = page.html ? analyzeHtmlDocument(page.html).title : undefined;
      registerNode(routePath, {
        ...(page.title?.trim() ? { title: page.title.trim() } : htmlTitle ? { title: htmlTitle } : {})
      });
      const collected: RawExtractedLink[] = [];
      if (typeof page.html === "string" && page.html.trim()) {
        collected.push(...extractLinksFromHtml(normalizeLineEndings(page.html), undefined, primaryOrigin));
      }
      if (typeof page.markdown === "string" && page.markdown.trim()) {
        collected.push(...extractLinksFromMarkdown(normalizeLineEndings(page.markdown), undefined));
      }
      if (Array.isArray(page.links)) {
        for (const item of page.links) {
          if (item && typeof item.href === "string") {
            collected.push({ href: item.href.trim(), anchor: (item.anchor ?? "").trim() });
          }
        }
      }
      addExtractedLinks(routePath, collected);
    }
  }

  if (rawLinksBySource.has(homePath) && !nodeMap.has(homePath)) {
    registerNode(homePath, { title: "Home" });
  }

  if (skippedOutOfScope.size > 0) {
    notes.push(`Skipped ${skippedOutOfScope.size} path(s) outside current host file read scope.`);
  }

  // Known concrete page paths
  const knownPagePaths = new Set<string>(nodeMap.keys());

  // 4. Classify edges, broken links, non-crawlable links, redirected internal links, anchor stats
  const edges: CrawlGraphEdge[] = [];
  const brokenLinks: CrawlGraphSnapshot["brokenLinks"] = [];
  const nonCrawlableLinks: CrawlGraphSnapshot["nonCrawlableLinks"] = [];
  const redirectedInternalLinks: RedirectedInternalLink[] = [];

  const inboundByNode = new Map<string, number>();
  const outboundByNode = new Map<string, number>();
  const adjacency = new Map<string, Set<string>>();
  const anchorBuckets = new Map<string, { total: number; unique: Set<string>; genericCount: number }>();

  for (const pathKey of knownPagePaths) {
    inboundByNode.set(pathKey, 0);
    outboundByNode.set(pathKey, 0);
    adjacency.set(pathKey, new Set());
  }

  for (const [fromPath, rawLinks] of rawLinksBySource.entries()) {
    context.signal.throwIfAborted();
    for (const raw of rawLinks) {
      const classified = classifyHref(raw.href, fromPath, primaryOrigin);
      if (classified.kind === "skip") continue;

      if (classified.kind === "non_crawlable") {
        nonCrawlableLinks.push({
          from: fromPath,
          href: raw.href,
          anchor: raw.anchor,
          ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
          ...(raw.line !== undefined ? { line: raw.line } : {})
        });
        edges.push({
          from: fromPath,
          to: raw.href,
          anchor: raw.anchor,
          kind: "non_crawlable",
          ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
          ...(raw.line !== undefined ? { line: raw.line } : {})
        });
        continue;
      }

      if (classified.kind === "external") {
        edges.push({
          from: fromPath,
          to: classified.target,
          anchor: raw.anchor,
          kind: "external",
          ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
          ...(raw.line !== undefined ? { line: raw.line } : {})
        });
        continue;
      }

      // Internal link
      const targetPath = classified.target;
      // Skip dynamic template links or static assets from broken-link classification
      if (isDynamicRoutePath(targetPath) || STATIC_ASSET_EXT.test(targetPath)) {
        continue;
      }

      const redirectRule = redirectByFrom.get(targetPath);
      if (redirectRule) {
        const redirectTargetPath =
          redirectRule.statusCode !== 410 && redirectRule.to
            ? extractInternalTargetPath(redirectRule.to, primaryOrigin)
            : undefined;
        const targetExists =
          redirectRule.statusCode === 410
            ? false
            : redirectTargetPath !== undefined
              ? knownPagePaths.has(redirectTargetPath) || redirectByFrom.has(redirectTargetPath)
              : redirectRule.to
                ? null
                : false;

        redirectedInternalLinks.push({
          from: fromPath,
          to: targetPath,
          ...(redirectRule.to ? { redirectTarget: redirectRule.to } : {}),
          statusCode: redirectRule.statusCode,
          targetExists,
          anchor: raw.anchor,
          ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
          ...(raw.line !== undefined ? { line: raw.line } : {})
        });

        if (redirectRule.statusCode === 410) {
          brokenLinks.push({
            from: fromPath,
            to: targetPath,
            anchor: raw.anchor,
            ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
            ...(raw.line !== undefined ? { line: raw.line } : {})
          });
          edges.push({
            from: fromPath,
            to: targetPath,
            anchor: raw.anchor,
            kind: "broken",
            ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
            ...(raw.line !== undefined ? { line: raw.line } : {})
          });
          continue;
        }

        // Active redirect (301/302/307/308): keep as internal edge; if destination is a known node, still track anchor & graph
        const effectiveTarget = redirectTargetPath && knownPagePaths.has(redirectTargetPath) ? redirectTargetPath : targetPath;
        edges.push({
          from: fromPath,
          to: targetPath,
          anchor: raw.anchor,
          kind: "internal",
          ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
          ...(raw.line !== undefined ? { line: raw.line } : {})
        });
        outboundByNode.set(fromPath, (outboundByNode.get(fromPath) ?? 0) + 1);
        if (knownPagePaths.has(effectiveTarget) && effectiveTarget !== fromPath) {
          inboundByNode.set(effectiveTarget, (inboundByNode.get(effectiveTarget) ?? 0) + 1);
          const adj = adjacency.get(fromPath) ?? new Set<string>();
          adj.add(effectiveTarget);
          adjacency.set(fromPath, adj);
        }
        recordAnchorStat(anchorBuckets, targetPath, raw.anchor);
        continue;
      }

      if (!knownPagePaths.has(targetPath)) {
        brokenLinks.push({
          from: fromPath,
          to: targetPath,
          anchor: raw.anchor,
          ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
          ...(raw.line !== undefined ? { line: raw.line } : {})
        });
        edges.push({
          from: fromPath,
          to: targetPath,
          anchor: raw.anchor,
          kind: "broken",
          ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
          ...(raw.line !== undefined ? { line: raw.line } : {})
        });
        continue;
      }

      // Valid internal link to a known page node
      edges.push({
        from: fromPath,
        to: targetPath,
        anchor: raw.anchor,
        kind: "internal",
        ...(raw.sourceFile ? { sourceFile: raw.sourceFile } : {}),
        ...(raw.line !== undefined ? { line: raw.line } : {})
      });
      outboundByNode.set(fromPath, (outboundByNode.get(fromPath) ?? 0) + 1);
      if (targetPath !== fromPath) {
        inboundByNode.set(targetPath, (inboundByNode.get(targetPath) ?? 0) + 1);
        const adj = adjacency.get(fromPath) ?? new Set<string>();
        adj.add(targetPath);
        adjacency.set(fromPath, adj);
      }
      recordAnchorStat(anchorBuckets, targetPath, raw.anchor);
    }
  }

  // 5. BFS from homePath to compute depthFromHome
  const depthMap = new Map<string, number>();
  if (knownPagePaths.has(homePath)) {
    const queue: string[] = [homePath];
    depthMap.set(homePath, 0);
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++]!;
      const currDepth = depthMap.get(current)!;
      const neighbors = adjacency.get(current);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (!depthMap.has(next)) {
          depthMap.set(next, currDepth + 1);
          queue.push(next);
        }
      }
    }
  } else if (knownPagePaths.size > 0) {
    notes.push(`Configured homePath '${homePath}' was not present among discovered pages; depthFromHome could not be computed from home.`);
  }

  // 6. Build nodes, orphanPages, deepPages, anchorDistribution
  const nodes: CrawlGraphNode[] = [];
  const orphanPages: string[] = [];
  const deepPages: Array<{ path: string; depth: number }> = [];

  const sortedPaths = [...nodeMap.keys()].sort((a, b) => a.localeCompare(b));
  for (const pathKey of sortedPaths) {
    const draft = nodeMap.get(pathKey)!;
    const inboundCount = inboundByNode.get(pathKey) ?? 0;
    const outboundCount = outboundByNode.get(pathKey) ?? 0;
    const depthFromHome = depthMap.has(pathKey) ? depthMap.get(pathKey)! : null;
    const isOrphan = !draft.isDynamicPattern && pathKey !== homePath && inboundCount === 0;

    if (isOrphan) orphanPages.push(pathKey);
    if (depthFromHome !== null && depthFromHome > maxDepth) {
      deepPages.push({ path: pathKey, depth: depthFromHome });
    }

    nodes.push({
      path: pathKey,
      ...(draft.sourceFile ? { sourceFile: draft.sourceFile } : {}),
      ...(draft.title ? { title: draft.title } : {}),
      inboundCount,
      outboundCount,
      depthFromHome,
      isOrphan
    });
  }

  deepPages.sort((a, b) => b.depth - a.depth || a.path.localeCompare(b.path));

  const anchorDistribution: CrawlGraphSnapshot["anchorDistribution"] = [...anchorBuckets.entries()]
    .map(([target, bucket]) => ({
      target,
      totalLinks: bucket.total,
      uniqueAnchors: bucket.unique.size,
      genericRatio: bucket.total > 0 ? Number((bucket.genericCount / bucket.total).toFixed(3)) : 0
    }))
    .sort((a, b) => b.totalLinks - a.totalLinks || a.target.localeCompare(b.target));

  const snapshot: CrawlGraphSnapshot = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: nowIso(),
    ...(siteRoot ? { siteRoot } : {}),
    homePath,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    orphanPages,
    brokenLinks,
    nonCrawlableLinks,
    deepPages,
    anchorDistribution,
    nodes,
    edges
  };

  let snapshotPath: string | undefined;
  if (saveSnapshot) {
    snapshotPath = seoPath(seoDir, "snapshots", "crawl-graph.json");
    await writeJsonGuarded(context, snapshotPath, snapshot);
  }

  const summary = `Checked internal link graph (${nodes.length} page(s), ${edges.length} link(s)): orphans=${orphanPages.length}, broken=${brokenLinks.length}, deep(>${maxDepth})=${deepPages.length}, nonCrawlable=${nonCrawlableLinks.length}, redirected=${redirectedInternalLinks.length}.`;

  const artifactRef = await createRetainedJsonArtifact(
    context,
    { ...snapshot, redirectedInternalLinks, notes },
    summary
  );

  // Build UiBlockDocument presentation
  const sections: UiBlockSection[] = [
    {
      type: "metrics",
      title: "Internal Link Graph",
      items: [
        { label: "Pages", value: String(nodes.length) },
        { label: "Link Edges", value: String(edges.length) },
        { label: "Orphan Pages", value: String(orphanPages.length), deltaTone: orphanPages.length > 0 ? "warn" : "ok" },
        { label: "Broken Links", value: String(brokenLinks.length), deltaTone: brokenLinks.length > 0 ? "bad" : "ok" },
        { label: `Deep (>${maxDepth})`, value: String(deepPages.length), deltaTone: deepPages.length > 0 ? "warn" : "ok" },
        { label: "Non-Crawlable", value: String(nonCrawlableLinks.length), deltaTone: nonCrawlableLinks.length > 0 ? "warn" : "ok" }
      ]
    }
  ];

  // Top internal link flow diagram (up to 16 nodes, 24 edges) when edges exist
  const diagram = buildLinkFlowDiagram(nodes, edges, homePath);
  if (diagram) {
    sections.push(diagram);
  }

  const issueRows = buildIssueRows(orphanPages, brokenLinks, deepPages, nonCrawlableLinks, redirectedInternalLinks, maxDepth);
  if (issueRows.length > 0) {
    sections.push({
      type: "table",
      title: "Link Hygiene Issues",
      searchable: true,
      sortable: true,
      columns: [
        { key: "severity", label: "Severity" },
        { key: "category", label: "Issue" },
        { key: "source", label: "Page / Source" },
        { key: "target", label: "Target / Detail" },
        { key: "location", label: "Location" }
      ],
      rows: issueRows.slice(0, 200)
    });
  } else {
    sections.push({
      type: "callout",
      tone: nodes.length > 0 ? "ok" : "info",
      title: nodes.length > 0 ? "Link Graph Healthy" : "No Pages Discovered",
      body:
        nodes.length > 0
          ? `All ${nodes.length} discovered page(s) have healthy internal linking within maxDepth=${maxDepth}, with zero broken or non-crawlable links.`
          : "No workspace pages or articles were discovered. Supply 'paths', 'siteRoot', or 'pages[]' to analyze a specific route set."
    });
  }

  const actions: UiBlockAction[] = [
    ...(snapshotPath ? [{ kind: "open_file" as const, label: "Open crawl-graph.json", path: snapshotPath }] : []),
    {
      kind: "prefill_prompt",
      label: "Suggest Internal Links",
      prompt:
        "Run PluginCoTreeSeoPlanKeywords with action='suggest_internal_links' to add contextual links to orphan and deep pages."
    }
  ];

  const presentation = buildPresentation({
    title: "Internal Link Graph Audit",
    summary,
    badgeLabel:
      brokenLinks.length > 0
        ? `${brokenLinks.length} broken`
        : orphanPages.length > 0
          ? `${orphanPages.length} orphans`
          : "Healthy",
    badgeTone: brokenLinks.length > 0 ? "bad" : orphanPages.length > 0 || deepPages.length > 0 ? "warn" : "ok",
    sections,
    actions
  });

  return okResult(
    {
      ...snapshot,
      maxDepth,
      scannedWorkspaceFiles,
      scannedArticles,
      redirectedInternalLinks,
      notes,
      ...(snapshotPath ? { snapshotPath } : {}),
      ...(artifactRef ? { artifactRef } : {})
    } as unknown as JsonObject,
    summary,
    {
      ...(artifactRef ? { artifacts: [artifactRef] } : {}),
      ...(presentation ? { presentation } : {})
    }
  );
}

async function collectWorkspaceFiles(
  context: PluginToolContext,
  explicitPaths: string[] | undefined,
  siteRoot: string | undefined,
  maxFiles: number,
  skippedOutOfScope: Set<string>
): Promise<string[]> {
  const results = new Set<string>();
  const defaultDirs = ["app", "pages", "src", "content", "docs", "public", "static"];
  const roots = explicitPaths?.length
    ? explicitPaths.map((p) => assertSafeRelativePath(p, "paths[]"))
    : siteRoot
      ? defaultDirs.map((dir) => `${siteRoot}/${dir}`)
      : defaultDirs;

  // Include root index.html when using defaults
  if (!explicitPaths?.length) {
    const rootDir = siteRoot ?? ".";
    const rootEntries = await listEntriesIfAccessible(context, rootDir, skippedOutOfScope, {
      recursive: false,
      maxEntries: 60
    });
    for (const entry of rootEntries) {
      if (entry.kind === "file" && /(?:^|\/)index\.html?$/i.test(entry.path)) {
        results.add(entry.path);
      }
    }
  }

  for (const target of roots) {
    context.signal.throwIfAborted();
    if (results.size >= maxFiles) break;
    if (SCANNABLE_FILE_EXT.test(target)) {
      results.add(target);
      continue;
    }
    const entries = await listEntriesIfAccessible(context, target, skippedOutOfScope, {
      recursive: true,
      maxEntries: 300
    });
    for (const entry of entries) {
      if (results.size >= maxFiles) break;
      if (entry.kind !== "file") continue;
      if (/(?:^|\/)(?:node_modules|\.next|\.nuxt|dist|build|coverage|\.git|\.seo)(?:\/|$)/.test(entry.path)) {
        continue;
      }
      if (SCANNABLE_FILE_EXT.test(entry.path)) {
        results.add(entry.path);
      }
    }
  }

  return [...results].slice(0, maxFiles);
}

function inferRouteFromFilePath(
  filePath: string,
  siteRoot: string | undefined,
  homePath: string
): { routePath: string; isSharedLayout: boolean } | undefined {
  let rel = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (siteRoot && rel.startsWith(`${siteRoot}/`)) {
    rel = rel.slice(siteRoot.length + 1);
  }

  // Root layout / app shell files contribute navigation links from homePath without creating a synthetic page
  if (
    /^(?:src\/)?app\/layout\.[jt]sx?$/i.test(rel) ||
    /^(?:src\/)?(?:app\.vue|root\.[jt]sx?|pages\/_app\.[jt]sx?)$/i.test(rel)
  ) {
    return { routePath: homePath, isSharedLayout: true };
  }

  // Next.js App Router: app/**/page.(tsx|ts|jsx|js|mdx)
  const appRouterMatch = /^(?:src\/)?app\/(?:(.+)\/)?page\.(?:tsx?|jsx?|mdx?)$/i.exec(rel);
  if (appRouterMatch) {
    const rawSegments = (appRouterMatch[1] ?? "")
      .split("/")
      .filter((seg) => seg && !seg.startsWith("(") && !seg.startsWith("@"));
    return { routePath: normalizeRoutePath(`/${rawSegments.join("/")}`), isSharedLayout: false };
  }

  // SvelteKit: src/routes/**/+page.svelte
  const svelteMatch = /^src\/routes\/(?:(.+)\/)?\+page\.svelte$/i.exec(rel);
  if (svelteMatch) {
    const rawSegments = (svelteMatch[1] ?? "").split("/").filter((seg) => seg && !seg.startsWith("("));
    return { routePath: normalizeRoutePath(`/${rawSegments.join("/")}`), isSharedLayout: false };
  }

  // Pages Router (Next.js / Nuxt / Astro): pages/**/*.(tsx|ts|jsx|js|vue|astro|mdx|md)
  const pagesMatch = /^(?:src\/)?pages\/(.+)\.(?:tsx?|jsx?|vue|astro|mdx?)$/i.exec(rel);
  if (pagesMatch) {
    const sub = pagesMatch[1]!;
    if (/^(?:api\/|_app$|_document$|_error$|404$|500$)/i.test(sub)) return undefined;
    const cleaned = sub.replace(/(?:^|\/)index$/i, "");
    return { routePath: normalizeRoutePath(`/${cleaned}`), isSharedLayout: false };
  }

  // Static HTML under public/ or static/ or root index.html
  if (/^index\.html?$/i.test(rel)) {
    return { routePath: "/", isSharedLayout: false };
  }
  const publicHtmlMatch = /^(?:public|static)\/(.+)\.html?$/i.exec(rel);
  if (publicHtmlMatch) {
    const cleaned = publicHtmlMatch[1]!.replace(/(?:^|\/)index$/i, "");
    return { routePath: normalizeRoutePath(`/${cleaned}`), isSharedLayout: false };
  }

  // Content markdown collections: content/**/*.md(x)
  const contentMatch = /^content\/(.+)\.mdx?$/i.exec(rel);
  if (contentMatch) {
    const cleaned = contentMatch[1]!.replace(/(?:^|\/)(?:index|readme)$/i, "");
    return { routePath: normalizeRoutePath(`/${cleaned}`), isSharedLayout: false };
  }

  // Docs markdown: docs/**/*.md(x)
  const docsMatch = /^docs\/(.+)\.mdx?$/i.exec(rel);
  if (docsMatch) {
    const cleaned = docsMatch[1]!.replace(/(?:^|\/)(?:index|readme)$/i, "");
    return { routePath: normalizeRoutePath(cleaned ? `/docs/${cleaned}` : "/docs"), isSharedLayout: false };
  }

  return undefined;
}

function extractDocumentTitle(content: string, filePath: string): string | undefined {
  if (MARKDOWN_EXT.test(filePath)) {
    const fmTitle = /^title:\s*["']?([^"'\n]+)["']?/m.exec(content);
    if (fmTitle?.[1]) return fmTitle[1].trim();
    const h1 = /^#\s+(.+)$/m.exec(content);
    if (h1?.[1]) return h1[1].trim();
    return undefined;
  }
  if (HTML_EXT.test(filePath)) {
    return analyzeHtmlDocument(content).title;
  }
  const metaTitle = /\btitle\s*:\s*["']([^"'\n]{2,120})["']/.exec(content);
  if (metaTitle?.[1]) return metaTitle[1].trim();
  const h1Tag = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(content);
  if (h1Tag?.[1]) {
    const stripped = stripHtmlTags(h1Tag[1]);
    if (stripped) return stripped;
  }
  return undefined;
}

function extractLinksFromContent(content: string, filePath: string, primaryOrigin?: string): RawExtractedLink[] {
  if (MARKDOWN_EXT.test(filePath)) {
    return [
      ...extractLinksFromMarkdown(content, filePath),
      ...extractLinksFromHtml(content, filePath, primaryOrigin)
    ];
  }
  if (HTML_EXT.test(filePath)) {
    return extractLinksFromHtml(content, filePath, primaryOrigin);
  }
  return extractLinksFromJsxOrTemplate(content, filePath);
}

function extractLinksFromHtml(html: string, sourceFile: string | undefined, primaryOrigin?: string): RawExtractedLink[] {
  // Use analyzeHtmlDocument to validate anchor extraction and supplement with line numbers.
  const analyzed = analyzeHtmlDocument(html, primaryOrigin);
  const withLines: RawExtractedLink[] = [];
  const regex = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = regex.exec(html)) !== null) {
    const parsed = analyzed.links[idx++];
    const href = parsed ? parsed.href : extractAttrValue(match[1] ?? "", "href") ?? "";
    const anchor = parsed ? parsed.text : stripHtmlTags(match[2] ?? "");
    withLines.push({
      href,
      anchor,
      ...(sourceFile ? { sourceFile } : {}),
      line: lineNumberAt(html, match.index)
    });
  }
  return withLines;
}

function extractLinksFromJsxOrTemplate(content: string, sourceFile: string): RawExtractedLink[] {
  const results: RawExtractedLink[] = [];
  // Match <a>, <Link>, <NavLink>, <NuxtLink>, <RouterLink>, <router-link>
  const tagRegex = /<(a|Link|NavLink|NuxtLink|RouterLink|router-link)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(content)) !== null) {
    const rawAttrs = match[2] ?? "";
    const inner = match[3] ?? "";
    const href = extractStaticLinkAttr(rawAttrs);
    if (href === undefined) continue;
    const anchor = stripHtmlTags(inner.replace(/\{[^}]*\}/g, " ")).trim();
    results.push({
      href,
      anchor,
      sourceFile,
      line: lineNumberAt(content, match.index)
    });
  }
  return results;
}

function extractStaticLinkAttr(rawAttrs: string): string | undefined {
  // Match href="...", href='...', href={"..."}, href={'...'}, to="...", to='...', to={"..."}, to={'...'}
  const literalRegex = /\b(?:href|to)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*"([^"]*)"\s*\}|\{\s*'([^']*)'\s*\})/i;
  const match = literalRegex.exec(rawAttrs);
  if (match) {
    return (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").trim();
  }
  // If dynamic expression (e.g. href={url} or :to="route"), skip rather than reporting false positive.
  if (/\b(?:href|to)\s*=\s*\{/.test(rawAttrs) || /:to\s*=/.test(rawAttrs)) {
    return undefined;
  }
  // If bare <a> with no href at all, treat as empty non-crawlable link.
  return "";
}

function extractAttrValue(rawAttrs: string, attrName: string): string | undefined {
  const regex = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const match = regex.exec(rawAttrs);
  return match ? (match[1] ?? match[2] ?? match[3] ?? "").trim() : undefined;
}

function extractLinksFromMarkdown(markdown: string, sourceFile: string | undefined): RawExtractedLink[] {
  // Replace fenced code blocks with equal newline counts so line numbers remain accurate!
  const masked = markdown.replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, " "));
  const results: RawExtractedLink[] = [];
  const mdLinkRegex = /(?<!!)\[([^\]]*)\]\(([^)\n]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = mdLinkRegex.exec(masked)) !== null) {
    const anchor = (match[1] ?? "").trim();
    const rawTarget = (match[2] ?? "").trim();
    // Strip optional Markdown title: [text](url "title")
    const href = rawTarget.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "").replace(/^<|>$/g, "").trim();
    results.push({
      href,
      anchor,
      ...(sourceFile ? { sourceFile } : {}),
      line: lineNumberAt(masked, match.index)
    });
  }
  return results;
}

function classifyHref(
  rawHref: string,
  fromPath: string,
  primaryOrigin?: string
): { kind: "internal"; target: string } | { kind: "external"; target: string } | { kind: "non_crawlable" } | { kind: "skip" } {
  const href = rawHref.trim();
  if (!href || href === "#" || /^javascript:/i.test(href)) {
    return { kind: "non_crawlable" };
  }
  if (href.startsWith("#")) {
    return { kind: "skip" };
  }
  if (/^(?:mailto:|tel:|sms:|data:|blob:)/i.test(href)) {
    return { kind: "skip" };
  }
  if (href.startsWith("//")) {
    return { kind: "external", target: `https:${href}` };
  }
  if (/^https?:\/\//i.test(href)) {
    try {
      const parsed = new URL(href);
      if (primaryOrigin && parsed.origin.toLowerCase() === primaryOrigin.toLowerCase()) {
        return { kind: "internal", target: normalizeRoutePath(parsed.pathname) };
      }
      return { kind: "external", target: parsed.toString() };
    } catch {
      return { kind: "non_crawlable" };
    }
  }
  if (href.startsWith("/")) {
    return { kind: "internal", target: normalizeRoutePath(href) };
  }
  // Relative path resolution against fromPath
  try {
    const base = `https://local.invalid${fromPath.startsWith("/") ? fromPath : `/${fromPath}`}`;
    const resolved = new URL(href, base);
    return { kind: "internal", target: normalizeRoutePath(resolved.pathname) };
  } catch {
    return { kind: "non_crawlable" };
  }
}

function normalizeRoutePath(raw: string): string {
  const withoutHashOrQuery = raw.trim().replace(/[?#].*$/, "");
  const withSlash = withoutHashOrQuery.startsWith("/") ? withoutHashOrQuery : `/${withoutHashOrQuery}`;
  const collapsed = withSlash.replace(/\/{2,}/g, "/").replace(/\/index\.html?$/i, "");
  if (!collapsed || collapsed === "/") return "/";
  return collapsed.replace(/\/+$/, "") || "/";
}

function extractPathFromCanonical(urlOrPath: string | undefined): string | undefined {
  if (!urlOrPath) return undefined;
  const trimmed = urlOrPath.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return normalizeRoutePath(trimmed);
  }
  try {
    return normalizeRoutePath(new URL(trimmed).pathname);
  } catch {
    return undefined;
  }
}

function extractInternalTargetPath(target: string, primaryOrigin?: string): string | undefined {
  const trimmed = target.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return normalizeRoutePath(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    if (primaryOrigin && parsed.origin.toLowerCase() === primaryOrigin.toLowerCase()) {
      return normalizeRoutePath(parsed.pathname);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isDynamicRoutePath(pathKey: string): boolean {
  return pathKey.includes("[") || pathKey.includes(":") || pathKey.includes("${") || pathKey.includes("{");
}

function recordAnchorStat(
  buckets: Map<string, { total: number; unique: Set<string>; genericCount: number }>,
  target: string,
  anchor: string
): void {
  const entry = buckets.get(target) ?? { total: 0, unique: new Set<string>(), genericCount: 0 };
  entry.total += 1;
  const normAnchor = anchor.trim().toLowerCase().replace(/\s+/g, " ");
  if (normAnchor) entry.unique.add(normAnchor);
  if (!normAnchor || GENERIC_ANCHORS.has(normAnchor)) {
    entry.genericCount += 1;
  }
  buckets.set(target, entry);
}

function buildLinkFlowDiagram(
  nodes: CrawlGraphNode[],
  edges: CrawlGraphEdge[],
  homePath: string
): UiBlockSection | undefined {
  const internalEdges = edges.filter((e) => e.kind === "internal" && e.from !== e.to);
  if (internalEdges.length === 0) return undefined;

  // Deduplicate internal edges by (from, to)
  const uniqueEdges = new Map<string, { from: string; to: string; count: number; sampleAnchor: string }>();
  for (const edge of internalEdges) {
    const key = `${edge.from}=>${edge.to}`;
    const existing = uniqueEdges.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      uniqueEdges.set(key, { from: edge.from, to: edge.to, count: 1, sampleAnchor: edge.anchor });
    }
  }

  // Pick up to 16 most connected nodes, prioritizing homePath and shallowest/most-linked pages
  const rankedNodes = [...nodes].sort((a, b) => {
    if (a.path === homePath) return -1;
    if (b.path === homePath) return 1;
    return b.inboundCount + b.outboundCount - (a.inboundCount + a.outboundCount) || a.path.localeCompare(b.path);
  });
  const selectedNodes = rankedNodes.slice(0, 16);
  const idByPath = new Map<string, string>();
  const diagramNodes: UiBlockDiagramNode[] = selectedNodes.map((node, index) => {
    const id = `n${index}`;
    idByPath.set(node.path, id);
    const tone: UiBlockTone = node.path === homePath ? "accent" : node.isOrphan ? "warn" : "info";
    return {
      id,
      label: truncate(node.path, 110),
      subtitle: truncate(`in:${node.inboundCount} out:${node.outboundCount}${node.depthFromHome !== null ? ` d:${node.depthFromHome}` : ""}`, 150),
      ...(node.path === homePath ? { badge: "Home" } : node.isOrphan ? { badge: "Orphan" } : {}),
      tone
    };
  });

  const diagramEdges: UiBlockDiagramEdge[] = [];
  for (const edge of uniqueEdges.values()) {
    if (diagramEdges.length >= 24) break;
    const source = idByPath.get(edge.from);
    const target = idByPath.get(edge.to);
    if (!source || !target) continue;
    diagramEdges.push({
      source,
      target,
      ...(edge.count > 1
        ? { label: `${edge.count} links` }
        : edge.sampleAnchor
          ? { label: truncate(edge.sampleAnchor, 48) }
          : {})
    });
  }

  if (diagramNodes.length === 0 || diagramEdges.length === 0) return undefined;

  return {
    type: "diagram",
    title: "Top Internal Link Flows",
    description: `Showing up to ${diagramNodes.length} key pages and ${diagramEdges.length} internal link paths.`,
    direction: "LR",
    nodes: diagramNodes,
    edges: diagramEdges
  };
}

function buildIssueRows(
  orphanPages: string[],
  brokenLinks: CrawlGraphSnapshot["brokenLinks"],
  deepPages: CrawlGraphSnapshot["deepPages"],
  nonCrawlableLinks: CrawlGraphSnapshot["nonCrawlableLinks"],
  redirectedInternalLinks: RedirectedInternalLink[],
  maxDepth: number
): Array<Record<string, string | number | boolean | null>> {
  const rows: Array<Record<string, string | number | boolean | null>> = [];
  for (const b of brokenLinks) {
    rows.push({
      severity: "HIGH",
      category: "broken_link",
      source: b.from,
      target: `${b.to}${b.anchor ? ` ("${truncate(b.anchor, 40)}")` : ""}`,
      location: b.sourceFile ? `${b.sourceFile}${b.line ? `:${b.line}` : ""}` : "-"
    });
  }
  for (const nc of nonCrawlableLinks) {
    rows.push({
      severity: "MEDIUM",
      category: "non_crawlable_link",
      source: nc.from,
      target: `${nc.href || "(empty)"}${nc.anchor ? ` ("${truncate(nc.anchor, 40)}")` : ""}`,
      location: nc.sourceFile ? `${nc.sourceFile}${nc.line ? `:${nc.line}` : ""}` : "-"
    });
  }
  for (const orphan of orphanPages) {
    rows.push({
      severity: "MEDIUM",
      category: "orphan_page",
      source: orphan,
      target: "0 inbound internal links",
      location: "-"
    });
  }
  for (const deep of deepPages) {
    rows.push({
      severity: "LOW",
      category: "deep_page",
      source: deep.path,
      target: `depth=${deep.depth} (exceeds maxDepth=${maxDepth})`,
      location: "-"
    });
  }
  for (const redir of redirectedInternalLinks) {
    rows.push({
      severity: redir.targetExists === false ? "HIGH" : "ADVISORY",
      category: "redirected_internal_link",
      source: redir.from,
      target: `${redir.to} (${redir.statusCode}${redir.redirectTarget ? ` -> ${redir.redirectTarget}` : ""}${redir.targetExists === false ? ", destination missing" : ""})`,
      location: redir.sourceFile ? `${redir.sourceFile}${redir.line ? `:${redir.line}` : ""}` : "-"
    });
  }
  return rows;
}

function lineNumberAt(text: string, index: number): number {
  return text.slice(0, Math.max(0, index)).split("\n").length;
}

function safeOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function truncate(text: string, maxLength: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxLength - 1))}…`;
}

function buildPresentation(params: {
  title: string;
  summary: string;
  badgeLabel: string;
  badgeTone: UiBlockTone;
  sections: UiBlockSection[];
  actions?: UiBlockAction[];
}): ToolResultPresentation | undefined {
  const safeTitle = truncate(params.title, 160);
  const safeSummary = truncate(params.summary, 280);
  return parseToolResultPresentation({
    kind: "ui_block",
    title: safeTitle,
    summary: safeSummary,
    block: {
      version: 1,
      title: safeTitle,
      badge: { label: truncate(params.badgeLabel, 48), tone: params.badgeTone },
      sections: params.sections.slice(0, 24),
      ...(params.actions?.length ? { actions: params.actions.slice(0, 8) } : {})
    }
  });
}
