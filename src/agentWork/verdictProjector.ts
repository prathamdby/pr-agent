import type { Pool } from "pg";
import * as v from "valibot";
import { errorMessage } from "../errors/appError.ts";
import { logInfo, logWarn } from "../evlog.ts";
import type { PrSurface } from "../github/prSurface.ts";
import { publishReviewVerdictEvent } from "../review/publish/reviewPublish.ts";
import {
  DEFERRED_HEAD_SHA,
  isAnyReviewLens,
  normalizeReviewLens,
  type AnyReviewLens,
  type Config,
} from "../settings/index.ts";
import { reviewVerdict, type GithubReviewEvent, type OwnVerdictOutcome } from "./reviewVerdict.ts";
import type { AgentWorkItemCore } from "./types.ts";
import {
  listStrandedPendingVerdictProjections,
  postgresVerdictProjectionStore,
  type VerdictProjectionRow,
  type VerdictProjectionStore,
} from "./verdictProjectionRepository.ts";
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

const verdictProjectionPayloadSchema = v.object({
  schemaVersion: v.literal(1),
  kind: v.picklist(["review_verdict", "verification_verdict"]),
  headSha: v.pipe(v.string(), v.minLength(1)),
  reviewLens: v.pipe(v.string(), v.minLength(1)),
  outcome: ownVerdictOutcomeSchema,
  commitStatusEnabled: v.boolean(),
  summaryCommentId: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  reviewEvent: v.optional(reviewEventSchema),
});

export type VerdictProjectionPayload = v.InferOutput<typeof verdictProjectionPayloadSchema>;

export function decodeVerdictProjectionPayload(raw: unknown): VerdictProjectionPayload | null {
  const parsed = v.safeParse(verdictProjectionPayloadSchema, raw);
  return parsed.success ? parsed.output : null;
}

export type VerdictProjectResult =
  | { readonly kind: "projected" }
  | { readonly kind: "already_projected" }
  | { readonly kind: "superseded" }
  | { readonly kind: "invalid" };

function resolveReviewLens(raw: string): AnyReviewLens {
  return isAnyReviewLens(raw) ? normalizeReviewLens(raw) : "review";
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
  readonly closeOwnVerdict?: (input: {
    readonly payload: VerdictProjectionPayload;
    readonly reviewLens: AnyReviewLens;
    readonly leaseEpoch: number | null;
  }) => Promise<void>;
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

  const leaseEpoch = params.fence.kind === "lease" ? params.fence.epoch : null;
  const reviewLens = resolveReviewLens(payload.reviewLens);

  try {
    if (params.closeOwnVerdict) {
      await params.closeOwnVerdict({ payload, reviewLens, leaseEpoch });
    } else {
      const outcome: OwnVerdictOutcome = payload.outcome;
      await reviewVerdict({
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
        summaryCommentId: payload.summaryCommentId,
      }).close(outcome);
    }

    if (payload.reviewEvent) {
      if (params.publishReviewEvent) {
        await params.publishReviewEvent({
          event: payload.reviewEvent.event,
          commitId: payload.reviewEvent.commitId,
          operationKey: payload.reviewEvent.operationKey,
          blockingCount: payload.reviewEvent.blockingCount,
          reason: payload.reviewEvent.reason,
          summaryUrl: payload.reviewEvent.summaryUrl,
          reviewLens,
          leaseEpoch,
        });
      } else {
        await publishReviewVerdictEvent({
          prSurface: params.prSurface,
          event: payload.reviewEvent.event,
          headSha: payload.reviewEvent.commitId,
          workItemId: row.workItemId,
          pool: params.pool,
          leaseEpoch,
          operationKey: payload.reviewEvent.operationKey,
          blockingCount: payload.reviewEvent.blockingCount,
          reason: payload.reviewEvent.reason,
          summaryUrl: payload.reviewEvent.summaryUrl,
        });
      }
    }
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

  await store.markVerdictProjectionProjected(params.pool, {
    workItemId: row.workItemId,
    projectionKind: row.projectionKind,
    payloadHash: row.payloadHash,
    fence: params.fence,
  });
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
  readonly createPrSurface: (core: AgentWorkItemCore) => Promise<PrSurface | null>;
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
      const core = await getWorkItemCore(params.pool, row.workItemId);
      if (core == null || core.headSha === DEFERRED_HEAD_SHA) {
        await store.markVerdictProjectionSuperseded(params.pool, {
          workItemId: row.workItemId,
          projectionKind: row.projectionKind,
          fence: fenceForEpoch(null),
        });
        continue;
      }
      const prSurface = await params.createPrSurface(core);
      if (prSurface == null) continue;
      const result = await projectVerdictOutboxRow({
        pool: params.pool,
        store,
        prSurface,
        row,
        owner: core.owner,
        repo: core.repo,
        prNumber: core.prNumber,
        fence: fenceForEpoch(null),
      });
      if (result.kind === "projected") projected += 1;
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
