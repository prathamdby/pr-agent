import * as v from "valibot";
import { isFindingId, type FindingId } from "../findingMarker.ts";
import {
  SPECIALIST_IDS,
  type AcceptedPlacement,
  type FindingLedger,
  type FindingSource,
  type ReviewCoverage,
} from "../orchestrator/orchestratorTypes.ts";
import { reviewFindingSchema, type ReviewFinding, type ReviewPayload } from "../reviewSchema.ts";

const findingSourceSchema = v.picklist(["review", ...SPECIALIST_IDS]);
const findingIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.check((value) => isFindingId(value), "Expected a valid finding ID"),
  v.transform((value) => value as FindingId),
);

export const plannedInlinePlacementSchema = v.strictObject({
  finding: reviewFindingSchema,
  inlineLine: v.pipe(v.number(), v.integer(), v.minValue(1)),
  inlinePosted: v.literal(true),
  findingId: findingIdSchema,
  reopens: v.optional(findingIdSchema),
  relatedLinks: v.optional(v.array(v.string())),
  boundPolicyPaths: v.optional(v.array(v.string())),
});

export const plannedInlineBatchSchema = v.strictObject({
  batchId: v.pipe(v.string(), v.minLength(1)),
  source: findingSourceSchema,
  placements: v.array(plannedInlinePlacementSchema),
  suppressedCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
  capDowngraded: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

export type PlannedInlinePlacement = {
  readonly finding: ReviewFinding;
  readonly inlineLine: number;
  readonly inlinePosted: true;
  readonly findingId: FindingId;
  readonly reopens?: FindingId;
  readonly relatedLinks?: readonly string[];
  readonly boundPolicyPaths?: readonly string[];
};

export type PlannedInlineBatch = {
  readonly batchId: string;
  readonly source: FindingSource;
  readonly placements: readonly PlannedInlinePlacement[];
  readonly suppressedCount: number;
  readonly capDowngraded: number;
};

export type ReviewPublicationPlanCore = {
  readonly payload: ReviewPayload;
  readonly ledger: FindingLedger;
  readonly coverage: Exclude<ReviewCoverage, { readonly kind: "none" }>;
  readonly plannedInlineBatches?: readonly PlannedInlineBatch[];
  readonly policyAlert?: string;
  readonly declaredDuplicateGroups?: readonly (readonly FindingId[])[];
  readonly startedAtMs?: number;
};

export type ReviewPublicationPlan = ReviewPublicationPlanCore & {
  readonly policyUnavailable: boolean;
  readonly renames?: readonly (readonly [string, string])[];
  readonly deletedPaths?: readonly string[];
};

export type PublishedPlannedBatchOutcome =
  | {
      readonly kind: "published";
      readonly reviewId: number;
      readonly postedFindingIds: ReadonlySet<FindingId>;
      readonly anchorDroppedFindingIds: ReadonlySet<FindingId>;
      readonly inlineLineByFindingId: ReadonlyMap<FindingId, number | null>;
      readonly inlineCommentUrlByFindingId: ReadonlyMap<FindingId, string | undefined>;
    }
  | {
      readonly kind: "empty";
      readonly anchorDroppedFindingIds: ReadonlySet<FindingId>;
    };

export function reconcileLedgerAfterPlannedBatches(
  ledger: FindingLedger,
  outcomes: readonly PublishedPlannedBatchOutcome[],
): FindingLedger {
  if (outcomes.length === 0) return ledger;
  const reviewIdByFindingId = new Map<FindingId, number>();
  const inlineLineByFindingId = new Map<FindingId, number | null>();
  const inlineCommentUrlByFindingId = new Map<FindingId, string | undefined>();
  const anchorDroppedFindingIds = new Set<FindingId>();
  const inlineReviewIds: number[] = [];
  const seenReviewIds = new Set<number>();

  for (const id of ledger.inlineReviewIds) {
    if (id > 0 && !seenReviewIds.has(id)) {
      seenReviewIds.add(id);
      inlineReviewIds.push(id);
    }
  }

  for (const outcome of outcomes) {
    for (const id of outcome.anchorDroppedFindingIds) {
      anchorDroppedFindingIds.add(id);
    }
    if (outcome.kind !== "published") continue;
    if (outcome.reviewId > 0 && !seenReviewIds.has(outcome.reviewId)) {
      seenReviewIds.add(outcome.reviewId);
      inlineReviewIds.push(outcome.reviewId);
    }
    for (const id of outcome.postedFindingIds) {
      reviewIdByFindingId.set(id, outcome.reviewId);
    }
    for (const [id, line] of outcome.inlineLineByFindingId) {
      inlineLineByFindingId.set(id, line);
    }
    for (const [id, url] of outcome.inlineCommentUrlByFindingId) {
      inlineCommentUrlByFindingId.set(id, url);
    }
  }

  let postedInlineCount = 0;
  const accepted: AcceptedPlacement[] = ledger.accepted.map((entry) => {
    if (entry.kind !== "posted") {
      if (entry.kind === "resumed" && entry.placement.inlinePosted) {
        postedInlineCount += 1;
      }
      return entry;
    }
    if (anchorDroppedFindingIds.has(entry.findingId)) {
      return {
        kind: "summary_only",
        source: entry.source,
        placement: {
          finding: entry.placement.finding,
          inlineLine: null,
          inlinePosted: false,
        },
        findingId: entry.findingId,
        reason: "anchor",
        ...(entry.reopens != null ? { reopens: entry.reopens } : {}),
      };
    }
    const reviewId = reviewIdByFindingId.get(entry.findingId) ?? entry.reviewId;
    const inlineLine = inlineLineByFindingId.has(entry.findingId)
      ? (inlineLineByFindingId.get(entry.findingId) ?? null)
      : entry.placement.inlineLine;
    const inlineCommentUrl = inlineCommentUrlByFindingId.has(entry.findingId)
      ? inlineCommentUrlByFindingId.get(entry.findingId)
      : entry.placement.inlineCommentUrl;
    postedInlineCount += 1;
    return {
      ...entry,
      reviewId,
      placement: {
        finding: entry.placement.finding,
        inlineLine,
        inlinePosted: true,
        ...(inlineCommentUrl !== undefined ? { inlineCommentUrl } : {}),
      },
    };
  });

  return {
    ...ledger,
    accepted,
    inlineReviewIds,
    postedInlineCount,
  };
}
