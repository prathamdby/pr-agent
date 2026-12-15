import os from "node:os";
import path from "node:path";
import { parseSeedString, type PropertyOptions } from "@anomaly/tear/pbt";
import { ciRollupTarget } from "./targets/ciRollup.ts";
import { diffIndexTarget } from "./targets/diffIndex.ts";
import { evidenceLedgerTarget } from "./targets/evidenceLedger.ts";
import { findingLifecycleTarget } from "./targets/findingLifecycle.ts";
import { operationIntentTarget } from "./targets/operationIntent.ts";
import { rateLimitCircuitTarget } from "./targets/rateLimitCircuit.ts";
import { reviewVerdictTarget } from "./targets/reviewVerdict.ts";
import { saveThenPublishTarget } from "./targets/saveThenPublish.ts";
import { viewCacheTarget } from "./targets/viewCache.ts";
import type { FuzzTarget } from "./types.ts";

const ALL_TARGETS: readonly FuzzTarget[] = [
  rateLimitCircuitTarget,
  ciRollupTarget,
  evidenceLedgerTarget,
  findingLifecycleTarget,
  operationIntentTarget,
  saveThenPublishTarget,
  viewCacheTarget,
  reviewVerdictTarget,
  diffIndexTarget,
];

function parseRuns(): number {
  const raw = process.env.FUZZ_RUNS;
  if (!raw) return 50;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid FUZZ_RUNS=${raw}; expected a positive integer`);
  }
  return parsed;
}

function buildOptions(): PropertyOptions {
  const maxRuns = parseRuns();
  const seedRaw = process.env.FUZZ_SEED;
  const replay = process.env.FUZZ_REPLAY;
  return {
    maxRuns,
    ...(seedRaw ? { seed: parseSeedString(seedRaw) } : {}),
    ...(replay ? { replay } : {}),
    slowCaseMs: null,
    failureDir: path.join(os.tmpdir(), "pr-agent-tear-failures"),
  };
}

async function main() {
  const filters = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
  if (process.argv.includes("--list")) {
    for (const target of ALL_TARGETS) {
      console.log(`${target.name.padEnd(22)} ${target.spec.padEnd(36)} ${target.description}`);
    }
    return;
  }

  const selected =
    filters.length === 0
      ? ALL_TARGETS
      : ALL_TARGETS.filter((t) => filters.some((f) => t.name.includes(f)));

  if (selected.length === 0) {
    console.error(`No fuzz targets matched: ${filters.join(", ")}`);
    console.error(`Available targets: ${ALL_TARGETS.map((t) => t.name).join(", ")}`);
    process.exit(1);
  }

  const options = buildOptions();
  let failed = 0;

  for (const target of selected) {
    const start = Date.now();
    try {
      await target.run(options);
      const ms = Date.now() - start;
      console.log(`PASS  ${target.name} (${options.maxRuns} runs, ${ms}ms) [${target.spec}]`);
    } catch (error) {
      failed += 1;
      const ms = Date.now() - start;
      console.error(`FAIL  ${target.name} (${ms}ms) [${target.spec}]`);
      console.error(error instanceof Error ? error.message : String(error));
    }
  }

  console.log(`\nFuzz summary: ${selected.length - failed}/${selected.length} targets passed.`);
  if (failed > 0) process.exit(1);
}

await main();
