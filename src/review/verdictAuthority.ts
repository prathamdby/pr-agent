import type {
  LedgerFindingRecord,
  VerdictAuthority,
  VerdictDecision,
  VerdictDecisionInput,
} from "../security/contracts.ts";
import { isLedgerSeverityBlocking } from "./findingLedger.ts";
import type { ReviewCoverage } from "./orchestrator/orchestratorTypes.ts";
import type { ReviewFinding } from "./reviewSchema.ts";

export type VerdictCoverageStatus = ReviewCoverage | "full" | "partial" | "none";

export interface ZeroTrustVerdictInput extends VerdictDecisionInput {
  readonly reviewedHeadSha?: string | null;
  readonly coverage?: VerdictCoverageStatus;
  readonly degraded?: boolean;
  readonly degradationReasons?: readonly string[];
  readonly inventoryComplete?: boolean;
  readonly checkFailSeverity?: ReviewFinding["severity"];
}

export interface StrictVerdictInput extends VerdictDecisionInput {
  readonly reviewedHeadSha: string | null;
  readonly coverage: VerdictCoverageStatus;
  readonly degraded: boolean;
  readonly degradationReasons?: readonly string[];
  readonly inventoryComplete: boolean;
  readonly checkFailSeverity?: ReviewFinding["severity"];
}

function isFullCoverage(coverage: VerdictCoverageStatus | undefined): boolean {
  if (coverage === undefined) return true;
  if (typeof coverage === "string") return coverage === "full";
  return coverage.kind === "full";
}

function coverageNote(coverage: VerdictCoverageStatus | undefined): string {
  if (coverage == null) return "Review coverage is unknown.";
  if (typeof coverage === "string") {
    return coverage === "none"
      ? "No specialist coverage completed."
      : "Review coverage is partial.";
  }
  if (coverage.kind === "partial") return coverage.note;
  if (coverage.kind === "none") {
    return `No specialist coverage completed (${coverage.failed.join(", ")} failed).`;
  }
  return "Full coverage.";
}

function findOpenAndBlocking(
  findings: readonly LedgerFindingRecord[],
  checkFailSeverity: ReviewFinding["severity"],
): { readonly openCount: number; readonly blockingIds: readonly string[] } {
  let openCount = 0;
  const blockingIds: string[] = [];
  for (const finding of findings) {
    if (finding.status !== "open") continue;
    openCount += 1;
    if (isLedgerSeverityBlocking(finding.severity, checkFailSeverity)) {
      blockingIds.push(finding.id);
    }
  }
  return { openCount, blockingIds };
}

export class ZeroTrustVerdictAuthority implements VerdictAuthority {
  decide(input: ZeroTrustVerdictInput): VerdictDecision {
    const checkFailSeverity = input.checkFailSeverity ?? "P2";
    const { openCount, blockingIds } = findOpenAndBlocking(input.findings, checkFailSeverity);

    if (blockingIds.length > 0) {
      return {
        verdict: "request_changes",
        blockingFindingIds: blockingIds,
        openFindingCount: openCount,
        reason:
          blockingIds.length === 1
            ? "1 open blocking finding remains."
            : `${blockingIds.length} open blocking findings remain.`,
      };
    }

    const headSha = input.headSha.trim().toLowerCase();
    if (headSha.length === 0) {
      return {
        verdict: "comment",
        blockingFindingIds: [],
        openFindingCount: openCount,
        reason: "Cannot approve without a bound head SHA.",
      };
    }

    if (input.reviewedHeadSha !== undefined) {
      const reviewedHeadSha = input.reviewedHeadSha?.trim().toLowerCase() ?? "";
      if (reviewedHeadSha.length === 0 || reviewedHeadSha !== headSha) {
        return {
          verdict: "comment",
          blockingFindingIds: [],
          openFindingCount: openCount,
          reason: "Cannot approve because no full review completed on the exact current head SHA.",
        };
      }
    }

    const degradationReasons = input.degradationReasons ?? [];
    if (input.degraded === true || degradationReasons.length > 0) {
      const suffix = degradationReasons.length > 0 ? `: ${degradationReasons.join(", ")}` : "";
      return {
        verdict: "comment",
        blockingFindingIds: [],
        openFindingCount: openCount,
        reason: `Cannot approve a degraded review or verification run${suffix}.`,
      };
    }

    if (input.inventoryComplete === false) {
      return {
        verdict: "comment",
        blockingFindingIds: [],
        openFindingCount: openCount,
        reason: "Cannot approve while finding inventory is incomplete.",
      };
    }

    if (!isFullCoverage(input.coverage)) {
      return {
        verdict: "comment",
        blockingFindingIds: [],
        openFindingCount: openCount,
        reason: `Cannot approve without full coverage: ${coverageNote(input.coverage)}`,
      };
    }

    return {
      verdict: "approve",
      blockingFindingIds: [],
      openFindingCount: openCount,
      reason: "Full non-degraded review on exact head SHA with zero open blocking findings.",
    };
  }

  decideStrict(input: StrictVerdictInput): VerdictDecision {
    return this.decide(input);
  }
}

export const zeroTrustVerdictAuthority = new ZeroTrustVerdictAuthority();

export function verdictDecisionToGithubReviewEvent(
  decision: VerdictDecision,
): "APPROVE" | "REQUEST_CHANGES" | "COMMENT" {
  switch (decision.verdict) {
    case "approve":
      return "APPROVE";
    case "request_changes":
      return "REQUEST_CHANGES";
    case "comment":
      return "COMMENT";
    default: {
      const exhaustive: never = decision.verdict;
      return exhaustive;
    }
  }
}
