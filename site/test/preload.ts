import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readRevisionManifest } from "../lib/contentRevision.ts";
import { sha256 } from "../lib/contentRevisionCheck.ts";

const siteDir = fileURLToPath(new URL("..", import.meta.url));

function hasValidBuild() {
  const indexPath = path.join(siteDir, "dist", "index.html");
  const notFoundPath = path.join(siteDir, "dist", "404.html");
  const viteManifestPath = path.join(siteDir, "dist", ".vite", "manifest.json");
  const revisionManifestPath = path.join(siteDir, ".generated", "content-revision.json");
  if (
    !fs.existsSync(indexPath) ||
    !fs.existsSync(notFoundPath) ||
    !fs.existsSync(viteManifestPath) ||
    !fs.existsSync(revisionManifestPath)
  ) {
    return false;
  }
  try {
    const manifest = readRevisionManifest(
      JSON.parse(fs.readFileSync(revisionManifestPath, "utf8")),
    );
    return manifest.landingHtml.hash === sha256(fs.readFileSync(indexPath));
  } catch {
    return false;
  }
}

if (!hasValidBuild()) {
  const result = spawnSync(process.execPath, ["run", "build"], {
    cwd: siteDir,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    throw new Error("Site test preload failed to build dist/ and .generated/");
  }
}
