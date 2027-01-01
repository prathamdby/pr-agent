import type { Pool } from "pg";
import * as v from "valibot";
import { errorMessage } from "../errors/appError.ts";
import { logInfo, logWarn } from "../evlog.ts";
import type { PrSurface } from "../github/prSurface.ts";
import {
  bindSurfaceBotUserId,
  surfaceBotUserId,
  threadMutationLock,
} from "../review/findingMarker.ts";
import { publishReviewVerdictEvent } from "../review/publish/reviewPublish.ts";
import { FINDING_INVENTORY_UNAVAILABLE_NOTE } from "../review/reviewSchema.ts";
import {
  DEFERRED_HEAD_SHA,
  isAnyReviewLens,
  normalizeReviewLens,
  REVIEW_CADENCE_MODES,
  REVIEW_FEATURE_MODES,
  type AnyReviewLens,
  type Config,
} from "../settings/index.ts";
import { getSummaryCommentGithubId } from "./publishRecordRepository.ts";
import {
  closeOwnVerdictWithResult,
  githubReviewEventFromCloseOutcome,
  refreshReviewVerdictAfterVerification,
  reviewCheckDetailsUrl,
  type CloseOwnVerdictResult,
  type GithubReviewEvent,
  type OwnVerdictOutcome,
} from "./reviewVerdict.ts";
import type { AgentWorkItemCore } from "./types.ts";
import {
  getVerdictProjectionForRecovery,
  isVerdictProjectionStaleForResource,
  listStrandedPendingVerdictProjections,
  postgresVerdictProjectionStore,
  type VerdictProjectionKind,
  type VerdictProjectionRow,
  type VerdictProjectionStore,
} from "./verdictProjectionRepository.ts";
import {
  VERIFICATION_DEGRADATION_REASONS,
  verificationHeadFreshness,
  type VerificationDegradationReason,
} from "./verificationThreadLedger.ts";
import { getWorkItemCore } from "./workItemStateRepository.ts";
import { fenceForEpoch, type WriteFence } from "./writeFence.ts";

const ownVerdictOutcomeSchema = v.variant("kind", [
  v.object({
    kind: v.literal("published"),
    conclusion: v.picklist(["success", "neutral", "failure"]),
    blockingCount: v.pipe(v.number(), v.integer(), v.minValue(0)),
    summary: v.optional(v.string()),
  }),
  v.object({
    kind: v.literal("partial"),
    note: v.string(),
  }),
  v.object({
    kind: v.literal("cancelled"),
    summary: v.optional(v.string()),
  }),
  v.object({
    kind: v.literal("superseded"),
    summary: v.optional(v.string()),
  }),
  v.object({
    kind: v.literal("stale_head"),
    summary: v.optional(v.string()),
  }),
  v.object({
    kind: v.literal("crashed"),
    summary: v.optional(v.string()),
  }),
  v.object({
    kind: v.literal("not_published"),
    summary: v.optional(v.string()),
  }),
]);

const reviewEventSchema = v.object({
  event: v.picklist(["APPROVE", "REQUEST_CHANGES", "COMMENT"]),
  commitId: v.pipe(v.string(), v.minLength(1)),
  operationKey: v.optional(v.string()),
  blockingCount: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  reason: v.optional(v.string()),
  summaryUrl: v.optional(v.string()),
});

const verificationDegradationReasonSchema = v.picklist(VERIFICATION_DEGRADATION_REASONS);

const reviewVerdictProjectionPayloadSchema = v.object({
  schemaVersion: v.literal(1),
  kind: v.literal("review_verdict"),
  headSha: v.pipe(v.string(), v.minLength(1)),
  reviewLens: v.pipe(v.string(), v.minLength(1)),
  outcome: ownVerdictOutcomeSchema,
  commitStatusEnabled: v.boolean(),
  summaryCommentId: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  reviewEvent: v.optional(reviewEventSchema),
  provisional: v.optional(v.boolean()),
});

const verificationVerdictProjectionPayloadSchema = v.object({
  schemaVersion: v.literal(1),
  kind: v.literal("verification_verdict"),
  headSha: v.pipe(v.string(), v.minLength(1)),
  reviewMode: v.picklist(REVIEW_FEATURE_MODES),
  reviewCadence: v.picklist(REVIEW_CADENCE_MODES),
  checkFailSeverity: v.picklist(["P0", "P1", "P2", "P3"]),
  commitStatusEnabled: v.boolean(),
  degradation: v.array(verificationDegradationReasonSchema),
  resolutionDeniedRootCommentIds: v.optional(v.array(v.pipe(v.number(), v.integer()))),
  provisional: v.optional(v.boolean()),
});

