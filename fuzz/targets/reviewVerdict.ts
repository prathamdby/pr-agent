import assert from "node:assert/strict";
import path from "node:path";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConformsSync, createSpockTrace } from "tear-spock";
import {
  closeOutcomeForCoverage,
  githubReviewEventFromCloseOutcome,
  ownVerdictFromSummaryDetail,
  ownVerdictSurfaces,
  summaryCommentVerdictMeta,
  type OwnVerdictOutcome,
} from "../../src/agentWork/reviewVerdict.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/review_verdict.spock");

function verdictToSpock(outcome: OwnVerdictOutcome): string {
  switch (outcome.kind) {
    case "published":
      return outcome.conclusion === "success"
        ? "VPublishedSuccess"
        : outcome.conclusion === "neutral"
          ? "VPublishedNeutral"
          : "VPublishedFailure";
    case "partial":
      return "VPartial";
    case "not_published":
      return "VNotPublished";
    case "cancelled":
    case "superseded":
    case "stale_head":
      return "VCancelled";
    case "crashed":
      return "VCrashed";
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

function checkRunToSpock(conclusion: string): string {
  switch (conclusion) {
    case "success":
      return "CRSuccess";
    case "neutral":
      return "CRNeutral";
    case "failure":
      return "CRFailure";
    case "cancelled":
      return "CRCancelled";
    case "action_required":
      return "CRActionRequired";
    default:
      throw new Error(`unexpected check run conclusion ${conclusion}`);
  }
}

function commitStatusToSpock(status: string): string {
  switch (status) {
    case "success":
      return "CSSuccess";
    case "failure":
      return "CSFailure";
    case "error":
      return "CSError";
    default:
      throw new Error(`unexpected commit status ${status}`);
  }
}

function reviewEventToSpock(event: string | undefined): string {
  switch (event) {
    case undefined:
      return "RENone";
    case "APPROVE":
      return "REApprove";
    case "COMMENT":
      return "REComment";
    case "REQUEST_CHANGES":
      return "RERequestChanges";
    default:
      throw new Error(`unexpected review event ${event}`);
  }
}

export const reviewVerdictTarget: FuzzTarget = {
  name: "review-verdict",
  spec: "spec/review_verdict.spock",
  description:
    "Fuzzes closeOutcomeForCoverage, ownVerdictSurfaces, githubReviewEventFromCloseOutcome, and summary metadata roundtrips against review_verdict.spock",
  async run(options: PropertyOptions) {
    await property(
      gen.constantFrom("Full" as const, "Partial" as const),
      gen.constantFrom(
        "NoCheck" as const,
        "CheckSuccess" as const,
        "CheckNeutral" as const,
        "CheckFailure" as const,
      ),
      gen.constantFrom("coverage" as const, "cancelled" as const, "crashed" as const),
      gen.int({ min: 0, max: 5 }),
      (cov, chk, closeKind, blockingCount) => {
        const trace = createSpockTrace().init({
          coverage: cov,
          check: chk,
          verdict: "VUnset",
          check_run: "CRNone",
          commit_status: "CSNone",
          review_event: "RENone",
        });

        let outcome: OwnVerdictOutcome;
        let actionName: string;
        if (closeKind === "cancelled") {
          outcome = { kind: "cancelled" };
          actionName = "close_cancelled";
        } else if (closeKind === "crashed") {
          outcome = { kind: "crashed" };
          actionName = "close_crashed";
        } else {
          const coverageArg =
            cov === "Partial"
              ? ({ kind: "partial", note: "Partial coverage." } as const)
              : undefined;
          const checkArg =
            chk === "NoCheck"
              ? undefined
              : chk === "CheckSuccess"
                ? ({ conclusion: "success", blockingCount: 0 } as const)
                : chk === "CheckNeutral"
                  ? ({ conclusion: "neutral", blockingCount: 0 } as const)
                  : ({ conclusion: "failure", blockingCount: Math.max(1, blockingCount) } as const);
          outcome = closeOutcomeForCoverage(coverageArg, checkArg);
          actionName = "close_from_coverage";
        }

        const surfaces = ownVerdictSurfaces(outcome);
        const reviewEvent = githubReviewEventFromCloseOutcome(outcome);

        trace.step(
          {
            coverage: cov,
            check: chk,
            verdict: verdictToSpock(outcome),
            check_run: checkRunToSpock(surfaces.checkRun),
            commit_status: commitStatusToSpock(surfaces.commitStatus),
            review_event: reviewEventToSpock(reviewEvent),
          },
          actionName,
          [],
        );

        assertConformsSync(trace, { spec: SPEC_PATH, model: "safe" });

        if (outcome.kind === "published") {
          const meta = summaryCommentVerdictMeta({
            kind: "published",
            conclusion: outcome.conclusion,
            blockingCount: outcome.blockingCount,
            checkFailSeverity: "P1",
          });
          const roundtripped = ownVerdictFromSummaryDetail(meta);
          assert.equal(roundtripped.kind, "published");
          if (roundtripped.kind === "published") {
            assert.equal(roundtripped.conclusion, outcome.conclusion);
            assert.equal(roundtripped.blockingCount, outcome.blockingCount);
          }
        }
      },
    ).run({
      ...options,
      name: "review-verdict-conformance",
      testCommand: "npm run fuzz -- review-verdict",
    });
  },
};
