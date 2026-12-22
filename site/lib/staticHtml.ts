import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HtmlDocuments } from "./routeManifest.ts";

const DEFAULT_FILES = {
  "index.html": fileURLToPath(new URL("../dist/index.html", import.meta.url)),
  "404.html": fileURLToPath(new URL("../dist/404.html", import.meta.url)),
};
const cache = new Map<string, string>();

export function readBuiltHtml(name: keyof typeof DEFAULT_FILES, distDir?: string) {
  const resolved = distDir === undefined ? DEFAULT_FILES[name] : path.join(distDir, name);
  const cached = cache.get(resolved);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const html = readFileSync(resolved, "utf8");
    cache.set(resolved, html);
    return html;
  } catch {
    return null;
  }
}

export function builtHtmlDocuments(distDir?: string): HtmlDocuments {
  return {
    index: () => readBuiltHtml("index.html", distDir),
    notFound: () => readBuiltHtml("404.html", distDir),
  };
}

export function resetBuiltHtmlCache() {
  cache.clear();
}
