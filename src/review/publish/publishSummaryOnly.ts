import { decodeProgressComment } from "../../github/prSurfaceMutation.ts";
import { emitWorkSpan } from "../../agent/runtime/agentEvents.ts";
import { publishSpanFromContext } from "../../analytics/workSpan.ts";
import { AppError } from "../../errors/appError.ts";
import {
  operationIntentMarker,
  reviewLabelsOperationKey,
  reviewSummaryOperationKey,
  publishOnce,
} from "../../agentWork/publishOnce.ts";
import { loadRenderableHeadCi, requestHeadCiProjection } from "../../agentWork/prHeadCiState.ts";
import {
  closeOutcomeForCoverage,
  reviewVerdict,
  summaryCommentVerdictMeta,
} from "../../agentWork/reviewVerdict.ts";
import { logDebug, logWarn } from "../../evlog.ts";
import type { PrReviewComment } from "../../github/prSurface.ts";
import { isKnownNoAcceptanceMutationError } from "../../github/githubErrors.ts";
import { recoverMarkedProgressComment } from "../../github/prSurfaceMutation.ts";
import { tryPublishCloseOutcomeReview } from "./reviewPublish.ts";
import {
  carriedReaffirmedFindings,
  decidingCoverageReason,
  type AcceptedPlacement,
  type FindingLedger,
  type ReaffirmedFinding,
  type ReviewCoverage,
} from "../orchestrator/orchestratorTypes.ts";
import {
  dominantReviewCategory,
  hasManagedCategoryLabel,
  labelsAlreadySynced,
  reviewLabelsFromPayload,
  syncReviewLabels,
} from "../run/reviewRender.ts";
import {
  renderReviewSummaryComment,
  type ReviewActionLineCoverage,
  type SummaryPlacement,
} from "../run/reviewRender.ts";
import { resolveReviewWallClockMs } from "../run/reviewRender.ts";
import { snapshotReviewRunMetrics } from "../run/reviewRunMetrics.ts";
import { REVIEW_SUMMARY_SENTINEL, type ReviewPayload } from "../reviewSchema.ts";
import { createReviewSummaryComment } from "./reviewPublish.ts";
import type { PublishStopReason, ReviewPublishSession } from "./reviewPublish.ts";
import { errorMessage } from "../../errors/appError.ts";
import { redactWorkOutputArtifactPayload } from "../../agentWork/workOutputArtifactRepository.ts";
import { fenceForEpoch } from "../../agentWork/writeFence.ts";
import { redactOutboundSecrets } from "../../security/redact.ts";
import { buildFindingView, findingCheck, type FindingCheck } from "../findingLifecycle.ts";
import { isBotAuthor } from "../findingMarker.ts";
import { redactReviewPayloadSecrets } from "../findingPipeline.ts";

export type PublishSummaryOnlyResult =
  | {
      readonly kind: "published";
      readonly summaryCommentId: number;
      readonly check: FindingCheck;
    }
  | { readonly kind: "stopped"; readonly reason: PublishStopReason };

function actionLineCoverage(
  coverage: Exclude<ReviewCoverage, { readonly kind: "none" }>,
): ReviewActionLineCoverage {
  if (coverage.kind === "full") {
    return {
      kind: "full",
      failed: [],
    };
  }
  const skipped =
    coverage.skipped != null && coverage.skipped.length > 0
      ? { skipped: [...coverage.skipped] }
      : {};
  return {
    kind: "partial",
    failed: coverage.failed ?? [],
    ...((coverage.paths?.length ?? 0) > 0 ? { unread: true as const } : {}),
    ...(coverage.unjudged != null && coverage.unjudged.length > 0
      ? { unjudged: [...coverage.unjudged] }
      : {}),
    ...skipped,
  };
}

