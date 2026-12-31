import type { WorkExecution, WorkExecutionDependencies } from "../durableJob.ts";
import { productionInstallationSurface } from "../installationSurface.ts";
import { createPublishContext } from "../publishOnce.ts";
import { createFeaturePiSession } from "../../agent/runtime/featureSession.ts";
import { createReviewSummaryComment } from "../../review/publish/reviewPublish.ts";
import { renderFailureNoticeWithFindings } from "../../review/run/reviewRender.ts";
import { loadFindingInventoryOrUnavailable } from "../../review/findingMarker.ts";
import { buildFindingView } from "../../review/findingLifecycle.ts";
import { runReviewForWorkItem } from "../../review/runReviewForWorkItem.ts";
import {
  isOwnCheckOpen,
  ownCheckCloseIntents,
  ownVerdictFromSummaryDetail,
  reviewVerdict,
} from "../reviewVerdict.ts";
import { getProgressCommentOwner } from "../publishRecordRepository.ts";
import {
  cancelPendingPushFollowUp,
  cancelPendingStaleHeadReplacement,
} from "../reviewReschedule.ts";
import {
  isProviderAuthFailedError,
  isProviderBillingExhaustedError,
} from "../../agent/providers.ts";
import { errorCode, errorMessage, isAppError } from "../../errors/appError.ts";
import { logWarn } from "../../evlog.ts";
import {
  REVIEW_AUTH_FAILURE_NOTE,
  REVIEW_BILLING_FAILURE_NOTE,
  REVIEW_CHECK_RUN_AUTH_SUMMARY,
  REVIEW_CHECK_RUN_BILLING_SUMMARY,
} from "../../settings/index.ts";

function reviewTerminalFailureCopy(error: unknown): {
  readonly note?: string;
  readonly suffix: string;
  readonly checkSummary?: string;
} {
  if (isProviderBillingExhaustedError(error)) {
    return {
      note: REVIEW_BILLING_FAILURE_NOTE,
      suffix: "",
      checkSummary: REVIEW_CHECK_RUN_BILLING_SUMMARY,
    };
  }
  if (isProviderAuthFailedError(error)) {
    return {
      note: REVIEW_AUTH_FAILURE_NOTE,
      suffix: "",
      checkSummary: REVIEW_CHECK_RUN_AUTH_SUMMARY,
    };
  }
  if (isAppError(error) && error.code === "github.essential_access_denied") {
    return {
      suffix:
        "\n\nGitHub installation access is missing for this review. Restore the repository grants, then run `/review`.",
    };
  }
  return { suffix: "" };
}

