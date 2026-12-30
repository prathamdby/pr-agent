import assert from "node:assert/strict";
import path from "node:path";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConformsSync, createSpockTrace } from "tear-spock";
import {
  closeOutcomeForCoverage,
  githubReviewEventFromCloseOutcome,
  ownVerdictFromSummaryDetail,
  ownVerdictSurfaces,
  receiptBackedVerificationCheck,
  refreshSummaryCommentVerdictBanner,
  summaryCommentVerdictMeta,
  verificationReviewEvent,
  type OwnVerdictOutcome,
} from "../../src/agentWork/reviewVerdict.ts";
import {
  legacyFindingId,
  type FindingId,
  type FindingInventory,
  type InventoryCompleteness,
  type InventoryFinding,
} from "../../src/review/findingMarker.ts";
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
      gen.constantFrom("Full" as const, "Partial" as const, "None" as const),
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
            cov === "Full"
              ? ({ kind: "full" } as const)
              : cov === "Partial"
                ? ({ kind: "partial", note: "Partial coverage." } as const)
                : blockingCount % 2 === 0
                  ? undefined
                  : ({ kind: "none", failed: ["correctness"] } as const);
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

    const severityRank = { P0: 0, P1: 1, P2: 2, P3: 3 } as const;
    const findingGen = gen.record({
      source: gen.constantFrom("thread" as const, "summary" as const),
      state: gen.constantFrom("open" as const, "resolved" as const),
      severity: gen.constantFrom(
        "P0" as const,
        "P1" as const,
        "P2" as const,
        "P3" as const,
        "unknown" as const,
      ),
      hasOwnResolutionReceipt: gen.constantFrom(true, false, undefined),
      deniedResolution: gen.bool(),
      isCopy: gen.bool(),
    });

    await property(
      gen.constantFrom(
        "complete" as const,
        "partial" as const,
        "unavailable" as const,
        "permission_denied" as const,
      ),
      gen.constantFrom("P0" as const, "P1" as const, "P2" as const, "P3" as const),
      gen.array(findingGen, { minLength: 0, maxLength: 6 }),
      gen.constantFrom("APPROVED" as const, "CHANGES_REQUESTED" as const, undefined),
      gen.bool(),
      (
        completeness: InventoryCompleteness,
        checkFailSeverity,
        rawFindings,
        standing,
        hasPartialCoverageClause,
      ) => {
        const findings = new Map<FindingId, InventoryFinding>();
        const sameIdCopies: InventoryFinding[] = [];
        const deniedRootIds = new Set<number>();

        let expectedBlocking = 0;
        let expectedOpen = 0;

        rawFindings.forEach((raw, idx) => {
          const id = legacyFindingId(`fuzz-finding-${idx}`);
          const rootCommentId = raw.source === "thread" ? 1000 + idx : undefined;
          if (rootCommentId != null && raw.deniedResolution) {
            deniedRootIds.add(rootCommentId);
          }
          const item: InventoryFinding = {
            id,
            source: raw.source,
            legacy: false,
            ...(raw.source === "thread" ? { threadId: `t-${idx}`, rootCommentId } : {}),
            url: `https://example.test/t/${idx}`,
            path: "src/index.ts",
            startLine: 1,
            line: 1,
            positionStale: false,
            state: raw.state,
            ...(raw.hasOwnResolutionReceipt !== undefined
              ? { hasOwnResolutionReceipt: raw.hasOwnResolutionReceipt }
              : {}),
            lens: "correctness",
            severity: raw.severity,
            title: `Finding ${idx}`,
            createdAt: "2026-01-01T00:00:00Z",
            hasHumanReplies: false,
            commentsComplete: true,
            fileDeleted: false,
          };
          if (raw.isCopy) sameIdCopies.push(item);
          else findings.set(id, item);

          const trustedResolved =
            raw.source !== "thread"
              ? raw.state === "resolved"
              : raw.state === "resolved"
                ? raw.hasOwnResolutionReceipt !== false
                : raw.hasOwnResolutionReceipt === true &&
                  rootCommentId != null &&
                  deniedRootIds.has(rootCommentId);

          if (!trustedResolved) {
            expectedOpen += 1;
            if (
              raw.severity !== "unknown" &&
              severityRank[raw.severity] <= severityRank[checkFailSeverity]
            ) {
              expectedBlocking += 1;
            }
          }
        });

        const inventory: FindingInventory = {
          completeness,
          findings,
          sameIdCopies,
          canonicalOf: (id) => (findings.has(id) ? id : null),
        };

        const check = receiptBackedVerificationCheck(inventory, checkFailSeverity, deniedRootIds);
        if (completeness !== "complete" && expectedBlocking === 0) {
          assert.equal(check.conclusion, "neutral");
          assert.equal(check.blockingCount, 0);
        } else if (expectedBlocking > 0) {
          assert.equal(check.conclusion, "failure");
          assert.equal(check.blockingCount, expectedBlocking);
        } else {
          assert.equal(check.conclusion, "success");
          assert.equal(check.blockingCount, 0);
        }

        const event = verificationReviewEvent(check, standing);
        if (check.conclusion === "neutral") {
          assert.equal(event, undefined);
        } else if (check.conclusion === "success") {
          assert.equal(event, standing === "CHANGES_REQUESTED" ? "APPROVE" : undefined);
        } else {
          assert.equal(event, standing === "APPROVED" ? "REQUEST_CHANGES" : undefined);
        }

        const baseBanner = hasPartialCoverageClause
          ? "> 1 of 1 open findings block merge, with partial coverage."
          : "> 1 of 1 open findings block merge.";
        const refreshed = refreshSummaryCommentVerdictBanner(
          baseBanner,
          expectedOpen,
          expectedBlocking,
        );
        if (expectedOpen === 0) {
          assert.notEqual(refreshed, null);
          if (hasPartialCoverageClause) {
            assert.equal(refreshed, "> No findings, with partial coverage.");
          } else {
            assert.equal(refreshed, "> No findings, ready to merge.");
          }
        }
      },
    ).run({
      ...options,
      name: "verification-verdict-refresh-invariants",
      testCommand: "npm run fuzz -- review-verdict",
    });
  },
};
