import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..");
const BROAD_GLOBS = new Set(["src/**", "src/**/*.ts", "test/**", "test/**/*.ts", "**/*"]);
const SHARED_INFRA_SUBSYSTEMS = new Set(["src/settings", "src/errors", "src/util"]);

function readDirFiles(dir, suffix) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
    .map((entry) => entry.name)
    .toSorted((a, b) => a.localeCompare(b));
}

function subsystemFromPath(relPath) {
  const match = /^src\/([^/]+)\//.exec(relPath);
  if (match) return `src/${match[1]}`;
  if (relPath.startsWith("src/")) return "src/(root)";
  return null;
}

function recordCoverage(map, sub, file) {
  const set = map.get(sub) ?? new Set();
  set.add(file);
  map.set(sub, set);
}

function selectPrimarySubsystems(found) {
  const nonInfra = [...found].filter((sub) => !SHARED_INFRA_SUBSYSTEMS.has(sub));
  return nonInfra.length > 0 ? nonInfra : [...found];
}

function leadingCommentBlock(source) {
  const lines = [];
  for (const line of source.split("\n")) {
    if (line.trim().startsWith("//")) lines.push(line);
    else if (lines.length > 0) break;
  }
  return lines.join("\n");
}

function scanSubsystemCoverage(repoRoot) {
  const spockBySub = new Map();
  const fuzzBySub = new Map();
  const policyBySub = new Map();

  for (const name of readDirFiles(path.join(repoRoot, "spec"), ".spock")) {
    const body = fs.readFileSync(path.join(repoRoot, "spec", name), "utf8");
    const header = leadingCommentBlock(body);
    const found = new Set();
    for (const m of header.matchAll(/src\/([a-zA-Z0-9_-]+)\//g)) {
      found.add(`src/${m[1]}`);
    }
    for (const sub of selectPrimarySubsystems(found)) {
      recordCoverage(spockBySub, sub, `spec/${name}`);
    }
  }

  for (const name of readDirFiles(path.join(repoRoot, "fuzz", "targets"), ".ts")) {
    const body = fs.readFileSync(path.join(repoRoot, "fuzz", "targets", name), "utf8");
    const found = new Set();
    for (const m of body.matchAll(/from\s+["'](?:\.\.\/)+src\/([a-zA-Z0-9_-]+)\//g)) {
      found.add(`src/${m[1]}`);
    }
    for (const sub of selectPrimarySubsystems(found)) {
      recordCoverage(fuzzBySub, sub, `fuzz/targets/${name}`);
    }
  }

  for (const name of readDirFiles(path.join(repoRoot, ".pr-agent"), ".mdc")) {
    const body = fs.readFileSync(path.join(repoRoot, ".pr-agent", name), "utf8");
    for (const m of body.matchAll(/src\/([a-zA-Z0-9_-]+)\//g)) {
      recordCoverage(policyBySub, `src/${m[1]}`, `.pr-agent/${name}`);
    }
  }

  return { spockBySub, fuzzBySub, policyBySub };
}

function mineFixHotspots(repoRoot, days) {
  let raw = "";
  try {
    raw = execFileSync(
      "git",
      [
        "log",
        `--since=${days} days ago`,
        "--no-merges",
        "--name-only",
        "--pretty=tformat:COMMIT%x09%H%x09%s",
      ],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
    );
  } catch (error) {
    const detail =
      error instanceof Error && "stderr" in error && typeof error.stderr === "string"
        ? error.stderr.trim()
        : "";
    throw new Error(
      `git log failed in ${repoRoot}: ${detail || (error instanceof Error ? error.message : String(error))}`,
      { cause: error },
    );
  }

  const coverage = scanSubsystemCoverage(repoRoot);
  const counts = new Map();
  let totalFixCommits = 0;
  let currentIsFix = false;
  let seenSubsForCommit = new Set();

  for (const line of raw.split("\n")) {
    if (line.startsWith("COMMIT\t")) {
      const subject = line.split("\t").slice(2).join("\t");
      currentIsFix = /^(?:fix|revert)(?:\([^)]*\))?:/i.test(subject) || /^Revert\b/i.test(subject);
      seenSubsForCommit = new Set();
      if (currentIsFix) totalFixCommits += 1;
      continue;
    }
    if (!currentIsFix || line.trim().length === 0) continue;
    const sub = subsystemFromPath(line.trim());
    if (!sub || seenSubsForCommit.has(sub)) continue;
    seenSubsForCommit.add(sub);
    counts.set(sub, (counts.get(sub) ?? 0) + 1);
  }

  const subsystems = [...counts.entries()]
    .map(([subsystem, fixCommits]) => ({
      subsystem,
      fixCommits,
      spockSpecs: [...(coverage.spockBySub.get(subsystem) ?? [])].toSorted((a, b) =>
        a.localeCompare(b),
      ),
      fuzzTargets: [...(coverage.fuzzBySub.get(subsystem) ?? [])].toSorted((a, b) =>
        a.localeCompare(b),
      ),
      policyRules: [...(coverage.policyBySub.get(subsystem) ?? [])].toSorted((a, b) =>
        a.localeCompare(b),
      ),
    }))
    .toSorted((a, b) => b.fixCommits - a.fixCommits || a.subsystem.localeCompare(b.subsystem));

  return { totalFixCommits, subsystems };
}

function auditGuardAllowlists(repoRoot) {
  const dir = path.join(repoRoot, "scripts", "guards");
  const rows = [];
  for (const name of readDirFiles(dir, ".json")) {
    const row = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    if (!Array.isArray(row.allow)) continue;
    const deadPaths = row.allow.filter((entry) => {
      if (entry.includes("*")) return false;
      return !fs.existsSync(path.join(repoRoot, entry));
    });
    rows.push({
      id: row.id ?? name.replace(/\.json$/, ""),
      allowCount: row.allow.length,
      deadPaths,
    });
  }
  return rows;
}

function auditBaselines(repoRoot) {
  const dir = path.join(repoRoot, "scripts", "baselines");
  const nonZero = [];
  for (const name of readDirFiles(dir, ".json")) {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    for (const [metric, entry] of Object.entries(parsed)) {
      const count = typeof entry?.count === "number" ? entry.count : 0;
      if (count > 0) {
        nonZero.push({ baseline: `scripts/baselines/${name}`, metric, count });
      }
    }
  }
  return nonZero.toSorted((a, b) => b.count - a.count || a.metric.localeCompare(b.metric));
}

function auditPolicyRules(repoRoot) {
  const dir = path.join(repoRoot, ".pr-agent");
  const rules = [];
  for (const name of readDirFiles(dir, ".mdc")) {
    const raw = fs.readFileSync(path.join(dir, name), "utf8");
    const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
    const fm = fmMatch?.[1] ?? "";
    const body = fmMatch?.[2] ?? raw;
    const alwaysApply = /\balwaysApply\s*:\s*true\b/.test(fm);
    const globs = [...fm.matchAll(/^\s*-\s*"?([^"\n]+)"?\s*$/gm)].map((m) => m[1].trim());
    const broadGlobs = globs.filter((g) => BROAD_GLOBS.has(g));
    const hasGuardRef = /\b(?:test\/|scripts\/|\.oxlintrc\.json|spec\/|Guard:)/.test(body);
    if (alwaysApply || broadGlobs.length > 0 || !hasGuardRef) {
      rules.push({
        file: `.pr-agent/${name}`,
        alwaysApply,
        broadGlobs,
        hasGuardRef,
      });
    }
  }
  return rules;
}

export function buildSdlcAuditReport(repoRoot = REPO_ROOT, days = 30) {
  const hotspots = mineFixHotspots(repoRoot, days);
  const guardAllowlists = auditGuardAllowlists(repoRoot);
  const baselines = auditBaselines(repoRoot);
  const policyRules = auditPolicyRules(repoRoot);
  const actions = [];

  for (const row of guardAllowlists) {
    if (row.deadPaths.length > 0) {
      actions.push({
        kind: "prune_dead_allowlist",
        target: row.id,
        detail: `Remove ${row.deadPaths.length} deleted allowlist path(s): ${row.deadPaths.join(", ")}`,
      });
    }
  }

  for (const hotspot of hotspots.subsystems.slice(0, 5)) {
    if (
      hotspot.fixCommits >= 2 &&
      hotspot.spockSpecs.length === 0 &&
      hotspot.fuzzTargets.length === 0
    ) {
      actions.push({
        kind: "add_verification_coverage",
        target: hotspot.subsystem,
        detail: `${hotspot.fixCommits} fix commits in ${days}d with 0 Spock specs and 0 fuzz targets`,
      });
    }
  }

  for (const rule of policyRules) {
    if (rule.broadGlobs.length > 0 || rule.alwaysApply) {
      actions.push({
        kind: "ablate_broad_policy_rule",
        target: rule.file,
        detail: rule.alwaysApply
          ? "alwaysApply rule: test ablation or promote invariant into lint/test"
          : `Broad glob (${rule.broadGlobs.join(", ")}): test ablation or promote invariant into lint/test`,
      });
    } else if (!rule.hasGuardRef) {
      actions.push({
        kind: "promote_or_cite_policy_rule",
        target: rule.file,
        detail:
          "Uncited prose rule: promote invariant into lint/test and delete, or cite its mechanical guard",
      });
    }
  }

  for (const debt of baselines) {
    actions.push({
      kind: "ratchet_baseline",
      target: `${debt.baseline}:${debt.metric}`,
      detail: `Non-zero ceiling (${debt.count}): eliminate or ratchet down`,
    });
  }

  return {
    windowDays: days,
    hotspots,
    guardAllowlists,
    baselines,
    policyRules,
    actions,
  };
}

function formatMarkdown(report) {
  const lines = [
    `# SDLC Meta-Loop Audit (last ${report.windowDays} days)`,
    "",
    "## Recurring fix/revert hotspots",
    "",
    `Total \`fix:\` / \`revert\` commits scanned: ${report.hotspots.totalFixCommits}`,
    "",
  ];

  if (report.hotspots.subsystems.length === 0) {
    lines.push("No `src/` fix hotspots in the selected window.", "");
  } else {
    lines.push("| Subsystem | Fix commits | Spock specs | Fuzz targets | Policy rules |");
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const sub of report.hotspots.subsystems.slice(0, 10)) {
      lines.push(
        `| \`${sub.subsystem}\` | ${sub.fixCommits} | ${sub.spockSpecs.length} | ${sub.fuzzTargets.length} | ${sub.policyRules.length} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Guard allowlists & non-zero baselines", "");
  const deadTotal = report.guardAllowlists.reduce((sum, r) => sum + r.deadPaths.length, 0);
  lines.push(`- Guard allowlist rows: ${report.guardAllowlists.length} (dead paths: ${deadTotal})`);
  lines.push(`- Non-zero baseline ceilings: ${report.baselines.length}`);
  for (const b of report.baselines) {
    lines.push(`  - \`${b.baseline}\` \`${b.metric}\`: ${b.count}`);
  }
  lines.push("");

  lines.push("## Broad or uncited `.pr-agent/*.mdc` rules", "");
  if (report.policyRules.length === 0) {
    lines.push("None.", "");
  } else {
    for (const r of report.policyRules) {
      const tags = [];
      if (r.alwaysApply) tags.push("alwaysApply");
      if (r.broadGlobs.length > 0) tags.push(`globs: ${r.broadGlobs.join(", ")}`);
      if (!r.hasGuardRef) tags.push("no mechanical guard citation");
      lines.push(`- \`${r.file}\` (${tags.join("; ")})`);
    }
    lines.push("");
  }

  lines.push("## Meta-loop action queue", "");
  if (report.actions.length === 0) {
    lines.push("No pending meta-loop actions.", "");
  } else {
    for (const action of report.actions) {
      lines.push(`- **${action.kind}** \`${action.target}\`: ${action.detail}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function parseDays(argv) {
  const idx = argv.indexOf("--days");
  if (idx === -1) return 30;
  const raw = argv[idx + 1];
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`--days expects a positive integer, received "${raw ?? ""}".`);
  }
  return parsed;
}

function parseRoot(argv) {
  const idx = argv.indexOf("--root");
  if (idx === -1) return REPO_ROOT;
  const raw = argv[idx + 1];
  if (!raw) throw new Error("--root expects a directory path.");
  return path.resolve(raw);
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      "Usage: npm run audit:sdlc -- [--days <n>] [--root <dir>] [--json]\n\nMine recurring fix hotspots, baseline ceilings, guard allowlists, and broad policy rules.",
    );
    return;
  }
  const days = parseDays(argv);
  const root = parseRoot(argv);
  const report = buildSdlcAuditReport(root, days);
  console.log(argv.includes("--json") ? JSON.stringify(report, null, 2) : formatMarkdown(report));
}

const isEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