const verdictProjectionPayloadSchema = v.variant("kind", [
  reviewVerdictProjectionPayloadSchema,
  verificationVerdictProjectionPayloadSchema,
]);

export type ReviewVerdictProjectionPayload = v.InferOutput<
  typeof reviewVerdictProjectionPayloadSchema
>;
export type VerificationVerdictProjectionPayload = v.InferOutput<
  typeof verificationVerdictProjectionPayloadSchema
>;
export type VerdictProjectionPayload = v.InferOutput<typeof verdictProjectionPayloadSchema>;

export function decodeVerdictProjectionPayload(raw: unknown): VerdictProjectionPayload | null {
  const parsed = v.safeParse(verdictProjectionPayloadSchema, raw);
  return parsed.success ? parsed.output : null;
}

export function buildVerdictProjectionPayload(params: {
  readonly kind: Extract<VerdictProjectionKind, "review_verdict">;
  readonly headSha: string;
  readonly reviewLens: AnyReviewLens;
  readonly outcome: OwnVerdictOutcome;
  readonly commitStatusEnabled: boolean;
  readonly summaryCommentId?: string | number | null;
  readonly owner?: string;
  readonly repo?: string;
  readonly prNumber?: number;
  readonly operationKey?: string;
  readonly provisional?: boolean;
}): ReviewVerdictProjectionPayload {
  const event = githubReviewEventFromCloseOutcome(params.outcome);
  const summaryUrl =
    params.owner != null && params.repo != null && params.prNumber != null
      ? reviewCheckDetailsUrl(params.owner, params.repo, params.prNumber, params.summaryCommentId)
      : undefined;
  const reason =
    params.outcome.kind === "published" && params.outcome.conclusion === "neutral"
      ? `${FINDING_INVENTORY_UNAVAILABLE_NOTE} PR Agent did not approve.`
      : undefined;
  return {
    schemaVersion: 1,
    kind: params.kind,
    headSha: params.headSha,
    reviewLens: params.reviewLens,
    outcome: params.outcome,
    commitStatusEnabled: params.commitStatusEnabled,
    ...(params.summaryCommentId !== undefined ? { summaryCommentId: params.summaryCommentId } : {}),
    ...(params.provisional === true ? { provisional: true } : {}),
    ...(event != null
      ? {
          reviewEvent: {
            event,
            commitId: params.headSha,
            ...(params.operationKey != null ? { operationKey: params.operationKey } : {}),
            ...(params.outcome.kind === "published"
              ? { blockingCount: params.outcome.blockingCount }
              : {}),
            ...(reason != null ? { reason } : {}),
            ...(summaryUrl != null ? { summaryUrl } : {}),
          },
        }
      : {}),
  };
}

export function buildVerificationVerdictProjectionPayload(params: {
  readonly headSha: string;
  readonly cfg: {
    readonly features: Pick<Config["features"], "review" | "reviewCadence" | "commitStatus">;
    readonly review: Pick<Config["review"], "checkFailSeverity">;
  };
  readonly degradation: readonly VerificationDegradationReason[];
  readonly resolutionDeniedRootCommentIds?: readonly number[];
  readonly provisional?: boolean;
}): VerificationVerdictProjectionPayload {
  return {
    schemaVersion: 1,
    kind: "verification_verdict",
    headSha: params.headSha,
    reviewMode: params.cfg.features.review,
    reviewCadence: params.cfg.features.reviewCadence,
    checkFailSeverity: params.cfg.review.checkFailSeverity,
    commitStatusEnabled: params.cfg.features.commitStatus,
    degradation: [...params.degradation],
    ...(params.resolutionDeniedRootCommentIds != null &&
    params.resolutionDeniedRootCommentIds.length > 0
      ? { resolutionDeniedRootCommentIds: [...params.resolutionDeniedRootCommentIds] }
      : {}),
    ...(params.provisional === true ? { provisional: true } : {}),
  };
}

export type VerdictProjectResult =
  | { readonly kind: "projected" }
  | { readonly kind: "already_projected" }
  | { readonly kind: "superseded" }
  | { readonly kind: "deferred"; readonly reason?: string }
  | { readonly kind: "invalid" };

function resolveReviewLens(raw: string): AnyReviewLens {
  return isAnyReviewLens(raw) ? normalizeReviewLens(raw) : "review";
}

function isTransientVerificationSkipReason(reason: string): boolean {
  return (
    reason === "agent_work.thread_mutation_lock_timeout" ||
    reason === "active_review" ||
    reason.startsWith("inventory_")
  );
}

