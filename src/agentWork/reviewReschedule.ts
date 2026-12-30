import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import { inTransaction, pgBossDb } from "../db/postgres.ts";
import { AppError, errorMessage, isAppError } from "../errors/appError.ts";
import { logError, logInfo } from "../evlog.ts";
import { isKnownNoAcceptanceMutationError } from "../github/githubErrors.ts";
import type { PrSurface } from "../github/prSurface.ts";
import {
  decodeProgressComment,
  recoverMarkedProgressComment,
} from "../github/prSurfaceMutation.ts";
import { loadFindingInventoryOrUnavailable } from "../review/findingMarker.ts";
import {
  buildFindingView,
  findingCheck,
  renderFindingsSection,
  type FindingCheck,
} from "../review/findingLifecycle.ts";
import type { ReviewPreflightMetadata } from "../review/placement.ts";
import { tryPublishCloseOutcomeReview } from "../review/publish/reviewPublish.ts";
import { createReviewSummaryComment } from "../review/publish/reviewPublish.ts";
import { REVIEW_SUMMARY_SENTINEL, type ReviewMode } from "../review/reviewSchema.ts";
import { evaluateTrivialChangeExemption } from "../review/run/reviewRunSetup.ts";
import { renderLightweightReviewCompletion } from "../review/run/reviewRender.ts";
import { resolveReviewWallClockMs } from "../review/run/reviewRender.ts";
import { snapshotReviewRunMetrics } from "../review/run/reviewRunMetrics.ts";
import { sanitizeLogMessage } from "../security/redact.ts";
import {
  ACK_QUEUE,
  DEFERRED_HEAD_SHA,
  REVIEW_QUEUE,
  REVIEW_SUMMARY_BODY_MAX_CHARS,
} from "../settings/index.ts";
import {
  acquireAutoWorkIntakeLock,
  loadReviewLifecycle,
  transferProgressCommentOwnership,
} from "./intake/workItemRepository.ts";
import { lockPrActorLeaseForUpdate } from "./prActorLease.ts";
import { loadRenderableHeadCi, requestHeadCiProjection } from "./prHeadCiState.ts";
import {
  createPublishContext,
  operationIntentMarker,
  publishOnce,
  reviewSummaryOperationKey,
} from "./publishOnce.ts";
import { getSummaryCommentGithubId } from "./publishRecordRepository.ts";
import { summaryCommentVerdictMeta } from "./reviewVerdict.ts";
import {
  installationGroupId,
  type AckJobData,
  type AgentWorkItem,
  type PushFollowUp,
  type ReviewJobData,
  type ReviewWorkItem,
  type ReviewWorkPayload,
  type StaleHeadReplacement,
} from "./types.ts";
import { parseWorkItemPayload, STALE_HEAD_REPLACEMENT_ID_SQL } from "./workItemStateRepository.ts";
import { getWorkItem, markQueuedWorkCancelled, shouldSkipWork } from "./workItemStateRepository.ts";
import { fenceForEpoch } from "./writeFence.ts";

export type StaleReviewRescheduleResult = {
  readonly kind: "rescheduled";
  readonly replacementWorkItemId: string;
  readonly afterComplete: (boss: PgBoss) => Promise<void>;
};

export type LightweightAutoReviewResult =
  | { readonly handled: false }
  | { readonly handled: true; readonly published: false; readonly reason: "skipped" }
  | {
      readonly handled: true;
      readonly published: true;
      readonly summaryId: number | string;
      readonly check: FindingCheck;
    };

const PUSH_FOLLOW_UP_ID_SQL = `payload->'pushFollowUp'->>'replacementWorkItemId'`;

export function isStaleHeadParentNotReschedulable(error: unknown): boolean {
  return isAppError(error) && error.code === "agent_work.stale_head_parent_not_reschedulable";
}

export function isStaleHeadReplacementExhausted(error: unknown): boolean {
  return isAppError(error) && error.code === "review.stale_head_replacement_exhausted";
}

export function staleHeadReplacementExhaustedError(item: ReviewWorkItem): AppError {
  return new AppError({
    domain: "review",
    kind: "stale_head_replacement_exhausted",
    message: "Stale-head replacement went stale again. Run /review to retry on the latest head.",
    context: { workItemId: item.id, resourceKey: item.resourceKey },
  });
}

