import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderWebMcpScript } from "../lib/webMcp.ts";
import { renderThemeScript } from "../lib/theme.ts";
import { seoHead } from "../lib/seo.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const distDir = path.join(siteDir, process.env.SITE_OUT_DIR ?? "dist");

const ANALYTICS_SCRIPT =
  'window.va=window.va||function(){(window.vaq=window.vaq||[]).push(arguments)};function loadInsights(){var script=document.createElement("script");script.src="/_vercel/insights/script.js";script.defer=!0;document.head.appendChild(script)}if(document.readyState==="complete")loadInsights();else addEventListener("load",loadInsights,{once:!0});';

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function attrs(entries) {
  return entries
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ` ${key}="${escapeHtml(String(value))}"`)
    .join("");
}

function metaTag(entry) {
  if ("title" in entry) {
    return `<title>${escapeHtml(entry.title)}</title>`;
  }
  const mapped = [];
  if (entry.charSet) mapped.push(["charset", entry.charSet]);
  for (const [key, value] of Object.entries(entry)) {
    if (key === "charSet") continue;
    mapped.push([key, value]);
  }
  return `<meta${attrs(mapped)}/>`;
}

function linkTag(entry) {
  const mapped = Object.entries(entry).map(([key, value]) =>
    key === "crossOrigin"
      ? ["crossorigin", value === "anonymous" ? "anonymous" : ""]
      : [key, value],
  );
  return `<link${attrs(mapped)}/>`;
}

function manifestEntryAssets() {
  const manifestPath = path.join(distDir, ".vite", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const entry = manifest["index.html"];
  if (!entry) {
    throw new Error("Missing index.html in Vite manifest");
  }
  const css = (entry.css ?? []).map((file) => `/${file}`);
  return { entryScript: `/${entry.file}`, css };
}

function renderDocument({ appHtml, notFound, entryScript, css }) {
  const head = seoHead(notFound, css[0] ?? "");
  const stylesheetLinks = css.map((href) => `<link rel="stylesheet" href="${href}"/>`).join("");
  const metaTags = head.meta.map(metaTag).join("");
  const linkTags = head.links
    .filter((link) => link.rel !== "stylesheet")
    .map(linkTag)
    .join("");
  return `<!doctype html><html lang="en" class="scroll-root"><head>${stylesheetLinks}${metaTags}${linkTags}<script>${renderThemeScript()}</script><script>${ANALYTICS_SCRIPT}</script></head><body><div id="root">${appHtml}</div><script>${renderWebMcpScript()}</script><script type="module" crossorigin src="${entryScript}"></script></body></html>`;
}

const { renderApp } = await import(path.join(siteDir, ".ssr", "entry-server.js"));
const { entryScript, css } = manifestEntryAssets();
const home = await renderApp("/");
if (home.notFound) {
  throw new Error("Home route rendered as not found");
}
const missing = await renderApp("/__not-found__");
if (!missing.notFound) {
  throw new Error("Not found route did not report not found");
}
fs.writeFileSync(
  path.join(distDir, "index.html"),
  renderDocument({ appHtml: home.appHtml, notFound: false, entryScript, css }),
);
fs.writeFileSync(
  path.join(distDir, "404.html"),
  renderDocument({ appHtml: missing.appHtml, notFound: true, entryScript, css }),
);
console.log("Prerendered index.html and 404.html");