export async function projectVerdictOutboxRow(params: {
  readonly pool: Pool;
  readonly store?: VerdictProjectionStore;
  readonly prSurface: PrSurface;
  readonly row: VerdictProjectionRow;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly fence: WriteFence;
  readonly signal?: AbortSignal;
  readonly summaryCommentIdOverride?: string | number | null;
  readonly holdingThreadMutationLock?: boolean;
  readonly verificationOverrides?: {
    readonly degradation: readonly VerificationDegradationReason[];
    readonly resolutionDeniedRootCommentIds?: readonly number[];
    readonly canPublish: () => Promise<boolean>;
    readonly botUserId?: number;
  };
  readonly closeOwnVerdict?: (input: {
    readonly payload: ReviewVerdictProjectionPayload;
    readonly reviewLens: AnyReviewLens;
    readonly leaseEpoch: number | null;
  }) => Promise<CloseOwnVerdictResult | void>;
  readonly publishReviewEvent?: (input: {
    readonly event: GithubReviewEvent;
    readonly commitId: string;
    readonly operationKey?: string;
    readonly blockingCount?: number;
    readonly reason?: string;
    readonly summaryUrl?: string;
    readonly reviewLens: AnyReviewLens;
    readonly leaseEpoch: number | null;
  }) => Promise<void>;
}): Promise<VerdictProjectResult> {
  const store = params.store ?? postgresVerdictProjectionStore;
  const { row } = params;
  if (row.verdictStatus === "projected") {
    return { kind: "already_projected" };
  }
  if (row.verdictStatus === "superseded") {
    return { kind: "superseded" };
  }

  const payload = decodeVerdictProjectionPayload(row.payload);
  if (payload == null) {
    await store.markVerdictProjectionFailed(params.pool, {
      workItemId: row.workItemId,
      projectionKind: row.projectionKind,
      error: "Invalid verdict projection payload",
      fence: params.fence,
    });
    logWarn("verdict_projection_payload_invalid", {
      workItemId: row.workItemId,
      projectionKind: row.projectionKind,
    });
    return { kind: "invalid" };
  }

  if (payload.headSha === DEFERRED_HEAD_SHA) {
    await store.markVerdictProjectionSuperseded(params.pool, {
      workItemId: row.workItemId,
      projectionKind: row.projectionKind,
      fence: params.fence,
    });
    return { kind: "superseded" };
  }

  if (payload.provisional === true) {
    return { kind: "deferred", reason: "provisional_verdict" };
  }

  const leaseEpoch = params.fence.kind === "lease" ? params.fence.epoch : null;

  if (payload.kind === "verification_verdict") {
    const degradation = params.verificationOverrides?.degradation ?? payload.degradation;
    const resolutionDeniedRootCommentIds =
      params.verificationOverrides?.resolutionDeniedRootCommentIds ??
      payload.resolutionDeniedRootCommentIds;
    const canPublish =
      params.verificationOverrides?.canPublish ??
      (async () =>
        verificationHeadFreshness(payload.headSha, await params.prSurface.getHeadSha()).kind ===
        "fresh");
    const botUserId = params.verificationOverrides?.botUserId ?? surfaceBotUserId(params.prSurface);
    const outcome = await refreshReviewVerdictAfterVerification({
      cfg: {
        features: {
          review: payload.reviewMode,
          reviewCadence: payload.reviewCadence,
          commitStatus: payload.commitStatusEnabled,
        },
        review: {
          checkFailSeverity: payload.checkFailSeverity,
        },
      },
      pool: params.pool,
      prSurface: params.prSurface,
      workItemId: row.workItemId,
      resourceKey: row.resourceKey,
      headSha: payload.headSha,
      leaseEpoch,
      canPublish,
      degradation,
      ...(resolutionDeniedRootCommentIds != null ? { resolutionDeniedRootCommentIds } : {}),
      ...(botUserId != null ? { botUserId } : {}),
      ...(params.holdingThreadMutationLock ? { holdingThreadMutationLock: true } : {}),
    });

    if (outcome.kind === "applied") {
      const marked = await store.markVerdictProjectionProjected(params.pool, {
        workItemId: row.workItemId,
        projectionKind: row.projectionKind,
        payloadHash: row.payloadHash,
        fence: params.fence,
      });
      if (!marked) {
        logWarn("verdict_projection_mark_projected_missed", {
          workItemId: row.workItemId,
          projectionKind: row.projectionKind,
          payloadHash: row.payloadHash,
        });
        return { kind: "superseded" };
      }
      logInfo("verdict_projection_projected", {
        workItemId: row.workItemId,
        projectionKind: row.projectionKind,
        headSha: payload.headSha,
        reviewLens: "verification",
      });
      return { kind: "projected" };
    }
    if (outcome.kind === "skipped" && !isTransientVerificationSkipReason(outcome.reason)) {
      await store.markVerdictProjectionSuperseded(params.pool, {
        workItemId: row.workItemId,
        projectionKind: row.projectionKind,
        payloadHash: row.payloadHash,
        fence: params.fence,
      });
      return { kind: "superseded" };
    }
    await store
      .recordVerdictProjectionAttempt(params.pool, {
        workItemId: row.workItemId,
        projectionKind: row.projectionKind,
        fence: params.fence,
        error: outcome.kind === "failed" ? outcome.message : outcome.reason,
      })
      .catch(() => undefined);
    return { kind: "deferred" };
  }

  const reviewLens = resolveReviewLens(payload.reviewLens);
  let resolvedSummaryCommentId =
    params.summaryCommentIdOverride !== undefined
      ? params.summaryCommentIdOverride
      : payload.summaryCommentId;
  if (resolvedSummaryCommentId == null && !params.closeOwnVerdict) {
    resolvedSummaryCommentId = await getSummaryCommentGithubId(
      params.pool,
      row.resourceKey,
      reviewLens,
    );
  }

  try {
    let closeResult: CloseOwnVerdictResult;
    if (params.closeOwnVerdict) {
      const custom = await params.closeOwnVerdict({ payload, reviewLens, leaseEpoch });
      closeResult = custom ?? { applied: true };
    } else {
      const outcome: OwnVerdictOutcome = payload.outcome;
      closeResult = await closeOwnVerdictWithResult({
        pool: params.pool,
        prSurface: params.prSurface,
        owner: params.owner,
        repo: params.repo,
        prNumber: params.prNumber,
        workItemId: row.workItemId,
        resourceKey: row.resourceKey,
        reviewLens,
        headSha: payload.headSha,
        commitStatusEnabled: payload.commitStatusEnabled,
        leaseEpoch,
        signal: params.signal,
        summaryCommentId: resolvedSummaryCommentId,
        outcome,
      });
    }

    const unresolved = closeResult.applied
      ? null
      : (closeResult.reason ?? "verdict_surface_unresolved");
    const deferUnresolved = async (reason: string) => {
      await store
        .recordVerdictProjectionAttempt(params.pool, {
          workItemId: row.workItemId,
          projectionKind: row.projectionKind,
          fence: params.fence,
          error: reason,
        })
        .catch(() => undefined);
      return { kind: "deferred", reason } as const;
    };
    if (unresolved != null && closeResult.claimed !== true)
      return await deferUnresolved(unresolved);

    if (payload.reviewEvent) {
      const reviewEvent = payload.reviewEvent;
      const summaryUrl =
        reviewEvent.summaryUrl ??
        reviewCheckDetailsUrl(params.owner, params.repo, params.prNumber, resolvedSummaryCommentId);
      if (params.publishReviewEvent) {
        await params.publishReviewEvent({
          event: reviewEvent.event,
          commitId: reviewEvent.commitId,
          operationKey: reviewEvent.operationKey,
          blockingCount: reviewEvent.blockingCount,
          reason: reviewEvent.reason,
          summaryUrl,
          reviewLens,
          leaseEpoch,
        });
      } else {
        const publishEvent = () =>
          publishReviewVerdictEvent({
            prSurface: params.prSurface,
            event: reviewEvent.event,
            headSha: reviewEvent.commitId,
            workItemId: row.workItemId,
            pool: params.pool,
            leaseEpoch,
            operationKey: reviewEvent.operationKey,
            blockingCount: reviewEvent.blockingCount,
            reason: reviewEvent.reason,
            summaryUrl,
          });
        if (params.holdingThreadMutationLock) {
          await publishEvent();
        } else {
          await threadMutationLock(params.pool, row.resourceKey)(publishEvent);
        }
      }
    }
    if (unresolved != null) return await deferUnresolved(unresolved);
  } catch (error) {
    await store
      .recordVerdictProjectionAttempt(params.pool, {
        workItemId: row.workItemId,
        projectionKind: row.projectionKind,
        fence: params.fence,
        error: errorMessage(error),
      })
      .catch(() => undefined);
    throw error;
  }

  const marked = await store.markVerdictProjectionProjected(params.pool, {
    workItemId: row.workItemId,
    projectionKind: row.projectionKind,
    payloadHash: row.payloadHash,
    fence: params.fence,
  });
  if (!marked) {
    logWarn("verdict_projection_mark_projected_missed", {
      workItemId: row.workItemId,
      projectionKind: row.projectionKind,
      payloadHash: row.payloadHash,
    });
    return { kind: "superseded" };
  }
  logInfo("verdict_projection_projected", {
    workItemId: row.workItemId,
    projectionKind: row.projectionKind,
    headSha: payload.headSha,
    reviewLens,
  });
  return { kind: "projected" };
}