async function cancelPendingReplacement(
  pool: Pool,
  parent: ReviewWorkItem,
  error: unknown,
  select: (
    payload: ReviewWorkPayload,
  ) => { readonly replacementWorkItemId?: string; readonly state?: string } | undefined,
  label: string,
) {
  let replacementWorkItemId: string | undefined;
  try {
    const current = await getWorkItem(pool, parent.id);
    const marker = current?.type === "review" ? select(current.payload) : undefined;
    if (!marker?.replacementWorkItemId || marker.state === "enqueued") return;
    replacementWorkItemId = marker.replacementWorkItemId;
    if (!(await markQueuedWorkCancelled(pool, replacementWorkItemId, error))) {
      throw new AppError({
        domain: "agent_work",
        kind: "replacement_cancel_rejected",
        message: `${label} cancellation was not confirmed.`,
        context: { workItemId: parent.id, replacementWorkItemId },
      });
    }
  } catch (cancelError) {
    logError(
      "agent_work_replacement_cancel_failed",
      {
        type: "review",
        workItemId: parent.id,
        replacementWorkItemId,
        message: sanitizeLogMessage(errorMessage(cancelError)),
      },
      cancelError,
    );
    throw cancelError;
  }
}

export function cancelPendingStaleHeadReplacement(
  pool: Pool,
  parent: ReviewWorkItem,
  error: unknown,
) {
  return cancelPendingReplacement(
    pool,
    parent,
    error,
    (p) => p.staleHeadReplacement,
    "Stale-head replacement",
  );
}

export function cancelPendingPushFollowUp(pool: Pool, parent: ReviewWorkItem, error: unknown) {
  return cancelPendingReplacement(pool, parent, error, (p) => p.pushFollowUp, "Push follow-up");
}

async function ensureDeterministicJob(
  boss: PgBoss,
  queue: string,
  data: ReviewJobData | AckJobData,
  options: Parameters<PgBoss["send"]>[2],
  db: ReturnType<typeof pgBossDb>,
) {
  if ((await boss.findJobs(queue, { db, id: data.workItemId })).length > 0) return;
  if ((await boss.send(queue, data, options)) != null) return;
  throw new AppError({
    domain: "agent_work",
    kind: "reschedule_enqueue_failed",
    message: `pg-boss did not enqueue missing ${queue} job for stale-head replacement ${data.workItemId}`,
    context: { queue, workItemId: data.workItemId },
  });
}

async function writeReplacementJobs(
  client: PoolClient,
  boss: PgBoss,
  item: ReviewWorkItem,
  params: {
    readonly workItemId: string;
    readonly headSha: string;
    readonly source: ReviewWorkItem["source"];
    readonly webhookEventId: string | null;
    readonly markEnqueued: () => Promise<void>;
  },
) {
  const db = pgBossDb(client);
  const correlation = params.webhookEventId ? { webhookEventId: params.webhookEventId } : {};
  const group = { id: installationGroupId(item.installationId) };
  await ensureDeterministicJob(
    boss,
    REVIEW_QUEUE,
    { kind: "review", workItemId: params.workItemId, ...correlation },
    { db, id: params.workItemId, group },
    db,
  );
  await ensureDeterministicJob(
    boss,
    ACK_QUEUE,
    {
      kind: "ack",
      workItemId: params.workItemId,
      installationId: item.installationId,
      owner: item.owner,
      repo: item.repo,
      prNumber: item.prNumber,
      targets: [],
      progress: { lens: item.reviewLens, headSha: params.headSha, source: params.source },
      ...correlation,
    },
    { db, id: params.workItemId, priority: 100, group },
    db,
  );
  await params.markEnqueued();
}

async function markStaleHeadReplacementEnqueued(
  client: PoolClient,
  parentId: string,
  replacementWorkItemId: string,
) {
  await client.query(
    `UPDATE agent_work_items
        SET payload = (payload - 'staleHeadReplacementWorkItemId' - 'staleHeadReplacementEnqueued') || $2::jsonb,
            updated_at = now()
      WHERE id = $1 AND ${STALE_HEAD_REPLACEMENT_ID_SQL} = $3`,
    [
      parentId,
      JSON.stringify({
        staleHeadReplacement: {
          replacementWorkItemId,
          state: "enqueued",
        } satisfies StaleHeadReplacement,
      }),
      replacementWorkItemId,
    ],
  );
}

