import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HtmlDocuments } from "./routeManifest.ts";

const DEFAULT_DIST_DIR = fileURLToPath(new URL("../dist", import.meta.url));
const cache = new Map<string, string>();

export function readBuiltHtml(name: "index.html" | "404.html", distDir: string = DEFAULT_DIST_DIR) {
  const resolved = path.join(distDir, name);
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

export function builtHtmlDocuments(distDir: string = DEFAULT_DIST_DIR): HtmlDocuments {
  return {
    index: () => readBuiltHtml("index.html", distDir),
    notFound: () => readBuiltHtml("404.html", distDir),
  };
}

export function resetBuiltHtmlCache() {
  cache.clear();
}