export async function recoverStrandedVerdictProjections(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly store?: VerdictProjectionStore;
  readonly limit?: number;
  readonly minAgeSeconds?: number;
  readonly createPrSurface: (
    core: AgentWorkItemCore,
    row: VerdictProjectionRow,
  ) => Promise<PrSurface | null>;
  readonly resolveBotUserId?: () => Promise<number>;
}): Promise<{ readonly scanned: number; readonly projected: number; readonly failed: number }> {
  const rows = await listStrandedPendingVerdictProjections(params.pool, {
    limit: params.limit,
    minAgeSeconds: params.minAgeSeconds,
  });
  let projected = 0;
  let failed = 0;
  const store = params.store ?? postgresVerdictProjectionStore;

  for (const row of rows) {
    try {
      const lock = threadMutationLock(params.pool, row.resourceKey);
      const outcome = await lock(async () => {
        const latestRow =
          (await getVerdictProjectionForRecovery(params.pool, {
            workItemId: row.workItemId,
            projectionKind: row.projectionKind,
          })) ?? row;
        if (latestRow.verdictStatus !== "pending") return null;

        const core = await getWorkItemCore(params.pool, latestRow.workItemId);
        if (
          core == null ||
          core.headSha === DEFERRED_HEAD_SHA ||
          core.status === "cancelled" ||
          core.status === "superseded" ||
          core.status === "failed"
        ) {
          await store.markVerdictProjectionSuperseded(params.pool, {
            workItemId: latestRow.workItemId,
            projectionKind: latestRow.projectionKind,
            payloadHash: latestRow.payloadHash,
            fence: fenceForEpoch(null),
          });
          return null;
        }
        if (core.status !== "completed") return null;

        const decoded = decodeVerdictProjectionPayload(latestRow.payload);
        if (decoded != null) {
          const stale = await isVerdictProjectionStaleForResource(params.pool, {
            workItemId: latestRow.workItemId,
            resourceKey: latestRow.resourceKey,
            workType: core.type,
            reviewLens: core.reviewLens ?? latestRow.reviewLens,
            headSha: decoded.headSha,
          });
          if (stale) {
            await store.markVerdictProjectionSuperseded(params.pool, {
              workItemId: latestRow.workItemId,
              projectionKind: latestRow.projectionKind,
              payloadHash: latestRow.payloadHash,
              fence: fenceForEpoch(null),
            });
            return null;
          }
        }

        const recordSurfaceFailure = (error: string) =>
          store
            .recordVerdictProjectionAttempt(params.pool, {
              workItemId: latestRow.workItemId,
              projectionKind: latestRow.projectionKind,
              fence: fenceForEpoch(null),
              error,
            })
            .catch(() => undefined);
        const prSurface = await params
          .createPrSurface(core, latestRow)
          .catch(async (error: unknown) => {
            await recordSurfaceFailure(errorMessage(error));
            throw error;
          });
        if (prSurface == null) {
          await recordSurfaceFailure("surface_unavailable");
          return null;
        }
        if (
          params.resolveBotUserId != null &&
          latestRow.projectionKind === "verification_verdict"
        ) {
          const botUserId = await params.resolveBotUserId();
          if (Number.isSafeInteger(botUserId) && botUserId > 0) {
            bindSurfaceBotUserId(prSurface, botUserId);
          }
        }
        return projectVerdictOutboxRow({
          pool: params.pool,
          store,
          prSurface,
          row: latestRow,
          owner: core.owner,
          repo: core.repo,
          prNumber: core.prNumber,
          fence: fenceForEpoch(null),
          holdingThreadMutationLock: true,
        });
      });
      if (outcome?.kind === "projected") projected += 1;
    } catch (error) {
      failed += 1;
      logWarn("stranded_verdict_projection_recovery_failed", {
        workItemId: row.workItemId,
        projectionKind: row.projectionKind,
        message: errorMessage(error),
      });
    }
  }

  return { scanned: rows.length, projected, failed };
}