export async function createReviewRescheduleWorkItem(
  pool: Pool,
  item: ReviewWorkItem,
  leaseEpoch: number,
  boss?: PgBoss,
): Promise<{ readonly replacementWorkItemId: string; readonly headSha: string }> {
  return inTransaction(pool, async (client) => {
    await acquireAutoWorkIntakeLock(client, { kind: "review", resourceKey: item.resourceKey });
    const lifecycle = await loadReviewLifecycle(client, item.resourceKey);
    if (lifecycle?.state === "closed" || lifecycle?.state === "merged") {
      throw new AppError({
        domain: "agent_work",
        kind: "stale_head_parent_not_reschedulable",
        message: `Pull request is ${lifecycle.state}; stale-head replacement is not permitted`,
        context: { workItemId: item.id, resourceKey: item.resourceKey },
      });
    }
    await lockPrActorLeaseForUpdate(client, item.id, leaseEpoch);
    const parentLive = await client.query<{ id: string }>(
      `SELECT id FROM agent_work_items
        WHERE id = $1 AND status = 'running' AND cancel_requested_at IS NULL FOR UPDATE`,
      [item.id],
    );
    if ((parentLive.rowCount ?? 0) === 0) {
      throw new AppError({
        domain: "agent_work",
        kind: "stale_head_parent_not_reschedulable",
        message: `Parent review ${item.id} is no longer running for stale-head reschedule`,
        context: { workItemId: item.id },
      });
    }

    let replacementWorkItemId = item.payload.staleHeadReplacement?.replacementWorkItemId;
    if (!replacementWorkItemId) {
      replacementWorkItemId = crypto.randomUUID();
      const updated = await client.query<{ replacement_id: string }>(
        `UPDATE agent_work_items
            SET payload = (payload - 'staleHeadReplacementWorkItemId' - 'staleHeadReplacementEnqueued') || $2::jsonb,
                updated_at = now()
          WHERE id = $1 AND ${STALE_HEAD_REPLACEMENT_ID_SQL} IS NULL
          RETURNING ${STALE_HEAD_REPLACEMENT_ID_SQL} AS replacement_id`,
        [
          item.id,
          JSON.stringify({
            staleHeadReplacement: {
              replacementWorkItemId,
              state: "pending-enqueue",
            } satisfies StaleHeadReplacement,
          }),
        ],
      );
      if ((updated.rowCount ?? 0) === 0) {
        const refreshed = await getWorkItem(client, item.id);
        const persistedId =
          refreshed?.type === "review"
            ? refreshed.payload.staleHeadReplacement?.replacementWorkItemId
            : undefined;
        if (!persistedId) {
          throw new AppError({
            domain: "agent_work",
            kind: "stale_head_marker_persist_failed",
            message: `Failed to persist stale-head replacement marker for work item ${item.id}`,
            context: { workItemId: item.id },
          });
        }
        replacementWorkItemId = persistedId;
      } else if (updated.rows[0]) {
        replacementWorkItemId = updated.rows[0].replacement_id;
      }
    }

    const { staleHeadReplacement: _ignored, ...replacementBase } = item.payload;
    const nextPayload: ReviewWorkPayload = {
      ...replacementBase,
      source: item.source,
      staleHeadRescheduled: true,
    };
    const insertResult = await client.query<{ head_sha: string }>(
      `INSERT INTO agent_work_items (
         id, webhook_event_id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, priority, payload
       )
       VALUES ($1, $2, 'review', $3, 'queued', $4, $5, $6, $7, $8, $9, $10, 0, $11::jsonb)
       ON CONFLICT (id) DO UPDATE SET
         payload = EXCLUDED.payload || agent_work_items.payload, updated_at = now()
       RETURNING head_sha`,
      [
        replacementWorkItemId,
        item.webhookEventId,
        item.source,
        item.owner,
        item.repo,
        item.prNumber,
        item.installationId,
        DEFERRED_HEAD_SHA,
        item.reviewLens,
        item.resourceKey,
        JSON.stringify(nextPayload),
      ],
    );
    await transferProgressCommentOwnership(client, {
      workItemId: replacementWorkItemId,
      resourceKey: item.resourceKey,
      reviewLens: item.reviewLens,
    });
    const headSha = insertResult.rows[0]?.head_sha ?? DEFERRED_HEAD_SHA;
    if (boss) {
      await writeReplacementJobs(client, boss, item, {
        workItemId: replacementWorkItemId,
        headSha,
        source: item.source,
        webhookEventId: item.webhookEventId,
        markEnqueued: () =>
          markStaleHeadReplacementEnqueued(client, item.id, replacementWorkItemId),
      });
    }
    return { replacementWorkItemId, headSha };
  });
}