export function createReviewWorkExecution({
  cfg,
  pool,
  boss,
  installationSurface = productionInstallationSurface,
  createSession = createFeaturePiSession,
}: WorkExecutionDependencies): WorkExecution<"review"> {
  const getBotIdentity = () => installationSurface.botIdentity(cfg);
  return {
    execute: (item, env) =>
      runReviewForWorkItem(item, env, { cfg, pool, boss, getBotIdentity, createSession }),
    onCancelled: async (item, prSurface, _reason, leaseEpoch) => {
      const reviewLens: unknown = item.reviewLens;
      if (reviewLens !== "review") return;
      await reviewVerdict({
        pool,
        prSurface,
        owner: item.owner,
        repo: item.repo,
        prNumber: item.prNumber,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        reviewLens,
        headSha: item.headSha,
        leaseEpoch,
        commitStatusEnabled: cfg.features.commitStatus,
      }).close({ kind: "cancelled" });
    },
    onTerminalFailure: async (item, prSurface, error, leaseEpoch) => {
      try {
        await cancelPendingStaleHeadReplacement(pool, item, error);
      } catch (cancelError) {
        const code = errorCode(cancelError);
        logWarn("review_cancel_stale_head_replacement_failed", {
          workItemId: item.id,
          owner: item.owner,
          repo: item.repo,
          pr: item.prNumber,
          errorMessage: errorMessage(cancelError),
          ...(code !== undefined ? { errorCode: code } : {}),
        });
      }
      try {
        await cancelPendingPushFollowUp(pool, item, error);
      } catch (cancelError) {
        const code = errorCode(cancelError);
        logWarn("review_cancel_push_follow_up_failed", {
          workItemId: item.id,
          owner: item.owner,
          repo: item.repo,
          pr: item.prNumber,
          errorMessage: errorMessage(cancelError),
          ...(code !== undefined ? { errorCode: code } : {}),
        });
      }
      if (!prSurface) return;
      const reviewLens = item.reviewLens;
      const summaryDetail = await createPublishContext(pool, {
        workItemId: item.id,
        resourceKey: item.resourceKey,
        reviewLens: reviewLens,
      }).completed("summary_comment");
      const checkDetail = await createPublishContext(pool, {
        workItemId: item.id,
        resourceKey: item.resourceKey,
        reviewLens: reviewLens,
      }).completed("check_run");
      if (summaryDetail != null) {
        const closeIntents = await ownCheckCloseIntents(pool, {
          workItemId: item.id,
          resourceKey: item.resourceKey,
          reviewLens,
        });
        if (!isOwnCheckOpen(checkDetail, closeIntents)) return;
        await reviewVerdict({
          pool,
          prSurface,
          owner: item.owner,
          repo: item.repo,
          prNumber: item.prNumber,
          workItemId: item.id,
          resourceKey: item.resourceKey,
          reviewLens,
          headSha: item.headSha,
          leaseEpoch,
          commitStatusEnabled: cfg.features.commitStatus,
        }).close(ownVerdictFromSummaryDetail(summaryDetail));
        return;
      }
      const failureCopy = reviewTerminalFailureCopy(error);
      const crashedOutcome =
        failureCopy.checkSummary !== undefined
          ? ({ kind: "crashed", summary: failureCopy.checkSummary } as const)
          : ({ kind: "crashed" } as const);
      if ((prSurface.capabilities?.access("commentsWrite") ?? "available") !== "available") {
        await reviewVerdict({
          pool,
          prSurface,
          owner: item.owner,
          repo: item.repo,
          prNumber: item.prNumber,
          workItemId: item.id,
          resourceKey: item.resourceKey,
          reviewLens,
          headSha: item.headSha,
          leaseEpoch,
          commitStatusEnabled: cfg.features.commitStatus,
        }).close(crashedOutcome);
        return;
      }
      const owner = await getProgressCommentOwner(pool, item.resourceKey, reviewLens);
      const weOwnStub = owner == null || owner.workItemId === item.id;
      let commentId: number | null = null;
      if (weOwnStub) {
        try {
          const findingView = buildFindingView(
            await loadFindingInventoryOrUnavailable(prSurface, {
              renames: new Map(),
              deletedPaths: new Set(),
            }),
            { kind: "not_reviewed" },
            cfg.review.checkFailSeverity,
          );
          const notice = `${renderFailureNoticeWithFindings(reviewLens, findingView, failureCopy.suffix.length, failureCopy.note)}${failureCopy.suffix}`;
          const summary = await createReviewSummaryComment({
            prSurface,
            reviewLens,
            coordination: {
              pool,
              resourceKey: item.resourceKey,
              workItemId: item.id,
              leaseEpoch,
            },
          }).conclude({ body: notice });
          commentId = summary.id > 0 ? summary.id : null;
        } catch (commentError) {
          const code = errorCode(commentError);
          logWarn("review_terminal_failure_comment_failed", {
            workItemId: item.id,
            owner: item.owner,
            repo: item.repo,
            pr: item.prNumber,
            errorMessage: errorMessage(commentError),
            ...(code !== undefined ? { errorCode: code } : {}),
          });
        }
      }
      await reviewVerdict({
        pool,
        prSurface,
        owner: item.owner,
        repo: item.repo,
        prNumber: item.prNumber,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        reviewLens,
        headSha: item.headSha,
        leaseEpoch,
        commitStatusEnabled: cfg.features.commitStatus,
        summaryCommentId: commentId,
      }).close(crashedOutcome);
    },
  };
}
