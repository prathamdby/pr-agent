import { seoHead } from "./seo.ts";
import { renderThemeScript } from "./theme.ts";
import { renderWebMcpScript } from "./webMcp.ts";

const ANALYTICS_SCRIPT =
  'window.va=window.va||function(){(window.vaq=window.vaq||[]).push(arguments)};function loadInsights(){var script=document.createElement("script");script.src="/_vercel/insights/script.js";script.defer=!0;document.head.appendChild(script)}if(document.readyState==="complete")loadInsights();else addEventListener("load",loadInsights,{once:!0});';

type SeoHead = ReturnType<typeof seoHead>;
type MetaEntry = SeoHead["meta"][number];
type LinkEntry = SeoHead["links"][number];

export type RenderHtmlDocumentOptions = {
  readonly appHtml: string;
  readonly notFound: boolean;
  readonly entryScript: string;
  readonly preloadScripts: readonly string[];
  readonly css: readonly string[];
  readonly includeAnalytics?: boolean;
  readonly moduleAsync?: boolean;
  readonly jsonLd?: string;
  readonly cspNonce?: string;
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeJsonLdPayload(payload: string): string {
  return payload.replaceAll("<", "\\u003c");
}

function renderSafeJsonLd(jsonLd: string | undefined, nonceAttr: string): string {
  if (jsonLd === undefined || jsonLd.length === 0) {
    return "";
  }
  const trimmed = jsonLd.trim();
  const closingTag = "</script>";
  if (trimmed.startsWith("<script") && trimmed.toLowerCase().endsWith(closingTag)) {
    const openEnd = trimmed.indexOf(">");
    if (openEnd !== -1) {
      const openTag = trimmed.slice(0, openEnd);
      const inner = trimmed.slice(openEnd + 1, trimmed.length - closingTag.length);
      const withNonce =
        nonceAttr.length > 0 && !/\bnonce=/i.test(openTag) ? `${openTag}${nonceAttr}` : openTag;
      return `${withNonce}>${escapeJsonLdPayload(inner)}</script>`;
    }
  }
  return `<script type="application/ld+json"${nonceAttr}>${escapeJsonLdPayload(jsonLd)}</script>`;
}

function attrs(entries: ReadonlyArray<readonly [string, string | undefined]>): string {
  return entries
    .filter((entry): entry is readonly [string, string] => entry[1] !== undefined)
    .map(([key, value]) => ` ${key}="${escapeHtml(value)}"`)
    .join("");
}

function metaTag(entry: MetaEntry): string {
  if ("title" in entry && typeof entry.title === "string") {
    return `<title>${escapeHtml(entry.title)}</title>`;
  }
  const mapped: Array<readonly [string, string | undefined]> = [];
  if ("charSet" in entry) {
    mapped.push(["charset", entry.charSet]);
  }
  for (const [key, value] of Object.entries(entry)) {
    if (key === "charSet" || typeof value !== "string") {
      continue;
    }
    mapped.push([key, value]);
  }
  return `<meta${attrs(mapped)}/>`;
}

function linkTag(entry: LinkEntry): string {
  const mapped: Array<readonly [string, string | undefined]> = [];
  for (const [key, value] of Object.entries(entry)) {
    if (typeof value !== "string") {
      continue;
    }
    mapped.push(
      key === "crossOrigin"
        ? ["crossorigin", value === "anonymous" ? "anonymous" : ""]
        : [key, value],
    );
  }
  return `<link${attrs(mapped)}/>`;
}

export function renderHtmlDocument({
  appHtml,
  notFound,
  entryScript,
  preloadScripts,
  css,
  includeAnalytics = true,
  moduleAsync = true,
  jsonLd,
  cspNonce,
}: RenderHtmlDocumentOptions): string {
  const head = seoHead(notFound, css[0] ?? "");
  const nonceAttr = cspNonce ? ` nonce="${escapeHtml(cspNonce)}"` : "";
  const stylesheetLinks = css
    .map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}"/>`)
    .join("");
  const metaTags = head.meta.map(metaTag).join("");
  const linkTags = head.links
    .filter((link) => link.rel !== "stylesheet")
    .map(linkTag)
    .join("");
  const preloadLinks = preloadScripts
    .map((href) => `<link rel="modulepreload" crossorigin href="${escapeHtml(href)}"/>`)
    .join("");
  const monoPreload = notFound
    ? ""
    : `<link rel="preload" href="/fonts/GeistMono-Variable.woff2" as="font" type="font/woff2" crossorigin="anonymous" fetchpriority="low"/>`;
  const analyticsTag = includeAnalytics ? `<script${nonceAttr}>${ANALYTICS_SCRIPT}</script>` : "";
  const jsonLdTag = renderSafeJsonLd(jsonLd, nonceAttr);
  const entryTag = moduleAsync
    ? `<script type="module" crossorigin async fetchpriority="low" src="${escapeHtml(entryScript)}"></script>`
    : `<script type="module" src="${escapeHtml(entryScript)}"></script>`;
  return `<!doctype html><html lang="en" class="scroll-root"><head>${metaTags}${stylesheetLinks}${linkTags}${monoPreload}<script${nonceAttr}>${renderThemeScript()}</script>${analyticsTag}${jsonLdTag}</head><body><div id="root">${appHtml}</div><script${nonceAttr}>${renderWebMcpScript()}</script>${preloadLinks}${entryTag}</body></html>`;
}