export async function buildStaleReviewRescheduleResult(
  pool: Pool,
  item: ReviewWorkItem,
  leaseEpoch: number,
  boss: PgBoss,
): Promise<StaleReviewRescheduleResult> {
  const replacement = await createReviewRescheduleWorkItem(pool, item, leaseEpoch, boss);
  return {
    kind: "rescheduled",
    replacementWorkItemId: replacement.replacementWorkItemId,
    afterComplete: async () => {},
  };
}

export async function tryBuildStaleReviewRescheduleResult(
  pool: Pool,
  item: ReviewWorkItem,
  leaseEpoch: number,
  boss: PgBoss,
): Promise<StaleReviewRescheduleResult | null> {
  try {
    return await buildStaleReviewRescheduleResult(pool, item, leaseEpoch, boss);
  } catch (error) {
    if (isStaleHeadParentNotReschedulable(error)) return null;
    throw error;
  }
}

export async function enqueueReviewReschedule(
  pool: Pool,
  boss: PgBoss,
  item: ReviewWorkItem,
  workItemId: string,
  replacementHeadSha: string,
  leaseEpoch: number,
) {
  await inTransaction(pool, async (client) => {
    await lockPrActorLeaseForUpdate(client, item.id, leaseEpoch);
    await writeReplacementJobs(client, boss, item, {
      workItemId,
      headSha: replacementHeadSha,
      source: item.source,
      webhookEventId: item.webhookEventId,
      markEnqueued: () => markStaleHeadReplacementEnqueued(client, item.id, workItemId),
    });
  });
  logInfo("review_stale_head_rescheduled", {
    owner: item.owner,
    repo: item.repo,
    pr: item.prNumber,
    reviewLens: item.reviewLens,
    previousWorkItemId: item.id,
    replacementWorkItemId: workItemId,
    previousHeadSha: item.headSha,
    replacementHeadSha,
  });
}

