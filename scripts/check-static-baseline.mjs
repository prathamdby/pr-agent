import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { countEscapeCalls } from "./count-escape-calls.mjs";
import { forcedOxlintConfig } from "./forcedOxlintConfig.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_PATH = path.join(ROOT, "scripts", "baselines", "static-baseline.json");
const BOOTSTRAP = process.argv.includes("--bootstrap");

function countOxRule(rule, lintCode, scope) {
  const config = forcedOxlintConfig(ROOT, rule);
  const configPath = path.join(ROOT, `.oxlint-count-${process.pid}-${crypto.randomUUID()}.json`);
  fs.writeFileSync(configPath, JSON.stringify(config), { flag: "wx" });
  let raw;
  try {
    raw = execFileSync(
      path.join(
        ROOT,
        "node_modules",
        ".bin",
        process.platform === "win32" ? "oxlint.cmd" : "oxlint",
      ),
      ["--format", "json", "-c", configPath, "--deny", rule, ...scopeRoots(scope)],
      { cwd: ROOT, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
    );
  } catch (e) {
    const stdout = e.stdout ?? "";
    if (typeof stdout !== "string" || stdout.trim().length === 0) throw e;
    raw = stdout;
  } finally {
    fs.unlinkSync(configPath);
  }
  let diagnostics;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 0;
  if (trimmed.startsWith("{")) {
    diagnostics = JSON.parse(trimmed).diagnostics;
  } else {
    diagnostics = trimmed
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
  }
  return diagnostics.filter((d) => d.code === lintCode).length;
}

function scopeRoots(scope) {
  if (scope === "src/**") return ["src"];
  if (scope === "test/**") return ["test"];
  return ["."];
}

function countLiteral(line, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  while (from <= line.length) {
    const at = line.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
  return count;
}

function countPattern(pattern, scope, flags) {
  const flagList = flags ? flags.split(" ").filter(Boolean) : [];
  const unknown = flagList.filter((flag) => flag !== "--fixed-strings");
  if (unknown.length > 0) {
    throw new Error(`unsupported pattern flag ${unknown.join(" ")}`);
  }
  const fixed = flagList.includes("--fixed-strings");
  const expression = fixed ? null : new RegExp(pattern, "g");
  const matchLine = fixed
    ? (line) => countLiteral(line, pattern)
    : (line) => {
        expression.lastIndex = 0;
        let count = 0;
        while (true) {
          const match = expression.exec(line);
          if (match == null) return count;
          count += 1;
          if (match[0].length === 0) expression.lastIndex += 1;
        }
      };
  let count = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const bytes = fs.readFileSync(full);
      if (bytes.includes(0)) continue;
      for (const line of bytes.toString("utf8").split("\n")) count += matchLine(line);
    }
  };
  for (const rel of scopeRoots(scope)) {
    const root = path.join(ROOT, rel);
    if (fs.existsSync(root)) walk(root);
  }
  return count;
}

const RULES = [
  {
    id: "explicit-any(src)",
    kind: "oxlint-deny",
    rule: "typescript/no-explicit-any",
    lintCode: "typescript(no-explicit-any)",
    scope: "src/**",
  },
  {
    id: "non-null-assertion(src)",
    kind: "oxlint-deny",
    rule: "typescript/no-non-null-assertion",
    lintCode: "typescript(no-non-null-assertion)",
    scope: "src/**",
  },
  {
    id: "no-console(src)",
    kind: "pattern",
    pattern: "console\\.(log|error|warn|info|debug|trace)\\s*\\(",
    scope: "src/**",
    flags: "",
  },
  {
    id: "lint-suppressions(src)",
    kind: "pattern",
    pattern: "(oxlint|eslint)-disable",
    scope: "src/**",
    flags: "",
  },
  {
    id: "lint-suppressions(test)",
    kind: "pattern",
    pattern: "(oxlint|eslint)-disable",
    scope: "test/**",
    flags: "",
  },
  {
    id: "escape-calls",
    kind: "escape-calls",
    scope: "src/**",
  },
  { id: "as-any", kind: "pattern", pattern: "\\bas\\s+any\\b", scope: "src/**", flags: "" },
  {
    id: "ts-ignore",
    kind: "pattern",
    pattern: "@ts-ignore",
    scope: "src/**",
    flags: "--fixed-strings",
  },
  {
    id: "ts-expect-error",
    kind: "pattern",
    pattern: "@ts-expect-error",
    scope: "src/**",
    flags: "--fixed-strings",
  },
];

function currentCounts() {
  const counts = {};
  for (const row of RULES) {
    counts[row.id] =
      row.kind === "escape-calls"
        ? countEscapeCalls(path.join(ROOT, "src"))
        : row.kind === "oxlint-deny"
          ? countOxRule(row.rule, row.lintCode, row.scope)
          : countPattern(row.pattern, row.scope, row.flags);
  }
  return counts;
}

function readBaseline() {
  return JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
}

const counts = currentCounts();

if (BOOTSTRAP) {
  if (process.env.CI === "true") {
    console.error(
      "Refusing --bootstrap under CI=true. Baselines only shrink after landing, never grow in CI.",
    );
    process.exit(1);
  }
  const baseline = {};
  for (const row of RULES)
    baseline[row.id] = { count: counts[row.id], scope: row.scope ?? row.kind };
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`Baseline bootstrapped at ${path.relative(ROOT, BASELINE_PATH)}.`);
  process.exit(0);
}

if (!fs.existsSync(BASELINE_PATH)) {
  console.error(
    `Missing ${path.relative(ROOT, BASELINE_PATH)}. Run: npm run check:static-baseline -- --bootstrap`,
  );
  process.exit(1);
}

const baseline = readBaseline();
let failed = false;
for (const row of RULES) {
  const expected = baseline[row.id]?.count ?? 0;
  const actual = counts[row.id];
  const status = actual <= expected ? "ok" : "FAIL";
  console.log(`  ${row.id}  ${actual} (baseline ${expected})  ${status}`);
  if (actual > expected) {
    failed = true;
    console.log(`FAIL ${row.id} +${actual - expected} (baseline ${expected})`);
    console.log("  Fix the type, or call escape() in src/util/escape.ts and say why.");
  }
}
if (failed) process.exit(1);
console.log("Static baseline check passed.");
