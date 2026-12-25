import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderHtmlDocument } from "../lib/htmlDocument.ts";
import { renderJsonLdScript } from "../lib/jsonLd.ts";
import { readPreparedRevisionDates } from "./revisionDates.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const landingRevisedAt = readPreparedRevisionDates({ siteDir }).landing;
const distDir = path.resolve(siteDir, process.env.SITE_OUT_DIR ?? "dist");

function manifestEntryAssets(notFound) {
  const manifestPath = path.join(distDir, ".vite", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const entry = manifest["index.html"];
  if (!entry) {
    throw new Error("Missing index.html in Vite manifest");
  }
  const preload = new Set();
  if (!notFound) {
    for (const key of ["index.html", ...(entry.imports ?? [])]) {
      for (const dynamicKey of manifest[key]?.dynamicImports ?? []) {
        if (!dynamicKey.startsWith("app/routes/")) continue;
        const file = manifest[dynamicKey]?.file;
        if (typeof file === "string" && file !== entry.file) preload.add(file);
      }
    }
  }
  const css = (entry.css ?? []).map((file) => `/${file}`);
  return {
    entryScript: `/${entry.file}`,
    preloadScripts: [...preload].map((file) => `/${file}`),
    css,
  };
}

const { renderApp } = await import(path.join(siteDir, ".ssr", "entry-server.js"));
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
  renderHtmlDocument({
    appHtml: home.appHtml,
    notFound: false,
    jsonLd: renderJsonLdScript(landingRevisedAt),
    ...manifestEntryAssets(false),
  }),
);
fs.writeFileSync(
  path.join(distDir, "404.html"),
  renderHtmlDocument({
    appHtml: missing.appHtml,
    notFound: true,
    ...manifestEntryAssets(true),
  }),
);
console.log("Prerendered index.html and 404.html");
