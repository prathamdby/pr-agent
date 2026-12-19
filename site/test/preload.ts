import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
if (!fs.existsSync(path.join(siteDir, "dist", "index.html"))) {
  const result = spawnSync(process.execPath, ["run", "build"], {
    cwd: siteDir,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    throw new Error("Site test preload failed to build dist/");
  }
}