export async function publishReviewSummaryOnly(
  session: ReviewPublishSession,
  input: {
    readonly payload: ReviewPayload;
    readonly ledger: FindingLedger;
    readonly coverage?: ReviewCoverage;
    readonly staleReview?: boolean;
    readonly startedAtMs?: number;
    readonly deferVerdictProjection?: boolean;
  },
): Promise<PublishSummaryOnlyResult> {
  const coverage = input.coverage ?? { kind: "full" };
  if (coverage.kind === "none") {
    throw new AppError({
      domain: "review",
      kind: "summary_coverage_none",
      message: "Cannot publish a review summary when every specialist failed",
      context: { failedSpecialists: coverage.failed },
    });
  }
  const redactedPayload = redactReviewPayloadSecrets(
    redactWorkOutputArtifactPayload(input.payload),
  );
  const redactedLedger = redactWorkOutputArtifactPayload(input.ledger);
  const redactedPolicyAlert =
    session.policyAlert === undefined ? undefined : redactOutboundSecrets(session.policyAlert);
  if (session.saveSummaryArtifact) {
    const declaredDuplicateGroups = session.duplicateCleanup.declaredGroups();
    const runStartedAtMs = input.startedAtMs ?? snapshotReviewRunMetrics()?.startedAtMs;
    await session.saveSummaryArtifact({
      payload: redactedPayload,
      ledger: redactedLedger,
      coverage,
      ...(redactedPolicyAlert === undefined ? {} : { policyAlert: redactedPolicyAlert }),
      ...(declaredDuplicateGroups.length > 0 ? { declaredDuplicateGroups } : {}),
      ...(runStartedAtMs === undefined ? {} : { startedAtMs: runStartedAtMs }),
    });
  }
  const duplicates = await session.duplicateCleanup.clean(session);
  const findingView = buildFindingView(
    session.findingInventory,
    {
      kind: "reviewed",
      ledger: redactedLedger,
      duplicates,
    },
    session.cfg.review.checkFailSeverity,
  );
  const check = findingCheck(findingView);
  const startedAt = Date.now();
  const closeOutcome = closeOutcomeForCoverage(coverage, check);
  const settledOutcome =
    closeOutcome.kind === "not_published" ? { kind: "published" as const, ...check } : closeOutcome;
  if (coverage.kind === "partial" && (coverage.paths?.length ?? 0) > 0) {
    logWarn("review_unread_changed_files", {
      count: coverage.paths?.length ?? 0,
      owner: session.ctx.owner,
      repo: session.ctx.repo,
      pr: session.ctx.prNumber,
    });
  }
  const finishPublished = (summaryCommentId: number): PublishSummaryOnlyResult => {
    if (session.agentEvents) {
      emitWorkSpan(
        session.agentEvents,
        session.cfg,
        publishSpanFromContext({
          context: session.agentEvents,
          publishStep: "summary",
          latencyMs: Date.now() - startedAt,
          isError: false,
        }),
      );
    }
    return {
      kind: "published",
      summaryCommentId,
      check,
    };
  };
  const { owner, repo, prNumber, headSha } = session.ctx;
  const mode = session.mode;
  const summarySentinel = REVIEW_SUMMARY_SENTINEL;
  const summaryPlacements: PublishSummaryPlacement[] = [
    ...redactedLedger.accepted.map(summaryPlacement),
    ...carriedReaffirmedFindings(redactedLedger).map(reaffirmedSummaryPlacement),
  ];
  const placementsNeedingUrls = summaryPlacements.some(
    (placement) => placement.inlinePosted && placement.inlineCommentUrl == null,
  );
  let reviewComments: readonly PublishedReviewComment[] = [];
  if (placementsNeedingUrls) {
    try {
      const listed = await session.prSurface.listReviewComments();
      reviewComments = publishedReviewComments(listed.comments, session.botUserId ?? 0);
      if (listed.truncated) {
        logWarn("review_inline_comment_urls_truncated", {
          mode,
          owner,
          repo,
          pr: prNumber,
          commentCount: listed.comments.length,
        });
      }
    } catch (error) {
      logWarn("review_inline_comment_urls_failed", {
        mode,
        owner,
        repo,
        pr: prNumber,
        message: errorMessage(error),
      });
    }
  }
  const enrichedPlacements = enrichPlacementsWithInlineCommentUrls(
    summaryPlacements,
    reviewComments,
  );

  const metricsSnapshot = snapshotReviewRunMetrics();
  const summaryCoordination = session.recordPublishStep?.summaryCommentCoordination;
  const ciPool = session.pool ?? summaryCoordination?.pool;
  const renderedCi =
    ciPool == null
      ? { summary: undefined, version: 0 }
      : await loadRenderableHeadCi(ciPool, owner, repo, headSha, session.installationId);
  const ciSummary = renderedCi.summary;
  const durationMs = resolveReviewWallClockMs({
    metricsStartedAtMs: input.startedAtMs ?? metricsSnapshot?.startedAtMs,
    endedAtMs: Date.now(),
  });
  const summaryBody = renderReviewSummaryComment(redactedPayload, {
    ...session.ctx,
    summarySentinel,
    placements: enrichedPlacements,
    findingView,
    mode,
    staleReview: input.staleReview ?? false,
    cachedDiffIndex: session.cachedDiffIndex,
    ciSummary,
    ciVersion: renderedCi.version,
    coverage: actionLineCoverage(coverage),
    runFooter: {
      durationMs,
      model: session.cfg.models.model,
    },
    policyAlert: redactedPolicyAlert,
  });

  const stopReason = await session.stopReason();
  if (stopReason != null) return { kind: "stopped", reason: stopReason };

  let knownSummaryCommentRef: { id: number; url: string } | null = null;
  if (session.shouldLinkToSummary) {
    const resolvedSummary = await session.prSurface.resolveProgressComment(
      summarySentinel,
      session.progressCommentIdHint,
    );
    knownSummaryCommentRef = resolvedSummary
      ? { id: resolvedSummary.id, url: resolvedSummary.url }
      : null;
  }

  const labelsAvailable =
    (session.prSurface.capabilities?.access("labelsRead") ?? "available") === "available" &&
    (session.prSurface.capabilities?.access("labelsWrite") ?? "available") === "available";
  const labelsPromise = labelsAvailable
    ? session.prSurface.getLabels().catch((error: unknown) => error)
    : Promise.resolve(null);
  const coordination = summaryCoordination;
  const summaryOperationKey =
    coordination == null ? null : reviewSummaryOperationKey(coordination.resourceKey, mode);
  const summaryOperationMarker =
    coordination == null
      ? null
      : operationIntentMarker(
          reviewSummaryOperationKey(coordination.resourceKey, mode),
          coordination.workItemId,
        );
  const summaryBodyForPublish =
    summaryOperationMarker == null ? summaryBody : `${summaryBody}\n${summaryOperationMarker}`;
  const runSummaryUpsert = () =>
    createReviewSummaryComment({
      prSurface: session.prSurface,
      reviewLens: mode,
      coordination: summaryCoordination,
    }).conclude({
      body: summaryBodyForPublish,
      hintCommentId: session.progressCommentIdHint ?? knownSummaryCommentRef?.id,
      knownExisting: knownSummaryCommentRef,
    });
  const summaryPromise =
    summaryCoordination == null
      ? runSummaryUpsert()
      : publishOnce<{ readonly id: number; readonly updated: boolean; readonly skipped?: true }>({
          decodeResult: decodeProgressComment,
          fence: fenceForEpoch(summaryCoordination.leaseEpoch),
          client: summaryCoordination.pool,
          workItemId: summaryCoordination.workItemId,
          operationKey:
            summaryOperationKey ?? reviewSummaryOperationKey(summaryCoordination.resourceKey, mode),
          mutationKind: "github.summary_comment",
          leaseEpoch: summaryCoordination.leaseEpoch,
          detail: {
            step: "summary_comment",
            resourceKey: summaryCoordination.resourceKey,
            reviewLens: mode,
            ...(summaryOperationMarker != null ? { operationMarker: summaryOperationMarker } : {}),
          },
          recover: () =>
            recoverMarkedProgressComment(session.prSurface, {
              operationMarker: summaryOperationMarker ?? undefined,
              sentinel: summarySentinel,
              knownExistingId: knownSummaryCommentRef?.id,
            }),
          isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
          mutate: runSummaryUpsert,
        });
  const [summary, currentLabels] = await Promise.all([summaryPromise, labelsPromise]);
  if (summary.skipped === true) {
    return { kind: "stopped", reason: "superseded" };
  }
  if (ciPool != null && session.installationId != null && session.installationId > 0) {
    await requestHeadCiProjection(
      session.boss,
      { installationId: session.installationId, owner, repo, headSha },
      { kind: "when_due", pool: ciPool, renderedVersion: renderedCi.version },
    );
  }
  const summaryOnlyCount = input.ledger.accepted.filter(
    (accepted) => accepted.kind === "summary_only",
  ).length;
  await session.recordPublishStep?.("summary_comment", {
    githubId: summary.id,
    meta: {
      inlineCount: input.ledger.postedInlineCount,
      summaryOnlyCount,
      diffCacheEmpty: session.cachedDiffIndex == null || session.cachedDiffIndex.files.size === 0,
      updated: summary.updated,
      ...summaryCommentVerdictMeta({
        kind: closeOutcome.kind === "partial" ? "partial" : "published",
        note: closeOutcome.kind === "partial" ? closeOutcome.note : undefined,
        conclusion: check.conclusion,
        partialReason: coverage.kind === "partial" ? decidingCoverageReason(coverage) : undefined,
        blockingCount: check.blockingCount,
        checkFailSeverity: session.cfg.review.checkFailSeverity,
      }),
    },
  });
  logDebug("review_published_summary", {
    mode,
    owner,
    repo,
    pr: prNumber,
    commentId: summary.id,
    updated: summary.updated,
  });

  if (!input.deferVerdictProjection) {
    if (session.verdict != null) {
      await reviewVerdict({
        pool: session.verdict.pool,
        prSurface: session.prSurface,
        owner,
        repo,
        prNumber,
        workItemId: session.verdict.workItemId,
        resourceKey: session.verdict.resourceKey,
        reviewLens: mode,
        headSha,
        leaseEpoch: session.verdict.leaseEpoch,
        commitStatusEnabled: session.cfg.features.commitStatus,
        summaryCommentId: summary.id,
      }).close(settledOutcome);
    }
    await tryPublishCloseOutcomeReview({
      prSurface: session.prSurface,
      outcome: settledOutcome,
      headSha,
      summaryCommentId: summary.id,
      workItemId: session.verdict?.workItemId ?? session.workItemId,
      pool: session.verdict?.pool ?? session.pool,
      leaseEpoch: session.verdict?.leaseEpoch,
      owner,
      repo,
      prNumber,
    });
  }

  if (!labelsAvailable) return finishPublished(summary.id);
  if (currentLabels instanceof Error) {
    logWarn("review_labels_fetch_failed", {
      mode,
      owner,
      repo,
      pr: prNumber,
      message: currentLabels.message,
    });
    return finishPublished(summary.id);
  }
  if (!Array.isArray(currentLabels)) {
    logWarn("review_labels_fetch_failed", {
      mode,
      owner,
      repo,
      pr: prNumber,
      message: `listPullRequestLabels returned non-array: ${String(currentLabels)}`,
    });
    return finishPublished(summary.id);
  }

  const wantsCategoryLabel = dominantReviewCategory(input.payload.findings) != null;
  const syncCategoryLabels =
    mode === "review" && (wantsCategoryLabel || hasManagedCategoryLabel(currentLabels));
  const syncSizeLabel = session.cfg.features.reviewLabels !== "off";
  const syncSecurityLabel = session.cfg.features.reviewLabels === "size+security";
  if (syncSizeLabel || syncSecurityLabel || syncCategoryLabels) {
    try {
      const options = {
        size: syncSizeLabel,
        security: syncSecurityLabel,
        category: syncCategoryLabels,
      };
      if (labelsAlreadySynced(currentLabels, input.payload, options)) {
        await session.recordPublishStep?.("labels", {
          meta: { labels: currentLabels, alreadySynced: true },
        });
      } else {
        const managed = reviewLabelsFromPayload(input.payload, options);
        const next = syncReviewLabels(currentLabels, managed);
        const publishLabels = () => session.prSurface.setLabels(next);
        if (summaryCoordination == null) {
          await publishLabels();
        } else {
          await publishOnce<void>({
            fence: fenceForEpoch(summaryCoordination.leaseEpoch),
            client: summaryCoordination.pool,
            workItemId: summaryCoordination.workItemId,
            operationKey: reviewLabelsOperationKey(summaryCoordination.resourceKey),
            mutationKind: "github.review_labels",
            leaseEpoch: summaryCoordination.leaseEpoch,
            allowsUndefinedResult: true,
            detail: {
              step: "labels",
              resourceKey: summaryCoordination.resourceKey,
              desiredLabels: next,
            },
            recover: async () => {
              const labels = await session.prSurface.getLabels();
              const desired = new Set(next);
              return labels.length === next.length && labels.every((label) => desired.has(label))
                ? { kind: "reconciled" as const, value: undefined }
                : { kind: "absent" as const };
            },
            isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
            mutate: publishLabels,
          });
        }
        await session.recordPublishStep?.("labels", { meta: { labels: next } });
        logDebug("review_labels_synced", { owner, repo, pr: prNumber, labels: next });
      }
    } catch (error) {
      logWarn("review_labels_sync_failed", {
        owner,
        repo,
        pr: prNumber,
        message: errorMessage(error),
      });
    }
  }

  return finishPublished(summary.id);
}

