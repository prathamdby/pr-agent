import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cache = new Map<string, string>();

export function readBuiltHtml(name: "index.html" | "404.html") {
  const cached = cache.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const candidates = [
    fileURLToPath(new URL(`../dist/${name}`, import.meta.url)),
    path.join(process.cwd(), "dist", name),
    path.join(process.cwd(), "site", "dist", name),
  ];
  for (const candidate of candidates) {
    try {
      const html = readFileSync(candidate, "utf8");
      cache.set(name, html);
      return html;
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        continue;
      }
      throw error;
    }
  }
  return null;
}