export async function schedulePushFollowUp(args: {
  readonly pool: Pool;
  readonly item: ReviewWorkItem;
  readonly payload: ReviewWorkPayload;
  readonly reviewCadence: "once" | "every_push";
  readonly prSurface: { getHeadSha(): Promise<string> };
  readonly boundHeadSha: string;
  readonly leaseEpoch: number | null;
  readonly pullRequestClosed: boolean;
  readonly boss: PgBoss;
}): Promise<StaleReviewRescheduleResult | null> {
  if (
    args.reviewCadence !== "every_push" ||
    args.payload.source !== "slash" ||
    args.payload.staleHeadReplacement != null ||
    args.leaseEpoch == null ||
    args.pullRequestClosed
  ) {
    return null;
  }
  if ((await args.prSurface.getHeadSha()) === args.boundHeadSha) return null;
  const leaseEpoch = args.leaseEpoch;
  const created = await inTransaction(args.pool, async (client) => {
    await acquireAutoWorkIntakeLock(client, { kind: "review", resourceKey: args.item.resourceKey });
    const lifecycle = await loadReviewLifecycle(client, args.item.resourceKey);
    if (lifecycle?.state === "closed" || lifecycle?.state === "merged") return null;
    try {
      await lockPrActorLeaseForUpdate(client, args.item.id, leaseEpoch);
    } catch (error) {
      if (isAppError(error) && error.code === "agent_work.pr_actor_lease_lost") return null;
      throw error;
    }
    const parent = await client.query<{ payload: unknown }>(
      `SELECT payload FROM agent_work_items
        WHERE id = $1 AND status = 'running' AND cancel_requested_at IS NULL FOR UPDATE`,
      [args.item.id],
    );
    const parentRow = parent.rows[0];
    if ((parent.rowCount ?? 0) === 0 || !parentRow) return null;
    const payload = parseWorkItemPayload("review", parentRow.payload);
    const followUp = payload.pushFollowUp;
    if (payload.source !== "slash" || payload.staleHeadReplacement != null || !followUp)
      return null;
    if (followUp.state === "enqueued" && followUp.replacementWorkItemId) {
      return { replacementWorkItemId: followUp.replacementWorkItemId };
    }

    let replacementWorkItemId = followUp.replacementWorkItemId;
    if (!replacementWorkItemId) {
      replacementWorkItemId = crypto.randomUUID();
      const updated = await client.query<{ replacement_id: string }>(
        `UPDATE agent_work_items SET payload = payload || $2::jsonb, updated_at = now()
          WHERE id = $1 AND ${PUSH_FOLLOW_UP_ID_SQL} IS NULL
          RETURNING ${PUSH_FOLLOW_UP_ID_SQL} AS replacement_id`,
        [
          args.item.id,
          JSON.stringify({
            pushFollowUp: {
              webhookEventId: followUp.webhookEventId,
              replacementWorkItemId,
              state: "pending-enqueue",
            } satisfies PushFollowUp,
          }),
        ],
      );
      if ((updated.rowCount ?? 0) === 0) {
        const refreshed = await getWorkItem(client, args.item.id);
        const persistedId =
          refreshed?.type === "review"
            ? refreshed.payload.pushFollowUp?.replacementWorkItemId
            : undefined;
        if (!persistedId) return null;
        replacementWorkItemId = persistedId;
      } else if (updated.rows[0]) {
        replacementWorkItemId = updated.rows[0].replacement_id;
      }
    }

    const {
      pushFollowUp: _f,
      staleHeadReplacement: _r,
      staleHeadRescheduled: _s,
      ...rest
    } = payload;
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO agent_work_items (
         id, webhook_event_id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, priority, payload
       )
       VALUES ($1, $2, 'review', 'auto', 'queued', $3, $4, $5, $6, $7, $8, $9, 0, $10::jsonb)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [
        replacementWorkItemId,
        followUp.webhookEventId,
        args.item.owner,
        args.item.repo,
        args.item.prNumber,
        args.item.installationId,
        DEFERRED_HEAD_SHA,
        args.item.reviewLens,
        args.item.resourceKey,
        JSON.stringify({ ...rest, source: "auto" } satisfies ReviewWorkPayload),
      ],
    );
    if ((inserted.rowCount ?? 0) > 0) {
      await transferProgressCommentOwnership(client, {
        workItemId: replacementWorkItemId,
        resourceKey: args.item.resourceKey,
        reviewLens: args.item.reviewLens,
      });
    }
    await writeReplacementJobs(client, args.boss, args.item, {
      workItemId: replacementWorkItemId,
      headSha: DEFERRED_HEAD_SHA,
      source: "auto",
      webhookEventId: followUp.webhookEventId,
      markEnqueued: async () => {
        await client.query(
          `UPDATE agent_work_items SET payload = payload || $2::jsonb, updated_at = now()
            WHERE id = $1 AND ${PUSH_FOLLOW_UP_ID_SQL} = $3`,
          [
            args.item.id,
            JSON.stringify({
              pushFollowUp: {
                webhookEventId: followUp.webhookEventId,
                replacementWorkItemId,
                state: "enqueued",
              } satisfies PushFollowUp,
            }),
            replacementWorkItemId,
          ],
        );
      },
    });
    return { replacementWorkItemId };
  });
  if (!created) return null;
  logInfo("review_push_follow_up_scheduled", {
    owner: args.item.owner,
    repo: args.item.repo,
    pr: args.item.prNumber,
    reviewLens: args.item.reviewLens,
    previousWorkItemId: args.item.id,
    replacementWorkItemId: created.replacementWorkItemId,
    previousHeadSha: args.item.headSha,
    replacementHeadSha: DEFERRED_HEAD_SHA,
  });
  return {
    kind: "rescheduled",
    replacementWorkItemId: created.replacementWorkItemId,
    afterComplete: async () => {},
  };
}

