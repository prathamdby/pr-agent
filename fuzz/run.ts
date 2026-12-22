import os from "node:os";
import path from "node:path";
import { parseSeedString, type PropertyOptions } from "@anomaly/tear/pbt";
import { askQuotaTarget } from "./targets/askQuota.ts";
import { ciRollupTarget } from "./targets/ciRollup.ts";
import { diffIndexTarget } from "./targets/diffIndex.ts";
import { evidenceLedgerTarget } from "./targets/evidenceLedger.ts";
import { executorKernelTarget } from "./targets/executorKernel.ts";
import { findingLifecycleTarget } from "./targets/findingLifecycle.ts";
import { operationIntentTarget } from "./targets/operationIntent.ts";
import { prActorLeaseTarget } from "./targets/prActorLease.ts";
import { progressCommentRevisionTarget } from "./targets/progressCommentRevision.ts";
import { rateLimitCircuitTarget } from "./targets/rateLimitCircuit.ts";
import { reviewAdmissionTarget } from "./targets/reviewAdmission.ts";
import { reviewVerdictTarget } from "./targets/reviewVerdict.ts";
import { saveThenPublishTarget } from "./targets/saveThenPublish.ts";
import { securitySanitizationTarget } from "./targets/securitySanitization.ts";
import { verificationEngineTarget } from "./targets/verificationEngine.ts";
import { viewCacheTarget } from "./targets/viewCache.ts";
import { webhookIntakeTarget } from "./targets/webhookIntake.ts";
import { workItemLifecycleTarget } from "./targets/workItemLifecycle.ts";
import type { FuzzTarget } from "./types.ts";

const ALL_TARGETS: readonly FuzzTarget[] = [
  rateLimitCircuitTarget,
  ciRollupTarget,
  evidenceLedgerTarget,
  findingLifecycleTarget,
  operationIntentTarget,
  saveThenPublishTarget,
  executorKernelTarget,
  viewCacheTarget,
  reviewVerdictTarget,
  prActorLeaseTarget,
  progressCommentRevisionTarget,
  askQuotaTarget,
  reviewAdmissionTarget,
  workItemLifecycleTarget,
  diffIndexTarget,
  verificationEngineTarget,
  webhookIntakeTarget,
  securitySanitizationTarget,
];

function parseCliArgs(argv: readonly string[]): {
  readonly list: boolean;
  readonly runsRaw?: string;
  readonly seedRaw?: string;
  readonly filters: readonly string[];
} {
  let list = false;
  let runsRaw: string | undefined;
  let seedRaw: string | undefined;
  const filters: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg == null) continue;
    if (arg === "--list") {
      list = true;
      continue;
    }
    if (arg === "--runs") {
      const value = argv[i + 1];
      if (!value) throw new Error("Missing value for --runs");
      runsRaw = value;
      i += 1;
      continue;
    }
    if (arg === "--seed") {
      const value = argv[i + 1];
      if (!value) throw new Error("Missing value for --seed");
      seedRaw = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    }
    filters.push(arg);
  }
  return { list, runsRaw, seedRaw, filters };
}

function parseRuns(cliRunsRaw: string | undefined): number {
  const raw = cliRunsRaw ?? process.env.FUZZ_RUNS;
  if (!raw) return 50;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid FUZZ_RUNS=${raw}; expected a positive integer`);
  }
  return parsed;
}

function buildOptions(
  cliRunsRaw: string | undefined,
  cliSeedRaw: string | undefined,
): PropertyOptions {
  const maxRuns = parseRuns(cliRunsRaw);
  const seedRaw = cliSeedRaw ?? process.env.FUZZ_SEED;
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
  const parsedArgs = parseCliArgs(process.argv.slice(2));
  const { filters } = parsedArgs;
  if (parsedArgs.list) {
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

  const options = buildOptions(parsedArgs.runsRaw, parsedArgs.seedRaw);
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
