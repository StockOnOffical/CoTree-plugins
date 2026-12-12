import type { JsonValue } from "./types.js";

export type ParsedJsonLdBlock = {
  index: number;
  valid: boolean;
  types: string[];
  parsed?: JsonValue;
  error?: string;
  rawPreview: string;
};

export type ParsedImageInfo = {
  src: string;
  alt?: string;
  hasAlt: boolean;
  width?: string;
  height?: string;
};

export type ParsedLinkInfo = {
  href: string;
  text: string;
  rel?: string;
  isInternal: boolean;
  isEmpty: boolean;
  hasCrawlTrapParams: boolean;
};

export type ParsedHreflang = {
  hreflang: string;
  href: string;
};

export type AnalyzedHtmlDocument = {
  lang?: string;
  title?: string;
  titleCount: number;
  metaDescription?: string;
  metaDescriptionCount: number;
  metaRobots: string[];
  canonicals: string[];
  hreflangs: ParsedHreflang[];
  openGraph: Record<string, string>;
  twitterCard: Record<string, string>;
  headings: {
    h1: string[];
    h2: string[];
    h3: string[];
    h4: string[];
    h5: string[];
    h6: string[];
    sequence: Array<{ level: number; text: string }>;
  };
  jsonLdBlocks: ParsedJsonLdBlock[];
  images: ParsedImageInfo[];
  links: ParsedLinkInfo[];
  visibleText: string;
  wordCount: number;
  hasSpaEmptyRoot: boolean;
};

export type CsrHydrationGap = {
  comparedWithRawHtml: boolean;
  rawWordCount: number;
  renderedWordCount: number;
  wordCountDelta: number;
  rawToRenderedWordRatio: number;
  rawHasH1: boolean;
  renderedHasH1: boolean;
  h1InjectedByClient: boolean;
  rawHasTitle: boolean;
  renderedHasTitle: boolean;
  titleChangedByClient: boolean;
  rawHasCanonical: boolean;
  renderedHasCanonical: boolean;
  canonicalInjectedByClient: boolean;
  rawJsonLdCount: number;
  renderedJsonLdCount: number;
  jsonLdInjectedByClient: boolean;
  csrOnlyDetected: boolean;
  diagnosis: string;
};

export type RobotsTxtRuleGroup = {
  userAgents: string[];
  disallow: string[];
  allow: string[];
};

export type ParsedRobotsTxt = {
  groups: RobotsTxtRuleGroup[];
  sitemaps: string[];
  blocksAllForWildcard: boolean;
};

export type ParsedSitemap = {
  kind: "urlset" | "sitemapindex" | "invalid";
  urls: Array<{ loc: string; lastmod?: string }>;
  childSitemaps: string[];
  error?: string;
};

const CRAWL_TRAP_PARAM_REGEX = /[?&](?:sort|order|filter|facet|page|utm_|fbclid|gclid|sessionid|sid)=/i;

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

export function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