export async function tryLightweightAutoReviewCompletion(
  pool: Pool,
  params: {
    item: AgentWorkItem;
    reviewLens: ReviewMode;
    prSurface: PrSurface;
    preflight: ReviewPreflightMetadata;
    model: string;
    leaseEpoch: number | null;
    boss?: PgBoss;
    checkFailSeverity: "P0" | "P1" | "P2" | "P3";
    botUserId?: number;
  },
): Promise<LightweightAutoReviewResult> {
  if (params.item.source !== "auto") return { handled: false };
  if (
    !evaluateTrivialChangeExemption({
      files: params.preflight.files,
      truncated: params.preflight.truncated,
    }).exempt
  ) {
    return { handled: false };
  }
  if (await shouldSkipWork(pool, params.item)) {
    return { handled: true, published: false, reason: "skipped" };
  }

  const metricsSnapshot = snapshotReviewRunMetrics();
  const renderedCi = await loadRenderableHeadCi(
    pool,
    params.item.owner,
    params.item.repo,
    params.item.headSha,
    params.item.installationId,
  );
  const findingView = buildFindingView(
    await loadFindingInventoryOrUnavailable(params.prSurface, {
      renames: new Map(),
      deletedPaths: new Set(),
      ...(params.botUserId != null ? { botUserId: params.botUserId } : {}),
    }),
    { kind: "not_reviewed" },
    params.checkFailSeverity,
  );
  const rawCheck = findingCheck(findingView);
  const check =
    rawCheck.conclusion === "success" ? { ...rawCheck, conclusion: "neutral" as const } : rawCheck;
  const footer = {
    headSha: params.item.headSha,
    durationMs: resolveReviewWallClockMs({
      metricsStartedAtMs: metricsSnapshot?.startedAtMs,
      endedAtMs: Date.now(),
    }),
    model: params.model,
  };
  const ciOptions = { ciSummary: renderedCi.summary, ciVersion: renderedCi.version };
  const operationKey = reviewSummaryOperationKey(params.item.resourceKey, params.reviewLens);
  const operationMarker = operationIntentMarker(operationKey, params.item.id);
  const findingsBudget =
    REVIEW_SUMMARY_BODY_MAX_CHARS -
    `${renderLightweightReviewCompletion(footer, ciOptions)}\n${operationMarker}`.length -
    2;
  const bodyWithMarker = `${renderLightweightReviewCompletion(footer, {
    ...ciOptions,
    findingsSection: renderFindingsSection(findingView, findingsBudget),
  })}\n${operationMarker}`;
  const storedId = await getSummaryCommentGithubId(
    pool,
    params.item.resourceKey,
    params.reviewLens,
  );
  const knownExisting = await params.prSurface.resolveProgressComment(
    REVIEW_SUMMARY_SENTINEL,
    storedId,
  );
  const summary = await publishOnce<{
    readonly id: number;
    readonly updated: boolean;
    readonly skipped?: true;
  }>({
    decodeResult: decodeProgressComment,
    fence: fenceForEpoch(params.leaseEpoch),
    client: pool,
    workItemId: params.item.id,
    operationKey,
    mutationKind: "github.review_summary_comment",
    leaseEpoch: params.leaseEpoch,
    detail: {
      step: "summary_comment",
      resourceKey: params.item.resourceKey,
      reviewLens: params.reviewLens,
      operationMarker,
    },
    recover: () =>
      recoverMarkedProgressComment(params.prSurface, {
        operationMarker,
        sentinel: REVIEW_SUMMARY_SENTINEL,
        knownExistingId: knownExisting?.id,
      }),
    isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
    mutate: () =>
      createReviewSummaryComment({
        prSurface: params.prSurface,
        reviewLens: params.reviewLens,
        coordination: {
          pool,
          resourceKey: params.item.resourceKey,
          workItemId: params.item.id,
          leaseEpoch: params.leaseEpoch,
        },
      }).conclude({
        body: bodyWithMarker,
        hintCommentId: knownExisting?.id ?? storedId,
        ciHeadSha: params.item.headSha,
        ciVersion: renderedCi.version,
      }),
  });
  if (summary.skipped === true) {
    return { handled: true, published: false, reason: "skipped" };
  }
  await requestHeadCiProjection(
    params.boss,
    {
      installationId: params.item.installationId,
      owner: params.item.owner,
      repo: params.item.repo,
      headSha: params.item.headSha,
    },
    { kind: "when_due", pool, renderedVersion: renderedCi.version },
  );
  await createPublishContext(pool, {
    workItemId: params.item.id,
    resourceKey: params.item.resourceKey,
    reviewLens: params.reviewLens,
    step: "summary_comment",
    githubId: summary.id,
    detail: {
      lightweightCompletion: true,
      trivialReason: "docs_only",
      ...summaryCommentVerdictMeta({
        kind: "published",
        conclusion: check.conclusion,
        checkFailSeverity: params.checkFailSeverity,
      }),
    },
    leaseEpoch: params.leaseEpoch,
  }).record();
  await tryPublishCloseOutcomeReview({
    prSurface: params.prSurface,
    outcome: { kind: "published", ...check },
    headSha: params.item.headSha,
    summaryCommentId: summary.id,
    workItemId: params.item.id,
    pool,
    leaseEpoch: params.leaseEpoch,
    owner: params.item.owner,
    repo: params.item.repo,
    prNumber: params.item.prNumber,
  });
  return { handled: true, published: true, summaryId: summary.id, check };
}