type PublishedReviewComment = {
  readonly path: string;
  readonly line: number;
  readonly id: number;
  readonly url: string;
  readonly pullRequestReviewId: number;
};

function publishedReviewComments(
  comments: readonly Pick<
    PrReviewComment,
    | "path"
    | "line"
    | "id"
    | "htmlUrl"
    | "inReplyToId"
    | "userId"
    | "authorType"
    | "pullRequestReviewId"
  >[],
  botUserId: number,
): PublishedReviewComment[] {
  return comments
    .flatMap((comment) =>
      comment.inReplyToId != null ||
      comment.pullRequestReviewId == null ||
      !isBotAuthor(comment, botUserId) ||
      comment.path == null ||
      comment.line == null
        ? []
        : [
            {
              path: comment.path,
              line: comment.line,
              id: comment.id,
              url: comment.htmlUrl,
              pullRequestReviewId: comment.pullRequestReviewId,
            },
          ],
    )
    .toSorted((a, b) => a.id - b.id);
}

function reviewCommentAnchorKey(path: string, line: number, reviewId: number): string {
  return `${path}:${line}:${reviewId}`;
}

type PublishSummaryPlacement = SummaryPlacement & { readonly reviewId?: number };

function summaryPlacement(accepted: AcceptedPlacement): PublishSummaryPlacement {
  if (accepted.kind !== "summary_only") {
    return { ...accepted.placement, reviewId: accepted.reviewId };
  }
  const { finding } = accepted.placement;
  return {
    ...accepted.placement,
    findingRow: {
      id: accepted.findingId,
      lens: accepted.source,
      severity: finding.severity,
      path: finding.file,
      line: finding.startLine,
      title: finding.title,
      ...(accepted.reopens != null ? { reopens: accepted.reopens } : {}),
    },
  };
}

