import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cache = new Map<string, string | null>();

export function readBuiltHtml(name: "index.html" | "404.html") {
  if (cache.has(name)) {
    return cache.get(name) ?? null;
  }
  const candidates = [
    fileURLToPath(new URL(`../dist/${name}`, import.meta.url)),
    path.join(process.cwd(), "dist", name),
    path.join(process.cwd(), "site", "dist", name),
  ];
  let html: string | null = null;
  for (const candidate of candidates) {
    try {
      html = readFileSync(candidate, "utf8");
      break;
    } catch {
      continue;
    }
  }
  cache.set(name, html);
  return html;
}
