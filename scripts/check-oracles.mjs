import { spawnSync } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = "vitest.oracle.config.ts";
const mutantsDir = "oracles/mutants";
const oracleFiles = globSync("oracles/**/*.oracle.ts", { cwd: root });
if (oracleFiles.length === 0) throw new Error("No oracle files were found.");

function run(tool, args, { allowFailure = false } = {}) {
  const child = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
  if (child.error) throw child.error;
  if (child.status !== 0 && !allowFailure) {
    throw new Error(`${tool} failed: ${child.signal ?? child.status}`);
  }
  return child;
}

const relative = (file) => path.relative(root, path.resolve(root, file));
const relativeKey = (key) => {
  const [file, ...tests] = key.split(" > ");
  return [relative(file), ...tests].join(" > ");
};

function baselineProblem({ file, status, passed, notPassed }) {
  if (status !== "passed") return `${relative(file)} did not pass (${status})`;
  if (notPassed > 0) return `${relative(file)} has ${notPassed} non-passing test(s)`;
  if (passed === 0) return `${relative(file)} ran no passing test`;
  return undefined;
}

function requireHealthyBaseline(scope, entries) {
  const problems = entries.map(baselineProblem).filter(Boolean);
  if (problems.length > 0) throw new Error(`${scope} unhealthy: ${problems.join("; ")}`);
}

function summarizeVitestFile({ name, status, assertionResults }) {
  const passed = assertionResults.filter((test) => test.status === "passed").length;
  return { file: name, status, passed, notPassed: assertionResults.length - passed };
}

function checkBaseline(output) {
  const reportPath = path.join(output, "vitest.json");
  const child = run(
    "vitest",
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "-c",
      config,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${reportPath}`,
    ],
    { allowFailure: true },
  );
  if (!existsSync(reportPath)) {
    throw new Error(`vitest failed: ${child.signal ?? child.status} and wrote no report.`);
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  requireHealthyBaseline("Oracle baseline", report.testResults.map(summarizeVitestFile));
  const reported = new Set(report.testResults.map((file) => path.resolve(root, file.name)));
  const absent = oracleFiles.filter((file) => !reported.has(path.join(root, file)));
  if (absent.length > 0) {
    throw new Error(`Oracle baseline incomplete: ${absent.join(", ")}`);
  }
  console.log(`Oracle baseline passed: ${oracleFiles.length} files.`);
}

function readMutants() {
  return globSync("*.json", { cwd: path.join(root, mutantsDir) }).flatMap((name) =>
    JSON.parse(readFileSync(path.join(root, mutantsDir, name), "utf8")),
  );
}

function ownedSources(file) {
  const owned = new Set();
  for (const [, body] of readFileSync(path.join(root, file), "utf8").matchAll(
    /owns:\s*\[([\s\S]*?)\]/g,
  )) {
    for (const [, source] of body.matchAll(/"([^"#]+)/g)) {
      owned.add(path.posix.normalize(source.trim()));
    }
  }
  return owned;
}

function requireControlPerOracleFile(mutants) {
  const controlled = new Set(mutants.map(({ source }) => path.posix.normalize(source)));
  const uncovered = [];
  for (const file of oracleFiles) {
    const owned = ownedSources(file);
    if (owned.size === 0) uncovered.push(`${file} (owns nothing)`);
    else if (![...owned].some((source) => controlled.has(source))) uncovered.push(file);
  }
  if (uncovered.length > 0) {
    throw new Error(`Oracle files without an authored control: ${uncovered.join(", ")}`);
  }
}

function checkMutants(output, mutants) {
  const ids = new Set(mutants.map(({ id }) => `authored:${id}`));
  if (ids.size === 0) throw new Error("No authored oracle controls were found.");
  if (ids.size !== mutants.length) throw new Error("Duplicate authored oracle control IDs.");
  run("oracle-gaps", [
    "node_modules/@tanstack/oracles/oracle-gaps/index.mjs",
    "--package",
    root,
    "--config",
    config,
    "--source",
    [...new Set(mutants.map(({ source }) => source))].join(","),
    "--seed",
    "725443",
    "--contexts",
    String(Math.min(4, Math.max(2, availableParallelism()))),
    "--mutants",
    mutantsDir,
    "--only",
    [...ids].join(","),
    "--out",
    output,
  ]);
  const report = JSON.parse(readFileSync(path.join(output, "results.json"), "utf8"));
  if (report.provisional) throw new Error("Oracle mutation report is provisional.");
  const nondeterministic = report.nondeterministic ?? [];
  if (nondeterministic.length > 0) {
    throw new Error(
      `Oracle tests judge nothing (nondeterministic): ${nondeterministic.map(relativeKey).join(", ")}`,
    );
  }
  const excluded = report.excluded ?? [];
  if (excluded.length > 0) {
    throw new Error(
      `Oracle baselines failed with no control active: ${excluded.map(relative).join(", ")}`,
    );
  }
  requireControlPerOracleFile(mutants);
  const killed = new Set(
    report.results.filter(({ outcome }) => outcome === "killed").map(({ id }) => id),
  );
  const missed = [...ids].filter((id) => !killed.has(id));
  if (missed.length > 0) throw new Error(`Oracle controls not killed: ${missed.join(", ")}`);
  console.log(
    `Oracle mutation gate passed: ${oracleFiles.length} files and ${ids.size} authored controls.`,
  );
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--mutants")) {
  throw new Error("Usage: node scripts/check-oracles.mjs [--mutants]");
}
const output = mkdtempSync(path.join(tmpdir(), "pr-agent-oracles-"));
try {
  checkBaseline(output);
  if (args[0] === "--mutants") checkMutants(output, readMutants());
} finally {
  rmSync(output, { recursive: true, force: true });
}
