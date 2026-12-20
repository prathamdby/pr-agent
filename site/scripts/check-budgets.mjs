import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const BUDGETS = {
  coldEntryJs: 150 * 1000,
  routeStartupJs: 50 * 1000,
  firstViewCss: 20 * 1000,
};

function brotliSize(file) {
  return zlib.brotliCompressSync(file, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } })
    .length;
}

function collectStatic(manifest, key, seen = new Set()) {
  const entry = manifest[key];
  if (!entry || seen.has(key)) return [];
  seen.add(key);
  const files = entry.file ? [entry.file] : [];
  for (const imp of entry.imports ?? []) {
    files.push(...collectStatic(manifest, imp, seen));
  }
  return files;
}

const sum = (items) => items.reduce((total, item) => total + item.bytes, 0);

export function analyzeBuild(distDir) {
  const manifestPath = path.join(distDir, ".vite", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const entry = manifest["index.html"];
  if (!entry) throw new Error("Missing index.html manifest entry");
  const shellJs = new Set(collectStatic(manifest, "index.html"));
  const routeKeys = Object.keys(manifest).filter(
    (key) => key.startsWith("app/routes/") && manifest[key].isDynamicEntry,
  );
  const routeJs = new Set();
  for (const key of routeKeys) {
    for (const file of collectStatic(manifest, key)) routeJs.add(file);
  }
  const preloadCss = new Set();
  const preloadJs = new Set();
  const htmlPath = path.join(distDir, "index.html");
  if (fs.existsSync(htmlPath)) {
    const html = fs.readFileSync(htmlPath, "utf8");
    for (const m of html.matchAll(/<link rel="modulepreload"[^>]*href="\/([^"]+\.js)"/g))
      preloadJs.add(m[1]);
    for (const m of html.matchAll(/<link rel="stylesheet"[^>]*href="\/([^"]+\.css)"/g))
      preloadCss.add(m[1]);
  }
  const css = new Set();
  for (const key of ["index.html", ...routeKeys]) {
    for (const file of manifest[key]?.css ?? []) css.add(file);
    for (const imp of manifest[key]?.imports ?? []) {
      for (const file of manifest[imp]?.css ?? []) css.add(file);
    }
  }
  const uniqueJs = (set) => {
    const out = [];
    for (const file of set) {
      const full = path.join(distDir, file);
      if (!fs.existsSync(full)) continue;
      out.push({ file, bytes: brotliSize(fs.readFileSync(full)) });
    }
    return out;
  };
  const coldEntry = uniqueJs(new Set([...shellJs, ...routeJs, ...preloadJs]));
  const routeOnly = new Set([...routeJs].filter((file) => !shellJs.has(file)));
  const routeStartup = uniqueJs(routeOnly);
  const firstCss = [...css].map((file) => {
    const full = path.join(distDir, file);
    return { file, bytes: fs.existsSync(full) ? brotliSize(fs.readFileSync(full)) : 0 };
  });
  return {
    coldEntryJs: { bytes: sum(coldEntry), assets: coldEntry },
    routeStartupJs: { bytes: sum(routeStartup), assets: routeStartup },
    firstViewCss: { bytes: sum(firstCss), assets: firstCss },
  };
}

export function checkBudgets(distDir, budgets = BUDGETS) {
  const report = analyzeBuild(distDir);
  const failures = [];
  for (const [key, label] of [
    ["coldEntryJs", "Cold-entry JS"],
    ["routeStartupJs", "Route startup JS"],
    ["firstViewCss", "First-view CSS"],
  ]) {
    const value = report[key].bytes;
    if (value > budgets[key]) {
      failures.push(`${label} ${value} B exceeds ${budgets[key]} B`);
    }
  }
  return { report, failures };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const distDir = path.resolve(
    fileURLToPath(new URL("..", import.meta.url)),
    process.env.SITE_OUT_DIR ?? "dist",
  );
  const planted = process.env.SITE_BUDGET_PLANT;
  const budgets = { ...BUDGETS };
  if (planted === "js") budgets.coldEntryJs = 1;
  if (planted === "route") budgets.routeStartupJs = 1;
  if (planted === "css") budgets.firstViewCss = 1;
  const { report, failures } = checkBudgets(distDir, budgets);
  for (const [key, label] of [
    ["coldEntryJs", "Cold entry JS"],
    ["routeStartupJs", "Route startup JS"],
    ["firstViewCss", "First-view CSS"],
  ]) {
    const entry = report[key];
    const budget = BUDGETS[key];
    console.log(
      `${label}: ${entry.bytes} B / ${budget} B Brotli (${entry.assets.map((a) => `${a.file}=${a.bytes}`).join(", ") || "none"})`,
    );
  }
  if (failures.length > 0) {
    console.error(`Budget check failed:\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
  console.log("Size budgets passed.");
}
