import { isSensitivePath } from "../../agent/ask/askSafety.ts";
import type { AppError } from "../../errors/appError.ts";
import {
  isAllowlistedPolicyPath,
  REVIEW_RISK_PATH_PATTERNS,
  type ReviewCancelAttribution,
} from "../../settings/index.ts";
import type { SpecialistReport } from "./specialistReport.ts";
import type { InlinePlacement } from "../placement/reviewDiffPlacement.ts";
import type { FindingId } from "../findingIdentity/findingMarker.ts";
import type { CoverageGapCeiling } from "../reviewSchema.ts";

export type AcceptedFindingSlimReference = {
  readonly findingId: string;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
};
export const SPECIALIST_IDS = ["correctness", "security", "quality", "tests"] as const;
export type SpecialistId = (typeof SPECIALIST_IDS)[number];
export const SKIPPABLE_SPECIALIST_IDS = ["security", "quality", "tests"] as const;
export type SkippableSpecialistId = (typeof SKIPPABLE_SPECIALIST_IDS)[number];
export type FindingSource = SpecialistId | "review";

export type SpecialistOutcome =
  | {
      readonly kind: "report";
      readonly specialist: SpecialistId;
      readonly report: SpecialistReport & { readonly status: "findings" };
      readonly durationMs: number;
    }
  | {
      readonly kind: "empty";
      readonly specialist: SpecialistId;
      readonly durationMs: number;
      readonly report?: SpecialistReport;
    }
  | {
      readonly kind: "error";
      readonly specialist: SpecialistId;
      readonly error: AppError;
      readonly durationMs: number;
    };

export type ReviewRunGateResult =
  | { readonly kind: "continue" }
  | { readonly kind: "stop"; readonly reason: "superseded" | "stale_head" }
  | {
      readonly kind: "stop";
      readonly reason: "cancelled";
      readonly attribution: ReviewCancelAttribution;
    }
  | { readonly kind: "finalize"; readonly reason: "deadline" };

export type ReviewRunTiming = {
  readonly returnByMs: number;
  readonly modelStopAtMs: number;
  readonly remainingModelMs: (now?: number) => number;
  readonly remainingTotalMs: (now?: number) => number;
};

export type ReviewRunGate = {
  readonly check: () => Promise<ReviewRunGateResult>;
};

export type SpecialistRunPhase =
  | { readonly phase: "waiting" }
  | { readonly phase: "running" }
  | { readonly phase: "done"; readonly findingsAccepted: number }
  | { readonly phase: "no_findings" }
  | { readonly phase: "failed" }
  | { readonly phase: "unjudged" }
  | { readonly phase: "skipped" };

export type ReconRunPhase = "running" | "done";

type OrchestratedRunLifecycle =
  | { readonly kind: "running" }
  | { readonly kind: "stopped"; readonly reason: "superseded" | "stale_head" | "host_abort" }
  | {
      readonly kind: "stopped";
      readonly reason: "cancelled";
      readonly attribution: ReviewCancelAttribution;
    }
  | { readonly kind: "finalizing"; readonly reason: "deadline" }
  | { readonly kind: "complete" };

type OrchestratedSummaryState =
  | { readonly kind: "pending" }
  | { readonly kind: "published" }
  | { readonly kind: "failed" };

export type OrchestratedRunState = {
  recon: ReconRunPhase;
  readonly specialists: Record<SpecialistId, SpecialistRunPhase>;
  readonly outcomes: Partial<Record<SpecialistId, SpecialistOutcome>>;
  readonly completionOrder: SpecialistId[];
  readonly failedSpecialists: SpecialistId[];
  readonly skippedSpecialists: SpecialistId[];
  briefFallback: boolean;
  judgment: "model" | "degraded";
  lifecycle: OrchestratedRunLifecycle;
  progressRevision: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
  summary: OrchestratedSummaryState;
};

export function isFindingSource(value: unknown): value is FindingSource {
  return value === "review" || SPECIALIST_IDS.some((specialist) => specialist === value);
}

export type SummaryOnlyReason =
  | "cap"
  | "budget"
  | "anchor"
  | "inventory_incomplete"
  | "unanswered_overlap";

