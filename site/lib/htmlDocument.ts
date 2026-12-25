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
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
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
}: RenderHtmlDocumentOptions): string {
  const head = seoHead(notFound, css[0] ?? "");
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
  const analyticsTag = includeAnalytics ? `<script>${ANALYTICS_SCRIPT}</script>` : "";
  const entryTag = moduleAsync
    ? `<script type="module" crossorigin async fetchpriority="low" src="${escapeHtml(entryScript)}"></script>`
    : `<script type="module" src="${escapeHtml(entryScript)}"></script>`;
  return `<!doctype html><html lang="en" class="scroll-root"><head>${metaTags}${stylesheetLinks}${linkTags}${monoPreload}<script>${renderThemeScript()}</script>${analyticsTag}${jsonLd ?? ""}</head><body><div id="root">${appHtml}</div><script>${renderWebMcpScript()}</script>${preloadLinks}${entryTag}</body></html>`;
}
