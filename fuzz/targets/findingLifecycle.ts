import assert from "node:assert/strict";
import path from "node:path";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConformsSync, createSpockTrace } from "tear-spock";
import {
  higherSeverity,
  reconcileObservation,
  type ObservationRelation,
  type ReconcileStep,
} from "../../src/review/findingLifecycle.ts";
import {
  derivedFindingId,
  type FindingId,
  type FindingInventory,
  type InventoryFinding,
} from "../../src/review/findingMarker.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/finding_lifecycle.spock");

type CandidateKind =
  | "NoCandidate"
  | "OpenThread"
  | "OpenSummary"
  | "ResolvedFixed"
  | "ResolvedDismissed";

type SubmitAction = "submit_new" | "submit_distinct" | "submit_continues";

const CANDIDATE_ID = derivedFindingId(["fuzz", "candidate"]);
const MINTED_ID = derivedFindingId(["fuzz", "minted"]);

function buildInventory(
  completeness: "Complete" | "Incomplete",
  candidate: CandidateKind,
): FindingInventory {
  const findings = new Map<FindingId, InventoryFinding>();
  if (candidate !== "NoCandidate") {
    const base: InventoryFinding = {
      id: CANDIDATE_ID,
      lens: "correctness",
      severity: "P1",
      path: "src/target.ts",
      startLine: 20,
      line: 20,
      legacy: false,
      positionStale: false,
      createdAt: "2026-01-01T00:00:00Z",
      hasHumanReplies: false,
      commentsComplete: true,
      fileDeleted: false,
      title: "Existing finding",
      state: candidate === "OpenThread" || candidate === "OpenSummary" ? "open" : "resolved",
      source: candidate === "OpenSummary" ? "summary" : "thread",
      url: "https://example.test/pr/1#discussion_r1",
      ...(candidate === "ResolvedFixed" ? { resolution: "fixed" as const } : {}),
      ...(candidate === "ResolvedDismissed" ? { resolution: "dismissed" as const } : {}),
    };
    findings.set(CANDIDATE_ID, base);
  }
  return {
    completeness: completeness === "Complete" ? "complete" : "partial",
    findings,
    sameIdCopies: [],
    canonicalOf: (id) => (findings.has(id) ? id : null),
  };
}

function relationFor(action: SubmitAction): ObservationRelation {
  switch (action) {
    case "submit_new":
      return { kind: "new" };
    case "submit_distinct":
      return { kind: "distinct_from", findingIds: [CANDIDATE_ID], reason: "separate defect" };
    case "submit_continues":
      return { kind: "continues", findingId: CANDIDATE_ID };
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

function stepToSpockOutcome(step: ReconcileStep): string {
  if ("rejected" in step) return "Rejected";
  if ("question" in step) return "AskedQuestion";
  switch (step.outcome.kind) {
    case "post_thread":
      return step.outcome.reopens != null ? "ReopenThread" : "PostThread";
    case "promote":
      return "PromoteSummary";
    case "reaffirm":
      return "Reaffirm";
    case "suppressed_dismissed":
      return "SuppressedDismissed";
    case "summary_only":
      return step.outcome.reason === "inventory_incomplete"
        ? "SummaryOnlyIncomplete"
        : "SummaryOnlyUnanswered";
    default: {
      const _exhaustive: never = step.outcome;
      return _exhaustive;
    }
  }
}

export const findingLifecycleTarget: FuzzTarget = {
  name: "finding-lifecycle",
  spec: "spec/finding_lifecycle.spock",
  description: "Fuzzes reconcileObservation and higherSeverity against finding_lifecycle.spock",
  async run(options: PropertyOptions) {
    const sevGen = gen.constantFrom(
      "P0" as const,
      "P1" as const,
      "P2" as const,
      "P3" as const,
      "unknown" as const,
    );
    await property(sevGen, sevGen, sevGen, (a, b, c) => {
      assert.equal(higherSeverity(a, b), higherSeverity(b, a));
      assert.equal(higherSeverity(a, a), a);
      assert.equal(
        higherSeverity(higherSeverity(a, b), c),
        higherSeverity(a, higherSeverity(b, c)),
      );
    }).run({
      ...options,
      name: "higher-severity-semilattice",
      testCommand: "npm run fuzz -- finding-lifecycle",
    });

    await property(
      gen.constantFrom("Complete" as const, "Incomplete" as const),
      gen.constantFrom(
        "NoCandidate" as const,
        "OpenThread" as const,
        "OpenSummary" as const,
        "ResolvedFixed" as const,
        "ResolvedDismissed" as const,
      ),
      gen.array(
        gen.constantFrom(
          "submit_new" as const,
          "submit_distinct" as const,
          "submit_continues" as const,
        ),
        { minLength: 1, maxLength: 3 },
      ),
      (completeness, candidate, actions) => {
        const inventory = buildInventory(completeness, candidate);
        let roundsLeft = 1;
        let outcome = "Pending";

        const trace = createSpockTrace().init({
          completeness,
          candidate,
          overlap_rounds_left: roundsLeft,
          outcome,
        });

        for (const action of actions) {
          if (outcome !== "Pending" && outcome !== "AskedQuestion") break;
          const step = reconcileObservation({
            observation: {
              file: "src/target.ts",
              startLine: 18,
              endLine: 22,
              severity: "P1",
              title: "Observed bug",
            },
            relation: relationFor(action),
            inventory,
            acceptedThisRun: [],
            overlapRoundsLeft: roundsLeft,
            mint: () => MINTED_ID,
          });
          if ("question" in step) roundsLeft -= 1;
          outcome = stepToSpockOutcome(step);
          trace.step(
            {
              completeness,
              candidate,
              overlap_rounds_left: roundsLeft,
              outcome,
            },
            action,
            [],
          );
        }

        assertConformsSync(trace, { spec: SPEC_PATH, model: "safe" });
      },
    ).run({
      ...options,
      name: "finding-lifecycle-conformance",
      testCommand: "npm run fuzz -- finding-lifecycle",
    });
  },
};
