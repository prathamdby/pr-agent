import * as v from "valibot";
import { canonicalInputFingerprint } from "../../agentWork/canonicalArtifact.ts";
import { workOutputInputFingerprint } from "../../agentWork/saveThenPublish.ts";
import type { FindingId } from "../findingMarker.ts";
import { redactReviewPayloadSecrets } from "../findingPipeline.ts";
import {
  SPECIALIST_IDS,
  type FindingLedger,
  type ReviewCoverage,
} from "../orchestrator/orchestratorTypes.ts";
import {
  createReviewPayloadSchema,
  reviewFindingSchema,
  type ReviewMode,
  type ReviewPayload,
} from "../reviewSchema.ts";
import { plannedInlineBatchSchema, type PlannedInlineBatch } from "./reviewPublicationPlan.ts";

const findingSourceSchema = v.picklist(["review", ...SPECIALIST_IDS]);
const specialistIdSchema = v.picklist([...SPECIALIST_IDS]);
const findingIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.transform((value) => value as FindingId),
);

const inlinePlacementSchema = v.strictObject({
  finding: reviewFindingSchema,
  inlineLine: v.nullable(v.number()),
  inlinePosted: v.boolean(),
  inlineCommentUrl: v.optional(v.string()),
});

const summaryOnlyReasonSchema = v.picklist([
  "cap",
  "budget",
  "anchor",
  "inventory_incomplete",
  "unanswered_overlap",
]);

const acceptedPlacementSchema = v.variant("kind", [
  v.strictObject({
    kind: v.picklist(["posted", "resumed"]),
    source: findingSourceSchema,
    placement: inlinePlacementSchema,
    findingId: findingIdSchema,
    reviewId: v.number(),
    reopens: v.optional(findingIdSchema),
  }),
  v.strictObject({
    kind: v.literal("summary_only"),
    source: findingSourceSchema,
    placement: inlinePlacementSchema,
    findingId: findingIdSchema,
    reason: summaryOnlyReasonSchema,
    reopens: v.optional(findingIdSchema),
  }),
]);

const reaffirmedFindingSchema = v.strictObject({
  id: findingIdSchema,
  source: findingSourceSchema,
  severity: v.picklist(["P0", "P1", "P2", "P3"]),
  judged: v.optional(v.boolean()),
  coverageGapCeiling: v.optional(v.picklist(["P0", "P1"])),
  heldBy: v.picklist(["thread", "summary", "run"]),
  placement: inlinePlacementSchema,
});

const findingLedgerSchema = v.strictObject({
  accepted: v.array(acceptedPlacementSchema),
  reaffirmed: v.array(reaffirmedFindingSchema),
  suppressedDismissedCount: v.number(),
  inlineReviewIds: v.array(v.number()),
  postedInlineCount: v.number(),
  threadCallCount: v.number(),
  threadBudgetExhausted: v.boolean(),
});

const reviewCoverageSchema = v.variant("kind", [
  v.strictObject({
    kind: v.literal("full"),
    skipped: v.optional(v.array(specialistIdSchema)),
  }),
  v.strictObject({
    kind: v.literal("partial"),
    failed: v.optional(v.array(specialistIdSchema)),
    paths: v.optional(v.array(v.string())),
    unjudged: v.optional(v.array(specialistIdSchema)),
    skipped: v.optional(v.array(specialistIdSchema)),
    note: v.pipe(v.string(), v.minLength(1)),
  }),
]);

const reviewSummaryArtifactSchema = v.strictObject({
  payload: createReviewPayloadSchema(),
  ledger: findingLedgerSchema,
  coverage: reviewCoverageSchema,
  plannedInlineBatches: v.optional(v.array(plannedInlineBatchSchema)),
  policyAlert: v.optional(v.string()),
  policyUnavailable: v.boolean(),
  renames: v.optional(v.array(v.tuple([v.string(), v.string()]))),
  deletedPaths: v.optional(v.array(v.string())),
  declaredDuplicateGroups: v.optional(v.array(v.array(findingIdSchema))),
  startedAtMs: v.optional(v.pipe(v.number(), v.finite())),
});

export type SavedReviewSummaryArtifact = {
  readonly payload: ReviewPayload;
  readonly ledger: FindingLedger;
  readonly coverage: Exclude<ReviewCoverage, { readonly kind: "none" }>;
  readonly plannedInlineBatches?: readonly PlannedInlineBatch[];
  readonly policyAlert?: string;
  readonly policyUnavailable: boolean;
  readonly renames?: readonly (readonly [string, string])[];
  readonly deletedPaths?: readonly string[];
  readonly declaredDuplicateGroups?: readonly (readonly FindingId[])[];
  readonly startedAtMs?: number;
};

export function reviewSummaryArtifactInputFingerprint(params: {
  readonly workItemId: string;
  readonly headSha: string;
  readonly reviewLens: ReviewMode;
}): string {
  return canonicalInputFingerprint({
    workItemId: params.workItemId,
    headSha: params.headSha,
    reviewLens: params.reviewLens,
  });
}

export function legacyReviewSummaryArtifactInputFingerprint(params: {
  readonly workItemId: string;
  readonly headSha: string;
  readonly reviewLens: ReviewMode;
}): string {
  return workOutputInputFingerprint({
    workItemId: params.workItemId,
    headSha: params.headSha,
    reviewLens: params.reviewLens,
  });
}

export function decodeReviewSummaryArtifact(raw: unknown): SavedReviewSummaryArtifact | null {
  const parsed = v.safeParse(reviewSummaryArtifactSchema, raw);
  if (!parsed.success) return null;
  const redactedPayload = redactReviewPayloadSecrets(parsed.output.payload);
  return {
    payload: redactedPayload,
    ledger: parsed.output.ledger,
    coverage: parsed.output.coverage,
    ...(parsed.output.plannedInlineBatches === undefined
      ? {}
      : { plannedInlineBatches: parsed.output.plannedInlineBatches }),
    ...(parsed.output.policyAlert === undefined ? {} : { policyAlert: parsed.output.policyAlert }),
    policyUnavailable: parsed.output.policyUnavailable,
    ...(parsed.output.renames === undefined ? {} : { renames: parsed.output.renames }),
    ...(parsed.output.deletedPaths === undefined
      ? {}
      : { deletedPaths: parsed.output.deletedPaths }),
    ...(parsed.output.declaredDuplicateGroups === undefined
      ? {}
      : { declaredDuplicateGroups: parsed.output.declaredDuplicateGroups }),
    ...(parsed.output.startedAtMs === undefined ? {} : { startedAtMs: parsed.output.startedAtMs }),
  };
}