export type AcceptedPlacement =
  | {
      readonly kind: "posted" | "resumed";
      readonly source: FindingSource;
      readonly placement: InlinePlacement;
      readonly findingId: FindingId;
      readonly reviewId: number;
      readonly reopens?: FindingId;
    }
  | {
      readonly kind: "summary_only";
      readonly source: FindingSource;
      readonly placement: InlinePlacement;
      readonly findingId: FindingId;
      readonly reason: SummaryOnlyReason;
      readonly reopens?: FindingId;
    };

export type ReaffirmedFinding = {
  readonly id: FindingId;
  readonly source: FindingSource;
  readonly severity: InlinePlacement["finding"]["severity"];
  readonly judged?: boolean;
  readonly coverageGapCeiling?: CoverageGapCeiling;
  readonly heldBy: "thread" | "summary" | "run";
  readonly placement: InlinePlacement;
};

export type FindingLedger = {
  readonly accepted: readonly AcceptedPlacement[];
  readonly reaffirmed: readonly ReaffirmedFinding[];
  readonly suppressedDismissedCount: number;
  readonly inlineReviewIds: readonly number[];
  readonly postedInlineCount: number;
  readonly threadCallCount: number;
  readonly threadBudgetExhausted: boolean;
};

export type FindingLedgerDelta = {
  readonly accepted: readonly AcceptedPlacement[];
  readonly reaffirmed: readonly ReaffirmedFinding[];
  readonly suppressedDismissedCount: number;
  readonly inlineReviewIds: readonly number[];
  readonly postedInlineCount: number;
  readonly threadCallCount: number;
  readonly threadBudgetExhausted: boolean;
};

export type ReviewCoverage =
  | { readonly kind: "full"; readonly skipped?: readonly SpecialistId[] }
  | {
      readonly kind: "partial";
      readonly failed?: readonly SpecialistId[];
      readonly paths?: readonly string[];
      readonly unjudged?: readonly SpecialistId[];
      readonly skipped?: readonly SpecialistId[];
      readonly note: string;
    }
  | { readonly kind: "none"; readonly failed: readonly SpecialistId[] };

const SECURITY_SKIP_SAFE_EXT_RE = /\.(?:md|mdx|txt|rst|adoc|png|jpe?g|gif|webp|ico|woff2?)$/i;
const SECURITY_BLOCKING_RISK_CATEGORIES = ["auth", "migration", "config", "security"] as const;

export type SkipSpecialistChangeSet = {
  readonly paths: readonly string[];
  readonly truncated: boolean;
};