function reaffirmedSummaryPlacement(entry: ReaffirmedFinding): SummaryPlacement {
  if (entry.heldBy !== "summary") return entry.placement;
  const { finding } = entry.placement;
  return {
    ...entry.placement,
    findingRow: {
      id: entry.id,
      lens: entry.source,
      severity: entry.severity,
      path: finding.file,
      line: finding.startLine,
      title: finding.title,
    },
  };
}

function enrichPlacementsWithInlineCommentUrls(
  placements: readonly PublishSummaryPlacement[],
  comments: readonly PublishedReviewComment[],
): PublishSummaryPlacement[] {
  const commentsByAnchor = new Map<string, PublishedReviewComment[]>();
  for (const comment of comments) {
    const key = reviewCommentAnchorKey(comment.path, comment.line, comment.pullRequestReviewId);
    const bucket = commentsByAnchor.get(key) ?? [];
    bucket.push(comment);
    commentsByAnchor.set(key, bucket);
  }

  const anchorUseIndex = new Map<string, number>();

  return placements.map((placement) => {
    if (
      !placement.inlinePosted ||
      placement.inlineLine == null ||
      placement.inlineCommentUrl != null ||
      placement.reviewId == null
    ) {
      return placement;
    }
    const key = reviewCommentAnchorKey(
      placement.finding.file,
      placement.inlineLine,
      placement.reviewId,
    );
    const bucket = commentsByAnchor.get(key);
    if (!bucket || bucket.length === 0) return placement;
    const index = anchorUseIndex.get(key) ?? 0;
    const comment = bucket[index];
    if (!comment) return placement;
    anchorUseIndex.set(key, index + 1);
    return { ...placement, inlineCommentUrl: comment.url };
  });
}
