import assert from "node:assert/strict";
import path from "node:path";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConformsSync, createSpockTrace } from "tear-spock";
import {
  applyCiCheckFact,
  canonicalizeCiCheckFacts,
  ciCheckFactDisplayNames,
  ciCheckFactStorageKey,
  classifySnapshot,
  coerceRollupForIncompleteListing,
  deriveRollupAfterFactWrite,
  mergeGithubSnapshotIntoChecks,
  summarizeCiFacts,
  type CiCheckFact,
  type CiRollup,
  type CiSourceAvailability,
} from "../../src/review/ci.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/ci_rollup.spock");

type CheckKey = "K1" | "K2" | "K3";
type CheckStatus = "Passing" | "Pending" | "Failing";
type CiOp =
  | {
      readonly kind: "fact";
      readonly key: CheckKey;
      readonly status: CheckStatus;
      readonly t: number;
    }
  | { readonly kind: "listing"; readonly complete: boolean };

const opGen = gen.oneOf(
  gen.record({
    kind: gen.constant("fact"),
    key: gen.constantFrom("K1", "K2", "K3"),
    status: gen.constantFrom("Passing", "Pending", "Failing"),
    t: gen.int({ min: 1, max: 3 }),
  }),
  gen.record({
    kind: gen.constant("listing"),
    complete: gen.bool(),
  }),
);

function makeFact(key: CheckKey, status: CheckStatus, t: number): CiCheckFact {
  const iso = `2026-01-01T00:00:0${t}.000Z`;
  switch (status) {
    case "Passing":
      return {
        name: key,
        source: "check_run",
        status: "completed",
        conclusion: "success",
        url: null,
        external_id: null,
        app_id: null,
        check_run_id: t,
        observed_at: iso,
      };
    case "Pending":
      return {
        name: key,
        source: "check_run",
        status: "in_progress",
        conclusion: null,
        url: null,
        external_id: null,
        app_id: null,
        check_run_id: t,
        observed_at: iso,
      };
    case "Failing":
      return {
        name: key,
        source: "check_run",
        status: "completed",
        conclusion: "failure",
        url: null,
        external_id: null,
        app_id: null,
        check_run_id: t,
        observed_at: iso,
      };
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function factToSpockStatus(fact: CiCheckFact): CheckStatus {
  if (fact.conclusion === "failure") return "Failing";
  if (fact.status === "in_progress") return "Pending";
  return "Passing";
}

function rollupToSpock(
  rollup: CiRollup,
): "RNone" | "RPassing" | "RPending" | "RFailing" | "RUnknown" {
  switch (rollup) {
    case "none":
      return "RNone";
    case "passing":
      return "RPassing";
    case "pending":
      return "RPending";
    case "failing":
      return "RFailing";
    case "unknown":
      return "RUnknown";
    default: {
      const _exhaustive: never = rollup;
      return _exhaustive;
    }
  }
}

function availabilityFor(complete: boolean): CiSourceAvailability {
  return {
    checks: { access: "available", listingRequired: !complete },
    statuses: { access: "available", listingRequired: false },
  };
}

export const ciRollupTarget: FuzzTarget = {
  name: "ci-rollup",
  spec: "spec/ci_rollup.spock",
  description:
    "Fuzzes applyCiCheckFact, deriveRollupAfterFactWrite, mergeGithubSnapshotIntoChecks, and summarizeCiFacts against ci_rollup.spock",
  async run(options: PropertyOptions) {
    await property(gen.array(opGen, { minLength: 1, maxLength: 14 }), (ops: CiOp[]) => {
      let checks: Record<string, CiCheckFact> = {};
      let sourcesComplete = true;
      let rawRollup: CiRollup = "none";
      let truncated = false;

      const projectRollup = (): CiRollup =>
        coerceRollupForIncompleteListing(rawRollup, sourcesComplete);

      const snapshot = () => ({
        checks: Object.values(checks)
          .toSorted((a, b) => a.name.localeCompare(b.name))
          .map((fact) => [
            fact.name,
            {
              status: factToSpockStatus(fact),
              observed_at: Number(fact.observed_at.slice(17, 19)),
            },
          ]),
        sources_complete: sourcesComplete,
        raw_rollup: rollupToSpock(rawRollup),
        projected_rollup: rollupToSpock(projectRollup()),
        truncated,
      });

      const trace = createSpockTrace().init(snapshot());

      for (const op of ops) {
        if (op.kind === "fact") {
          const incoming = makeFact(op.key, op.status, op.t);
          const merged = applyCiCheckFact(checks, incoming, 2);
          assert.ok(Object.keys(merged.checks).length <= 2, "checks exceeded maxChecks");
          const reCanonical = canonicalizeCiCheckFacts(merged.checks);
          assert.deepEqual(
            reCanonical,
            merged.checks,
            "canonicalizeCiCheckFacts must be idempotent",
          );
          const displayNames = ciCheckFactDisplayNames(Object.values(merged.checks));
          assert.equal(
            new Set(displayNames.values()).size,
            Object.values(merged.checks).length,
            "display names must be unique",
          );
          if (merged.accepted) {
            const key = ciCheckFactStorageKey(incoming);
            assert.equal(merged.checks[key]?.observed_at, incoming.observed_at);
            checks = merged.checks;
            truncated = truncated || merged.truncated;
            rawRollup = deriveRollupAfterFactWrite(Object.values(checks), rawRollup);
          }
          const summary = summarizeCiFacts(checks, {
            checkRunsComplete: rawRollup !== "unknown",
            sourceAvailability: availabilityFor(sourcesComplete),
          });
          if (!sourcesComplete) {
            assert.notEqual(summary.status, "passing");
            assert.notEqual(summary.status, "none");
          }
          trace.step(snapshot(), "apply_fact", [op.key, op.status, op.t]);
        } else {
          sourcesComplete = op.complete;
          rawRollup = coerceRollupForIncompleteListing(
            classifySnapshot(Object.values(checks)),
            sourcesComplete,
          );
          const snapMerge = mergeGithubSnapshotIntoChecks({
            stored: checks,
            storedTruncated: truncated,
            checkRuns: [
              {
                id: 999,
                name: "PR Agent",
                appId: 777,
                status: "completed",
                conclusion: "failure",
                htmlUrl: null,
                outputTitle: null,
                outputSummary: null,
                outputText: null,
              },
            ],
            legacyStatuses: [],
            identity: { githubAppId: "777" },
            checkRunsComplete: op.complete,
            maxChecks: 2,
            mode: "pending-refresh",
          });
          assert.equal(
            Object.values(snapMerge.checks).some((f) => f.app_id === 777),
            false,
            "own check must never enter merged checks",
          );
          trace.step(snapshot(), "observe_listing", [op.complete]);
        }
      }

      assertConformsSync(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "ci-rollup-conformance",
      testCommand: "npm run fuzz -- ci-rollup",
    });
  },
};
