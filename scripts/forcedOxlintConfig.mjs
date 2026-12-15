import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const PLUGIN_RULE_PREFIXES = ["pr-agent/", "landmines-"];

function withoutPluginRules(rules) {
  return Object.fromEntries(
    Object.entries(rules).filter(
      ([name]) => !PLUGIN_RULE_PREFIXES.some((prefix) => name.startsWith(prefix)),
    ),
  );
}

export function forcedOxlintConfig(root, rules) {
  const ruleList = Array.isArray(rules) ? rules : [rules];
  const config = JSON.parse(fs.readFileSync(path.join(root, ".oxlintrc.json"), "utf8"));
  delete config.jsPlugins;
  if (config.rules) config.rules = withoutPluginRules(config.rules);
  for (const override of config.overrides ?? []) {
    if (!override.rules) continue;
    override.rules = withoutPluginRules(override.rules);
    for (const rule of ruleList) delete override.rules[rule];
  }
  return config;
}

export function countOxRulesBatch(scriptRoot, treeRoot, targetRoots, rows) {
  const counts = Object.fromEntries(rows.map((row) => [row.id, 0]));
  if (rows.length === 0) return counts;
  const existingRoots = targetRoots.filter((target) => fs.existsSync(target));
  if (existingRoots.length === 0) return counts;
  const oxlint = path.join(
    scriptRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "oxlint.cmd" : "oxlint",
  );
  const rules = [...new Set(rows.map((row) => row.rule))];
  const forced = forcedOxlintConfig(scriptRoot, rules);
  const configPath = path.join(
    treeRoot,
    `.guard-oxlint-${process.pid}-${crypto.randomUUID()}.json`,
  );
  fs.writeFileSync(configPath, JSON.stringify(forced), { flag: "wx" });
  const denyArgs = rules.flatMap((rule) => ["--deny", rule]);
  let raw = "";
  try {
    raw = execFileSync(
      oxlint,
      ["--format", "json", "-c", configPath, ...denyArgs, ...existingRoots],
      {
        cwd: scriptRoot,
        encoding: "utf8",
        maxBuffer: 50 * 1024 * 1024,
      },
    );
  } catch (error) {
    raw = typeof error.stdout === "string" ? error.stdout : "";
    const trimmedError = raw.trim();
    if (!trimmedError.startsWith("{") && !trimmedError.startsWith("[")) {
      const stderr = typeof error.stderr === "string" ? error.stderr : "";
      const ids = rows.map((row) => row.id).join(", ");
      throw new Error(`oxlint failed for ${ids}: ${stderr || raw || error.message}`, {
        cause: error,
      });
    }
  } finally {
    fs.unlinkSync(configPath);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return counts;
  const parsed = trimmed.startsWith("{") ? JSON.parse(trimmed) : null;
  const diagnostics = parsed
    ? parsed.diagnostics
    : trimmed
        .split("\n")
        .filter((line) => line.trim().startsWith("{"))
        .map((line) => JSON.parse(line));
  for (const row of rows) {
    counts[row.id] = diagnostics.filter((item) => item.code === row.lintCode).length;
  }
  return counts;
}
