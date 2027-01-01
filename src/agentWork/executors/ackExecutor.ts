import {
  productionInstallationSurface,
  resolveInstallationPolicy,
} from "../installationSurface.ts";
import { unfencedSurface } from "../writeFence.ts";
import { operationIntentMarker } from "../publishOnce.ts";
import {
  type Config,
  DEFERRED_HEAD_SHA,
  GITHUB_REACTION_EYES,
  GITHUB_REACTION_PLUS_ONE,
  type GithubReactionContent,
} from "../../settings/index.ts";
import type { Pool, PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import { logWarn } from "../../evlog.ts";
import { createReviewSummaryComment } from "../../review/publish/reviewPublish.ts";
import { getProgressCommentOwner } from "../publishRecordRepository.ts";
import {
  getReviewQueuePosition,
  getWorkItemCore,
  type ReviewQueuePosition,
} from "../workItemStateRepository.ts";
import { closeReviewVerdictsForWorkItems, reviewVerdict } from "../reviewVerdict.ts";
import { loadRenderableHeadCi, requestHeadCiProjection } from "../prHeadCiState.ts";
import {
  renderReviewCancelledNotice,
  renderReviewAwaitingApprovalNotice,
  renderReviewProgressComment,
} from "../../review/run/reviewRender.ts";
import type { ReviewMode } from "../../review/reviewSchema.ts";
import { ACTIVE_WORK_STATUSES, prResourceKey, type AckJobData } from "../types.ts";
import { canPublishApprovalNotice } from "../intake/workItemRepository.ts";
import { errorMessage } from "../../errors/appError.ts";
import type { ReviewCapabilityPolicy } from "../../github/installationCapabilities.ts";

export async function canAckPublishProgress(
  pool: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly resourceKey: string;
    readonly reviewLens: ReviewMode;
  },
): Promise<boolean> {
  const workItem = await getWorkItemCore(pool as Pool, params.workItemId);
  if (
    workItem == null ||
    workItem.cancelRequestedAt != null ||
    !(ACTIVE_WORK_STATUSES as readonly string[]).includes(workItem.status)
  ) {
    return false;
  }
  const owner = await getProgressCommentOwner(pool, params.resourceKey, params.reviewLens);
  if (owner != null && owner.workItemId !== params.workItemId) {
    return false;
  }
  return true;
}

type AckInstallation = Awaited<ReturnType<typeof productionInstallationSurface.token>>;

async function ackPrSurface(
  cfg: Config,
  data: Pick<AckJobData, "installationId" | "owner" | "repo" | "prNumber">,
  installation?: AckInstallation,
  capabilities?: ReviewCapabilityPolicy,
) {
  return productionInstallationSurface.create({
    cfg,
    installationId: data.installationId,
    owner: data.owner,
    repo: data.repo,
    prNumber: data.prNumber,
    installation,
    capabilities,
    mutationBoundary: unfencedSurface(),
  });
}

type AckPrSurface = Awaited<ReturnType<typeof ackPrSurface>>;

async function publishAckProgress(
  cfg: Config,
  pool: Pool,
  data: AckJobData & { readonly progress: NonNullable<AckJobData["progress"]> },
  prSurface: AckPrSurface,
  resourceKey: string,
  boss?: PgBoss,
) {
  if ((prSurface.capabilities?.access("commentsWrite") ?? "available") !== "available") return;
  const deferredHead = data.progress.headSha === DEFERRED_HEAD_SHA;
  const headSha = deferredHead ? await prSurface.getHeadSha() : data.progress.headSha;
  const [rendered, queuePosition] = await Promise.all([
    loadRenderableHeadCi(pool, data.owner, data.repo, headSha, data.installationId),
    data.workItemId == null
      ? Promise.resolve<ReviewQueuePosition | null>(null)
      : getReviewQueuePosition(pool, data.workItemId).catch((e: unknown) => {
          logWarn("ack_queue_position_failed", {
            workItemId: data.workItemId,
            message: errorMessage(e),
          });
          return null;
        }),
  ]);
  const ciSummary = rendered.summary;
  const body = renderReviewProgressComment({
    mode: data.progress.lens,
    headSha,
    source: data.progress.source,
    ciSummary,
    ciVersion: rendered.version,
    queuePosition,
    progressRevision: 0,
    progressWorkItemId: data.workItemId,
  });
  const progressWorkItemId = data.workItemId;
  const progressLens = data.progress.lens;
  const progressResult = await createReviewSummaryComment({
    prSurface,
    reviewLens: progressLens,
    coordination: { pool, resourceKey, workItemId: progressWorkItemId },
  }).tick({
    body,
    progressRevision: 0,
    ciHeadSha: headSha,
    ciVersion: rendered.version,
    ...(progressWorkItemId != null
      ? {
          shouldPublish: (client) =>
            canAckPublishProgress(client, {
              workItemId: progressWorkItemId,
              resourceKey,
              reviewLens: progressLens,
            }),
        }
      : {}),
  });
  if (progressResult.skipped && progressWorkItemId != null) {
    return;
  }
  await Promise.all([
    requestHeadCiProjection(
      boss,
      { installationId: data.installationId, owner: data.owner, repo: data.repo, headSha },
      { kind: "when_due", pool, renderedVersion: rendered.version },
    ),
    data.workItemId && !deferredHead
      ? reviewVerdict({
          pool,
          commitStatusEnabled: cfg.features.commitStatus,
          summaryCommentId: null,
          prSurface,
          owner: data.owner,
          repo: data.repo,
          prNumber: data.prNumber,
          headSha,
          workItemId: data.workItemId,
          resourceKey,
          reviewLens: data.progress.lens,
        }).pending()
      : Promise.resolve(),
  ]);
}