export function canSkipSecurityForChangedPaths(changeSet?: SkipSpecialistChangeSet | null) {
  if (changeSet == null || changeSet.truncated || changeSet.paths.length === 0) {
    return ((pinnedReturn: boolean) => pinnedReturn)(false);
  }
  for (const rawPath of changeSet.paths) {
    const normalized = rawPath.replace(/^\.\//, "");
    if (normalized.length === 0) return ((pinnedReturn: boolean) => pinnedReturn)(false);
    if (isSensitivePath(normalized) || isAllowlistedPolicyPath(normalized)) {
      return ((pinnedReturn: boolean) => pinnedReturn)(false);
    }
    if (
      SECURITY_BLOCKING_RISK_CATEGORIES.some((category) =>
        REVIEW_RISK_PATH_PATTERNS[category].some((pattern) => pattern.test(normalized)),
      )
    ) {
      return ((pinnedReturn: boolean) => pinnedReturn)(false);
    }
    if (!SECURITY_SKIP_SAFE_EXT_RE.test(normalized)) {
      return ((pinnedReturn: boolean) => pinnedReturn)(false);
    }
  }
  return ((pinnedReturn: boolean) => pinnedReturn)(true);
}

export function resolveSkippedSpecialists(
  brief:
    | {
        readonly skipSpecialists?: readonly {
          readonly specialist: SkippableSpecialistId;
          readonly reason: string;
        }[];
      }
    | null
    | undefined,
  keep: {
    readonly cachedReports: ReadonlyMap<SpecialistId, SpecialistOutcome>;
    readonly recoveredSources: ReadonlySet<SpecialistId>;
    readonly changeSet?: SkipSpecialistChangeSet | null;
  },
) {
  const requested = new Set<SpecialistId>(
    brief?.skipSpecialists?.map((entry) => entry.specialist) ?? [],
  );
  const securitySkipAllowed =
    requested.has("security") && canSkipSecurityForChangedPaths(keep.changeSet);
  return ((pinnedReturn: SpecialistId[]) => pinnedReturn)(
    SPECIALIST_IDS.filter(
      (specialist) =>
        specialist !== "correctness" &&
        requested.has(specialist) &&
        (specialist !== "security" || securitySkipAllowed) &&
        !keep.cachedReports.has(specialist) &&
        !keep.recoveredSources.has(specialist),
    ),
  );
}

export function decidingCoverageReason(
  coverage: Extract<ReviewCoverage, { readonly kind: "partial" }>,
) {
  if ((coverage.unjudged?.length ?? 0) > 0)
    return ((pinnedReturn: "unjudged" | "specialists" | "unread") => pinnedReturn)("unjudged");
  if ((coverage.failed?.length ?? 0) > 0 || coverage.skipped?.includes("security") === true)
    return ((pinnedReturn: "unjudged" | "specialists" | "unread") => pinnedReturn)("specialists");
  return ((pinnedReturn: "unjudged" | "specialists" | "unread") => pinnedReturn)("unread");
}

export function createFindingLedger(initial?: {
  readonly accepted?: readonly AcceptedPlacement[];
  readonly reaffirmed?: readonly ReaffirmedFinding[];
  readonly suppressedDismissedCount?: number;
  readonly inlineReviewIds?: readonly number[];
  readonly postedInlineCount?: number;
  readonly threadCallCount?: number;
  readonly threadBudgetExhausted?: boolean;
}) {
  return ((pinnedReturn: FindingLedger) => pinnedReturn)({
    accepted: [...(initial?.accepted ?? [])],
    reaffirmed: [...(initial?.reaffirmed ?? [])],
    suppressedDismissedCount: initial?.suppressedDismissedCount ?? 0,
    inlineReviewIds: [...new Set(initial?.inlineReviewIds ?? [])],
    postedInlineCount: initial?.postedInlineCount ?? 0,
    threadCallCount: initial?.threadCallCount ?? 0,
    threadBudgetExhausted: initial?.threadBudgetExhausted ?? false,
  });
}

export function applyFindingLedgerDelta(ledger: FindingLedger, delta: FindingLedgerDelta) {
  return ((pinnedReturn: FindingLedger) => pinnedReturn)({
    accepted: [...ledger.accepted, ...delta.accepted],
    reaffirmed: [...ledger.reaffirmed, ...delta.reaffirmed],
    suppressedDismissedCount: ledger.suppressedDismissedCount + delta.suppressedDismissedCount,
    inlineReviewIds: [...new Set([...ledger.inlineReviewIds, ...delta.inlineReviewIds])],
    postedInlineCount: ledger.postedInlineCount + delta.postedInlineCount,
    threadCallCount: ledger.threadCallCount + delta.threadCallCount,
    threadBudgetExhausted: ledger.threadBudgetExhausted || delta.threadBudgetExhausted,
  });
}

export function carriedReaffirmedFindings(ledger: FindingLedger) {
  const seen = new Set<FindingId>(ledger.accepted.map((accepted) => accepted.findingId));
  return ((pinnedReturn: ReaffirmedFinding[]) => pinnedReturn)(
    ledger.reaffirmed.filter((entry) => {
      if (entry.heldBy === "run" || seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    }),
  );
}

export function ledgerFindings(ledger: FindingLedger) {
  return ((pinnedReturn: InlinePlacement["finding"][]) => pinnedReturn)([
    ...ledger.accepted.map((accepted) => accepted.placement.finding),
    ...carriedReaffirmedFindings(ledger).map((entry) => entry.placement.finding),
  ]);
}

export function countAcceptedForSource(ledger: FindingLedger, source: FindingSource) {
  return ((pinnedReturn: number) => pinnedReturn)(
    ledger.accepted.filter((placement) => placement.source === source).length +
      ledger.reaffirmed.filter((entry) => entry.source === source).length,
  );
}

export function specialistDonePhase(
  ledgerBefore: FindingLedger,
  ledgerAfter: FindingLedger,
  source: SpecialistId,
) {
  return ((pinnedReturn: Extract<SpecialistRunPhase, { phase: "done" }>) => pinnedReturn)({
    phase: "done",
    findingsAccepted:
      countAcceptedForSource(ledgerAfter, source) - countAcceptedForSource(ledgerBefore, source),
  });
}
