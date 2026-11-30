import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const site = JSON.parse(readFileSync(path.join(root, "site/package.json"), "utf8"));
const frontendOnly = new Set([site.name, ...Object.keys(site.dependencies)]);
const forbiddenEvlogPeers = new Set(["express", "hono", "next", "react", "vite"]);
const installation = mkdtempSync(path.join(homedir(), ".pr-agent-production-"));

function walk(dir, insideEvlog, seen, hits) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".bin" || entry.name === ".cache") continue;
    const full = path.join(dir, entry.name);
    let real;
    try {
      real = realpathSync(full);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    let isDirectory = false;
    try {
      isDirectory = statSync(real).isDirectory();
    } catch {
      continue;
    }
    if (!isDirectory) continue;
    seen.add(real);
    let name;
    try {
      const parsed = JSON.parse(readFileSync(path.join(real, "package.json"), "utf8"));
      name = typeof parsed.name === "string" ? parsed.name : undefined;
    } catch {
      name = undefined;
    }
    if (name) {
      const location = path.relative(installation, real);
      if (frontendOnly.has(name)) hits.add(`${name} (${location})`);
      if (insideEvlog && forbiddenEvlogPeers.has(name)) hits.add(`evlog > ${name} (${location})`);
    }
    walk(real, insideEvlog || name === "evlog", seen, hits);
  }
}

try {
  for (const file of ["package.json", "package-lock.json", ".npmrc"]) {
    cpSync(path.join(root, file), path.join(installation, file));
  }
  execFileSync(
    process.execPath,
    [path.join(root, "scripts/prepare-backend-install.mjs"), "--prod", "--dir", installation],
    { cwd: installation, encoding: "utf8", stdio: "pipe" },
  );
  try {
    execFileSync(
      "aube",
      [
        "install",
        "--prod",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--disable-global-virtual-store",
      ],
      { cwd: installation, encoding: "utf8", stdio: "pipe" },
    );
  } catch (error) {
    if (error && error.code === "ENOENT") {
      console.error(
        "Install aube 2.11.1 on PATH (scripts/install-aube.sh) before check:prod-deps.",
      );
      process.exitCode = 1;
      process.exit();
    }
    throw error;
  }
  const hits = new Set();
  walk(path.join(installation, "node_modules"), false, new Set(), hits);
  if (hits.size > 0) {
    console.error(
      [
        "Production dependency graph includes frontend-only packages or evlog framework adapter peers:",
        ...[...hits].toSorted((a, b) => a.localeCompare(b)).map((hit) => `- ${hit}`),
      ].join("\n"),
    );
    process.exitCode = 1;
  } else {
    console.log("Installed backend production dependency graph check passed.");
  }
} finally {
  rmSync(installation, { recursive: true, force: true });
}