async function publishCancelProgress(
  cfg: Config,
  pool: Pool,
  data: AckJobData & { readonly cancelProgress: NonNullable<AckJobData["cancelProgress"]> },
  prSurface: AckPrSurface,
  resourceKey: string,
) {
  const commentsAvailable =
    (prSurface.capabilities?.access("commentsWrite") ?? "available") === "available";
  const body = renderReviewCancelledNotice({
    attribution: data.cancelProgress.attribution,
    progressRevision: 7,
    progressWorkItemId: data.cancelProgress.workItemId,
  });

  if (commentsAvailable) {
    try {
      await createReviewSummaryComment({
        prSurface,
        reviewLens: "review",
        coordination: { pool, resourceKey, workItemId: data.cancelProgress.workItemId },
      }).conclude({ body });
    } catch (error) {
      logWarn("ack_cancel_comment_failed", {
        workItemId: data.cancelProgress.workItemId,
        resourceKey,
        message: errorMessage(error),
      });
    }
  }

  const cancelledWorkItemIds = data.cancelProgress.cancelledWorkItemIds ?? [
    data.cancelProgress.workItemId,
  ];

  await closeReviewVerdictsForWorkItems(pool, {
    prSurface,
    owner: data.owner,
    repo: data.repo,
    prNumber: data.prNumber,
    workItemIds: cancelledWorkItemIds,
    commitStatusEnabled: cfg.features.commitStatus,
    outcome: { kind: "cancelled" },
  });
}

export async function executeAckJob(cfg: Config, pool: Pool, data: AckJobData, boss?: PgBoss) {
  if (data.commenterId != null) {
    try {
      const bot = await productionInstallationSurface.botIdentity(cfg);
      if (bot.userId === data.commenterId) return;
    } catch (e) {
      logWarn("ack_bot_identity_check_failed", {
        message: errorMessage(e),
      });
    }
  }
  const resolved = await resolveInstallationPolicy({
    cfg,
    pool,
    installationSurface: productionInstallationSurface,
    scope: { installationId: data.installationId, owner: data.owner, repo: data.repo },
  });
  if (
    resolved.observation.availability.pullRequestsRead === "denied" ||
    resolved.observation.availability.contentsRead === "denied"
  )
    return;
  const prSurface = await ackPrSurface(cfg, data, resolved.installation, resolved.policy);
  const resourceKey = prResourceKey(data.owner, data.repo, data.prNumber);

  if (!data.awaitingApproval && !data.closedApproval) {
    await reactBestEffort(prSurface, data.targets, GITHUB_REACTION_EYES);
  }

  if (
    (data.awaitingApproval || data.closedApproval) &&
    (prSurface.capabilities?.access("commentsWrite") ?? "available") === "available"
  ) {
    await createReviewSummaryComment({
      prSurface,
      reviewLens: "review",
      coordination: { pool, resourceKey },
    }).tick({
      body: data.closedApproval
        ? renderReviewCancelledNotice({ attribution: data.closedApproval, progressRevision: 1 })
        : renderReviewAwaitingApprovalNotice(data.awaitingApprovalMaintainerOnly === true),
      progressRevision: data.closedApproval ? 1 : 0,
      shouldPublish: (client) =>
        canPublishApprovalNotice(
          client,
          resourceKey,
          data.closedApproval ? "withdrawn" : "awaiting",
        ),
    });
  }

  if (data.cancelProgress) {
    try {
      await publishCancelProgress(
        cfg,
        pool,
        { ...data, cancelProgress: data.cancelProgress },
        prSurface,
        resourceKey,
      );
    } catch (error) {
      logWarn("ack_cancel_progress_failed", {
        workItemId: data.cancelProgress.workItemId,
        resourceKey,
        message: errorMessage(error),
      });
    }
  }

  if (data.progress) {
    const progressData = { ...data, progress: data.progress };
    if (data.workItemId != null) {
      const mayPublish = await canAckPublishProgress(pool, {
        workItemId: data.workItemId,
        resourceKey,
        reviewLens: progressData.progress.lens,
      });
      if (!mayPublish) {
        logWarn("ack_progress_skipped_stale_owner", {
          workItemId: data.workItemId,
          resourceKey,
          reviewLens: progressData.progress.lens,
        });
      } else {
        await publishAckProgress(cfg, pool, progressData, prSurface, resourceKey, boss);
      }
    } else {
      await publishAckProgress(cfg, pool, progressData, prSurface, resourceKey, boss);
    }
  }

  if (
    data.reply &&
    (prSurface.capabilities?.access("commentsWrite") ?? "available") === "available"
  ) {
    const reply = data.reply;
    if (reply.target.kind === "prConversation" && data.webhookEventId != null) {
      const marker = operationIntentMarker(
        `ack:reply:${data.webhookEventId}`,
        data.workItemId ?? data.webhookEventId,
      );
      const existing = await prSurface.findProgressComment(marker);
      if (existing == null) {
        await prSurface.replyAt(reply.target, `${reply.body}\n\n${marker}`);
      }
    } else {
      await prSurface.replyAt(reply.target, reply.body);
    }
  }

  if (data.reply && data.workItemId == null) {
    await reactBestEffort(prSurface, data.targets, GITHUB_REACTION_PLUS_ONE);
  }
}

async function reactBestEffort(
  prSurface: Awaited<ReturnType<typeof ackPrSurface>>,
  targets: AckJobData["targets"],
  reaction: GithubReactionContent,
) {
  if ((prSurface.capabilities?.access("reactionsWrite") ?? "available") !== "available") return;
  try {
    await prSurface.setAcknowledgementReaction(targets, reaction);
  } catch (error) {
    logWarn("ack_reaction_failed", { reaction, message: errorMessage(error) });
  }
}
