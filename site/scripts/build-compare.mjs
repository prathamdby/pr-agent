import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeBuild } from "./check-budgets.mjs";

const siteDir = fileURLToPath(new URL("..", import.meta.url));
const bun = process.env.BUN_BIN ?? "bun";
const compareDir = path.join(siteDir, "node_modules", ".cache", "site-compare");
const reactDomOut = "node_modules/.cache/site-compare/react-dom";
const reactDomGenerated = "node_modules/.cache/site-compare/react-dom-generated";
const summaryPath = path.join(compareDir, "summary.json");
const sharedBuildNowIso = process.env.SITE_BUILD_NOW_ISO ?? new Date().toISOString();

function build(renderer, outDir, generatedDir) {
  const env = {
    ...process.env,
    SITE_RENDERER: renderer,
    SITE_OUT_DIR: outDir,
    SITE_GENERATED_DIR: generatedDir,
    SITE_BUILD_NOW_ISO: sharedBuildNowIso,
  };
  delete env.SITE_BUDGET_PLANT;
  const result = spawnSync(bun, ["run", "build"], { cwd: siteDir, env, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${renderer} build failed with exit ${result.status}`);
  }
}

function distPath(outDir) {
  return path.isAbsolute(outDir) ? outDir : path.join(siteDir, outDir);
}

function summaryFor(renderer, outDir) {
  const dir = distPath(outDir);
  const report = analyzeBuild(dir);
  const html = {
    home: fs.statSync(path.join(dir, "index.html")).size,
    notFound: fs.statSync(path.join(dir, "404.html")).size,
  };
  const assets = new Set();
  for (const key of ["coldEntryJs", "routeStartupJs", "firstViewCss"]) {
    for (const asset of report[key].assets) assets.add(asset.file);
  }
  return {
    renderer,
    outDir,
    coldEntryJs: report.coldEntryJs.bytes,
    routeStartupJs: report.routeStartupJs.bytes,
    firstViewCss: report.firstViewCss.bytes,
    assets: [...assets].toSorted((a, b) => a.localeCompare(b)),
    coldEntryAssets: report.coldEntryJs.assets.map((a) => ({ file: a.file, bytes: a.bytes })),
    html,
  };
}

fs.mkdirSync(compareDir, { recursive: true });
build("redact", "dist", ".generated");
const redact = summaryFor("redact", "dist");
build("react-dom", reactDomOut, reactDomGenerated);
const reactDom = summaryFor("react-dom", reactDomOut);

const summary = {
  commit: process.env.GITHUB_SHA ?? null,
  redact,
  reactDom,
  delta: {
    coldEntryJs: redact.coldEntryJs - reactDom.coldEntryJs,
    routeStartupJs: redact.routeStartupJs - reactDom.routeStartupJs,
    firstViewCss: redact.firstViewCss - reactDom.firstViewCss,
    homeHtml: redact.html.home - reactDom.html.home,
  },
};
fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);

console.log("\nSame-commit renderer bytes (Brotli):");
for (const key of ["coldEntryJs", "routeStartupJs", "firstViewCss"]) {
  console.log(
    `  ${key}: redact=${redact[key]} react-dom=${reactDom[key]} delta=${summary.delta[key] >= 0 ? "+" : ""}${summary.delta[key]}`,
  );
}
console.log(`Summary written to ${path.relative(siteDir, summaryPath)}`);
if (redact.coldEntryJs >= reactDom.coldEntryJs) {
  console.error(
    `Redact cold entry (${redact.coldEntryJs} B) does not improve on React DOM (${reactDom.coldEntryJs} B); ship React DOM.`,
  );
  process.exit(1);
}
console.log("Redact improves cold entry on this commit.");