export function countContentWords(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return 0;
  const cjkChars = cleaned.match(/[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g)?.length ?? 0;
  const nonCjk = cleaned.replace(/[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g, " ");
  const latinWords = nonCjk.match(/[A-Za-z0-9]+(?:['’_-][A-Za-z0-9]+)*/g)?.length ?? 0;
  return cjkChars + latinWords;
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(rawAttrs)) !== null) {
    const key = match[1]!.toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

function extractJsonLdTypes(node: unknown, target: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) extractJsonLdTypes(item, target);
    return;
  }
  const obj = node as Record<string, unknown>;
  const typeField = obj["@type"];
  if (typeof typeField === "string") target.add(typeField);
  else if (Array.isArray(typeField)) {
    for (const item of typeField) {
      if (typeof item === "string") target.add(item);
    }
  }
  if (Array.isArray(obj["@graph"])) {
    extractJsonLdTypes(obj["@graph"], target);
  }
}

export function analyzeHtmlDocument(html: string, pageUrl?: string): AnalyzedHtmlDocument {
  const htmlTagMatch = /<html\b([^>]*)>/i.exec(html);
  const htmlAttrs = htmlTagMatch ? parseAttributes(htmlTagMatch[1] ?? "") : {};
  const lang = htmlAttrs.lang?.trim() || undefined;

  const titles: string[] = [];
  for (const match of html.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/gi)) {
    const text = decodeHtmlEntities((match[1] ?? "").replace(/\s+/g, " ").trim());
    titles.push(text);
  }

  const descriptions: string[] = [];
  const metaRobots: string[] = [];
  const openGraph: Record<string, string> = {};
  const twitterCard: Record<string, string> = {};
  for (const match of html.matchAll(/<meta\b([^>]*)\/?>/gi)) {
    const attrs = parseAttributes(match[1] ?? "");
    const name = attrs.name?.toLowerCase();
    const property = attrs.property?.toLowerCase();
    const content = attrs.content?.trim() ?? "";
    if (name === "description" && content) descriptions.push(content);
    if ((name === "robots" || name === "googlebot" || name === "baiduspider") && content) {
      metaRobots.push(`${name}:${content}`);
    }
    if (property?.startsWith("og:") && content) {
      openGraph[property] = content;
    }
    if ((name?.startsWith("twitter:") || property?.startsWith("twitter:")) && content) {
      twitterCard[(name ?? property)!] = content;
    }
  }

  const canonicals: string[] = [];
  const hreflangs: ParsedHreflang[] = [];
  for (const match of html.matchAll(/<link\b([^>]*)\/?>/gi)) {
    const attrs = parseAttributes(match[1] ?? "");
    const relTokens = (attrs.rel ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (relTokens.includes("canonical") && attrs.href) {
      canonicals.push(attrs.href.trim());
    }
    if (relTokens.includes("alternate") && attrs.hreflang && attrs.href) {
      hreflangs.push({ hreflang: attrs.hreflang.trim(), href: attrs.href.trim() });
    }
  }

  const headings: AnalyzedHtmlDocument["headings"] = {
    h1: [],
    h2: [],
    h3: [],
    h4: [],
    h5: [],
    h6: [],
    sequence: []
  };
  for (const match of html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const level = Number.parseInt(match[1]!, 10);
    const text = stripHtmlTags(match[2] ?? "");
    const bucket = `h${level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
    headings[bucket].push(text);
    headings.sequence.push({ level, text });
  }

  const jsonLdBlocks: ParsedJsonLdBlock[] = [];
  let ldIndex = 0;
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = parseAttributes(match[1] ?? "");
    if (attrs.type?.toLowerCase() !== "application/ld+json") continue;
    const raw = (match[2] ?? "").trim();
    const preview = raw.slice(0, 180);
    try {
      const parsed = JSON.parse(raw) as JsonValue;
      const types = new Set<string>();
      extractJsonLdTypes(parsed, types);
      jsonLdBlocks.push({
        index: ldIndex++,
        valid: true,
        types: [...types],
        parsed,
        rawPreview: preview
      });
    } catch (error) {
      jsonLdBlocks.push({
        index: ldIndex++,
        valid: false,
        types: [],
        error: error instanceof Error ? error.message : String(error),
        rawPreview: preview
      });
    }
  }

  const images: ParsedImageInfo[] = [];
  for (const match of html.matchAll(/<img\b([^>]*)\/?>/gi)) {
    const attrs = parseAttributes(match[1] ?? "");
    const hasAltAttr = Object.prototype.hasOwnProperty.call(attrs, "alt");
    const alt = hasAltAttr ? attrs.alt : undefined;
    images.push({
      src: attrs.src ?? "",
      ...(alt !== undefined ? { alt } : {}),
      hasAlt: hasAltAttr && (alt ?? "").trim().length > 0,
      ...(attrs.width ? { width: attrs.width } : {}),
      ...(attrs.height ? { height: attrs.height } : {})
    });
  }

  let baseOrigin: string | undefined;
  if (pageUrl) {
    try {
      baseOrigin = new URL(pageUrl).origin;
    } catch {
      baseOrigin = undefined;
    }
  }

  const links: ParsedLinkInfo[] = [];
  for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = parseAttributes(match[1] ?? "");
    const href = (attrs.href ?? "").trim();
    const text = stripHtmlTags(match[2] ?? "");
    const isEmpty = !href || href === "#" || href.toLowerCase().startsWith("javascript:");
    let isInternal = false;
    if (!isEmpty) {
      if (href.startsWith("/") && !href.startsWith("//")) {
        isInternal = true;
      } else if (baseOrigin) {
        try {
          isInternal = new URL(href, baseOrigin).origin === baseOrigin;
        } catch {
          isInternal = false;
        }
      }
    }
    links.push({
      href,
      text,
      ...(attrs.rel ? { rel: attrs.rel } : {}),
      isInternal,
      isEmpty,
      hasCrawlTrapParams: CRAWL_TRAP_PARAM_REGEX.test(href)
    });
  }

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const bodyHtml = bodyMatch ? bodyMatch[1] ?? "" : html;
  const visibleText = stripHtmlTags(bodyHtml);
  const wordCount = countContentWords(visibleText);
  const hasSpaEmptyRoot =
    /<div\b[^>]*\bid\s*=\s*["'](?:root|app|__next|__nuxt)["'][^>]*>\s*<\/div>/i.test(bodyHtml) && wordCount < 30;

  return {
    ...(lang ? { lang } : {}),
    ...(titles[0] !== undefined ? { title: titles[0] } : {}),
    titleCount: titles.length,
    ...(descriptions[0] !== undefined ? { metaDescription: descriptions[0] } : {}),
    metaDescriptionCount: descriptions.length,
    metaRobots,
    canonicals,
    hreflangs,
    openGraph,
    twitterCard,
    headings,
    jsonLdBlocks,
    images,
    links,
    visibleText,
    wordCount,
    hasSpaEmptyRoot
  };
}

export function compareRawVsRendered(rawDoc: AnalyzedHtmlDocument, renderedDoc: AnalyzedHtmlDocument): CsrHydrationGap {
  const rawWordCount = rawDoc.wordCount;
  const renderedWordCount = renderedDoc.wordCount;
  const wordCountDelta = renderedWordCount - rawWordCount;
  const rawToRenderedWordRatio =
    renderedWordCount === 0 ? 1 : Number((rawWordCount / renderedWordCount).toFixed(3));
  const rawHasH1 = rawDoc.headings.h1.some((h) => h.trim().length > 0);
  const renderedHasH1 = renderedDoc.headings.h1.some((h) => h.trim().length > 0);
  const h1InjectedByClient = !rawHasH1 && renderedHasH1;
  const rawHasTitle = Boolean(rawDoc.title?.trim());
  const renderedHasTitle = Boolean(renderedDoc.title?.trim());
  const titleChangedByClient = (rawDoc.title?.trim() ?? "") !== (renderedDoc.title?.trim() ?? "");
  const rawHasCanonical = rawDoc.canonicals.length > 0;
  const renderedHasCanonical = renderedDoc.canonicals.length > 0;
  const canonicalInjectedByClient = !rawHasCanonical && renderedHasCanonical;
  const rawJsonLdCount = rawDoc.jsonLdBlocks.filter((b) => b.valid).length;
  const renderedJsonLdCount = renderedDoc.jsonLdBlocks.filter((b) => b.valid).length;
  const jsonLdInjectedByClient = rawJsonLdCount === 0 && renderedJsonLdCount > 0;

  const csrOnlyDetected =
    rawDoc.hasSpaEmptyRoot ||
    (renderedWordCount >= 60 && rawToRenderedWordRatio < 0.35) ||
    (h1InjectedByClient && rawWordCount < 30);

  let diagnosis = "SSR/static HTML delivers the main content consistently with rendered DOM.";
  if (csrOnlyDetected) {
    diagnosis =
      "CSR-only rendering gap detected: raw initial HTML lacks substantive content or H1 while client JS renders it after hydration. Crawlers without full JS execution and social link previews may see empty/incomplete content.";
  } else if (canonicalInjectedByClient || jsonLdInjectedByClient || titleChangedByClient) {
    diagnosis =
      "Partial client-side metadata mutation detected: initial HTML and hydrated DOM diverge on title, canonical, or JSON-LD.";
  }

  return {
    comparedWithRawHtml: true,
    rawWordCount,
    renderedWordCount,
    wordCountDelta,
    rawToRenderedWordRatio,
    rawHasH1,
    renderedHasH1,
    h1InjectedByClient,
    rawHasTitle,
    renderedHasTitle,
    titleChangedByClient,
    rawHasCanonical,
    renderedHasCanonical,
    canonicalInjectedByClient,
    rawJsonLdCount,
    renderedJsonLdCount,
    jsonLdInjectedByClient,
    csrOnlyDetected,
    diagnosis
  };
}

export function parseRobotsTxt(content: string): ParsedRobotsTxt {
  const groups: RobotsTxtRuleGroup[] = [];
  const sitemaps: string[] = [];
  let current: RobotsTxtRuleGroup | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) {
      current = undefined;
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const directive = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (directive === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (directive === "user-agent") {
      if (!current || current.disallow.length > 0 || current.allow.length > 0) {
        current = { userAgents: [], disallow: [], allow: [] };
        groups.push(current);
      }
      if (value) current.userAgents.push(value.toLowerCase());
      continue;
    }
    if (!current) continue;
    if (directive === "disallow" && value) current.disallow.push(value);
    if (directive === "allow" && value) current.allow.push(value);
  }

  const blocksAllForWildcard = groups.some(
    (group) =>
      group.userAgents.includes("*") &&
      group.disallow.some((rule) => rule === "/") &&
      group.allow.length === 0
  );

  return { groups, sitemaps, blocksAllForWildcard };
}

export function isPathBlockedByRobots(robots: ParsedRobotsTxt, urlPath: string, agent = "*"): boolean {
  const normalizedPath = urlPath.startsWith("/") ? urlPath : `/${urlPath}`;
  const matchingGroups = robots.groups.filter(
    (group) => group.userAgents.includes(agent.toLowerCase()) || group.userAgents.includes("*")
  );
  if (matchingGroups.length === 0) return false;

  let bestLength = -1;
  let bestDecision: "allow" | "disallow" = "allow";
  for (const group of matchingGroups) {
    for (const rule of group.disallow) {
      if (robotsPatternMatches(rule, normalizedPath) && rule.length > bestLength) {
        bestLength = rule.length;
        bestDecision = "disallow";
      }
    }
    for (const rule of group.allow) {
      if (robotsPatternMatches(rule, normalizedPath) && rule.length >= bestLength) {
        bestLength = rule.length;
        bestDecision = "allow";
      }
    }
  }
  return bestDecision === "disallow";
}

function robotsPatternMatches(rule: string, targetPath: string): boolean {
  if (!rule) return false;
  const endsWithDollar = rule.endsWith("$");
  const core = endsWithDollar ? rule.slice(0, -1) : rule;
  const escaped = core.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  const regex = new RegExp(`^${escaped}${endsWithDollar ? "$" : ""}`);
  return regex.test(targetPath);
}

export function parseSitemapXml(xml: string): ParsedSitemap {
  const trimmed = xml.trim();
  if (!trimmed) {
    return { kind: "invalid", urls: [], childSitemaps: [], error: "Empty sitemap XML." };
  }
  if (/<sitemapindex\b/i.test(trimmed)) {
    const childSitemaps: string[] = [];
    for (const match of trimmed.matchAll(/<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/gi)) {
      const locMatch = /<loc\b[^>]*>([\s\S]*?)<\/loc>/i.exec(match[1] ?? "");
      if (locMatch?.[1]) childSitemaps.push(decodeHtmlEntities(locMatch[1].trim()));
    }
    return { kind: "sitemapindex", urls: [], childSitemaps };
  }
  if (/<urlset\b/i.test(trimmed)) {
    const urls: Array<{ loc: string; lastmod?: string }> = [];
    for (const match of trimmed.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
      const block = match[1] ?? "";
      const locMatch = /<loc\b[^>]*>([\s\S]*?)<\/loc>/i.exec(block);
      const lastmodMatch = /<lastmod\b[^>]*>([\s\S]*?)<\/lastmod>/i.exec(block);
      if (locMatch?.[1]) {
        urls.push({
          loc: decodeHtmlEntities(locMatch[1].trim()),
          ...(lastmodMatch?.[1] ? { lastmod: decodeHtmlEntities(lastmodMatch[1].trim()) } : {})
        });
      }
    }
    return { kind: "urlset", urls, childSitemaps: [] };
  }
  return {
    kind: "invalid",
    urls: [],
    childSitemaps: [],
    error: "XML document contains neither <urlset> nor <sitemapindex>."
  };
}
