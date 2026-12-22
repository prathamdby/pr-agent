import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STATIC_EMITTED_ROUTES } from "../lib/routeManifest.ts";
import { readPreparedRevisionDates } from "./revisionDates.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));

function resolveContainedTarget(distDir, relPath) {
  const resolvedDist = path.resolve(distDir);
  const target = path.resolve(resolvedDist, relPath);
  if (!target.startsWith(`${resolvedDist}${path.sep}`)) {
    throw new Error(`Static emission path escapes output directory: ${relPath}`);
  }
  return target;
}

export async function emitStaticDocuments(
  distDir = path.resolve(siteDir, process.env.SITE_OUT_DIR ?? "dist"),
  revisionDates = readPreparedRevisionDates({ siteDir }),
) {
  const seen = new Set();
  const emitted = [];
  for (const route of STATIC_EMITTED_ROUTES) {
    const relPath = route.staticEmission.relativePath;
    if (seen.has(relPath)) {
      throw new Error(`Duplicate static emission target: ${relPath}`);
    }
    seen.add(relPath);
    const target = resolveContainedTarget(distDir, relPath);
    const body = await route.staticEmission.render(revisionDates);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    emitted.push(relPath);
  }
  return emitted;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const emitted = await emitStaticDocuments();
  console.log(`Emitted ${emitted.length} static machine-readable files`);
}
