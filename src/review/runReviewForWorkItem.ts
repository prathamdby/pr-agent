import { join } from "node:path";
import type { Pool } from "pg";
import type { JobWithMetadata, PgBoss } from "pg-boss";
import { prBodyHasDescriptionReviewMap } from "../agent/description/descriptionRender.ts";
import { resolveAgentEventsContext, safeEmitCoverageEvent } from "../agent/runtime/agentEvents.ts";
import {
  openRunRateLimitCircuit,
  type createFeaturePiSession,
} from "../agent/runtime/featureSession.ts";
import type { DurableExecutionContext, DurableExecutionResult } from "../agentWork/durableJob.ts";
import { runPhasedExecutor } from "../agentWork/executorKernel.ts";
import { getOperationIntent } from "../agentWork/operationIntentRepository.ts";
import {
  createPublishContext,
  OPERATION_INTENT_RESULT_KEY,
  operationIntentMarker,
  reviewSummaryOperationKey,
} from "../agentWork/publishOnce.ts";
import {
  getSummaryCommentGithubId,
  loadReviewExecutorPublishContext,
  type ReviewExecutorPublishContext,
} from "../agentWork/publishRecordRepository.ts";
import { maxAttempts } from "../agentWork/retryPolicy.ts";
import {
  schedulePushFollowUp,
  staleHeadReplacementExhaustedError,
  tryBuildStaleReviewRescheduleResult,
  tryLightweightAutoReviewCompletion,
  type StaleReviewRescheduleResult,
} from "../agentWork/reviewReschedule.ts";
import {
  closeOutcomeForCoverage,
  ownVerdictFromSummaryDetail,
  reviewCheckDetailsUrl,
  reviewVerdict,
  type OwnVerdictOutcome,
} from "../agentWork/reviewVerdict.ts";
import { cleanupWorkOutputArtifactBestEffort } from "../agentWork/saveThenPublish.ts";
import type { ReviewWorkItem, ReviewWorkPayload } from "../agentWork/types.ts";
import {
  postgresVerdictProjectionStore,
  type VerdictProjectionRow,
} from "../agentWork/verdictProjectionRepository.ts";
import {
  buildVerdictProjectionPayload,
  projectVerdictOutboxRow,
} from "../agentWork/verdictProjector.ts";
import { getWorkItem, shouldSkipWork } from "../agentWork/workItemStateRepository.ts";
import { fenceForEpoch } from "../agentWork/writeFence.ts";
import {
  degradedReasonsFromReviewFlags,
  durationMsFromClaim,
  reviewWorkOutcome,
  workFailureReasonFromClassified,
  type ReviewProfileFields,
  type WorkCompletedOutcome,
  type WorkCompletion,
} from "../analytics/workCompleted.ts";
import { AppError, errorMessage } from "../errors/appError.ts";
import { classifyFailure, classifiedFailureLogFields } from "../errors/classifiedFailure.ts";
import { logInfo, logWarn } from "../evlog.ts";
import type { BotIdentity } from "../github/appAuth.ts";
import {
  assertPullRequestFilesHeadSha,
  type ListPullRequestFilesResult,
  type PullRequestForFileList,
} from "../github/listPullRequestFiles.ts";
import { extractPullRequestBaseSha, type PrSurface } from "../github/prSurface.ts";
import { runWithRateLimitCircuit } from "../github/rateLimitCircuit.ts";
import { buildTrustedReviewContextForReview } from "../prompts/orchestratorPrompt.ts";
import type { PrRepositoryView } from "../prWorkspace/localPrWorkspace.ts";
import {
  isAgentInstructionPath,
  MAX_AGENT_INSTRUCTION_BYTES,
  MAX_PR_FILES_LISTED,
  MAX_PR_FILES_PATCH_BYTES,
  MAX_REPO_POLICY_BYTES,
  REPO_POLICY_DIRNAME,
  REVIEW_FINALIZATION_WINDOW_MS,
  type Config,
} from "../settings/index.ts";
import { isRecord } from "../util/typeGuards.ts";
import { buildFindingView, findingCheck } from "./findingLifecycle.ts";
import {
  bindSurfaceBotUserId,
  loadFindingInventoryOrUnavailable,
  type FindingInventory,
} from "./findingMarker.ts";
import { runOrchestratedPrReview } from "./orchestrator/orchestratorRun.ts";
import {
  ledgerFindings,
  type ReviewRunGate,
  type ReviewRunGateResult,
  type ReviewRunTiming,
} from "./orchestrator/orchestratorTypes.ts";
import {
  buildReviewPathProfile,
  buildReviewPreflightMetadataFromPullRequestFiles,
} from "./placement.ts";
import { publishReviewSummaryOnly } from "./publish/publishSummaryOnly.ts";
import {
  reconcileLedgerAfterPlannedBatches,
  type PublishedPlannedBatchOutcome,
} from "./publish/reviewPublicationPlan.ts";
import {
  attachSummaryCommentCoordination,
  createReviewPublishSession,
  publishPlannedInlineBatch,
  tryPublishCloseOutcomeReview,
} from "./publish/reviewPublish.ts";
import {
  decodeReviewSummaryArtifact,
  legacyReviewSummaryArtifactInputFingerprint,
  reviewSummaryArtifactInputFingerprint,
  type SavedReviewSummaryArtifact,
} from "./publish/reviewSummaryArtifact.ts";
import {
  loadAgentInstructionFiles,
  loadRepoPolicy,
  renderAgentInstructionFilesBlock,
  renderProposedPolicyChanges,
  renderRepoPolicyBlock,
} from "./repoPolicy.ts";
import { REVIEW_SUMMARY_SENTINEL, type ReviewMode } from "./reviewSchema.ts";
import { fetchPriorInlineFeedbackBlockForReview } from "./run/reviewPriorFeedback.ts";
import { publishReviewRunFailureNotice } from "./run/reviewRender.ts";
import {
  initReviewRunMetrics,
  logReviewRunCompleted,
  recordReviewMetric,
  recordReviewPhaseSpan,
  setReviewRunMetricFields,
  snapshotReviewRunMetrics,
  type ReviewRunMetricsSnapshot,
} from "./run/reviewRunMetrics.ts";
import { buildReviewSizeBudget, type ReviewRunResult } from "./run/reviewRunSetup.ts";

type ReviewDegradationReason = "publish_not_completed" | "repo_policy_unavailable";

type SettledPriorInlineFeedback =
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false; readonly error: unknown };

type LightweightPhaseResult =
  | { readonly done: true; readonly result: DurableExecutionResult }
  | { readonly done: false; readonly prefetchedPrFiles: ListPullRequestFilesResult | undefined };

type ReviewProfileRecord = {
  readonly outcome: WorkCompletedOutcome;
  readonly lastFailure?: ReturnType<typeof classifyFailure>;
  readonly publishAttempts?: number;
  readonly publishStepCount?: number;
};

type ReviewProfileSession = {
  record(record: ReviewProfileRecord): void;
  capture(): Extract<WorkCompletion, { kind: "review-profile" }> | undefined;
};

type ReviewWorkCtx = {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly payload: ReviewWorkPayload;
  readonly env: DurableExecutionContext;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly leaseEpoch: number | null;
  readonly commitStatusEnabled: boolean;
  readonly profile: ReviewProfileSession;
  readonly botUserId: number;
  readonly createSession: typeof createFeaturePiSession;
};

function verdictFor(
  ctx: ReviewWorkCtx,
  opts?: {
    readonly headSha?: string;
    readonly summaryCommentId?: number | string | null;
    readonly signal?: AbortSignal;
  },
) {
  return reviewVerdict({
    pool: ctx.pool,
    prSurface: ctx.prSurface,
    owner: ctx.item.owner,
    repo: ctx.item.repo,
    prNumber: ctx.item.prNumber,
    workItemId: ctx.item.id,
    resourceKey: ctx.item.resourceKey,
    reviewLens: ctx.reviewLens,
    headSha: opts?.headSha ?? ctx.item.headSha,
    leaseEpoch: ctx.leaseEpoch,
    commitStatusEnabled: ctx.commitStatusEnabled,
    ...(opts?.summaryCommentId !== undefined ? { summaryCommentId: opts.summaryCommentId } : {}),
    ...(opts?.signal != null ? { signal: opts.signal } : {}),
  });
}

function reviewRunTimingFromJob(job: JobWithMetadata<{ workItemId: string }>): ReviewRunTiming {
  const startedOnMs = job.startedOn.getTime();
  const returnByMs = startedOnMs + job.expireInSeconds * 1000 * 0.8;
  const modelStopAtMs = Math.max(startedOnMs, returnByMs - REVIEW_FINALIZATION_WINDOW_MS);
  return {
    returnByMs,
    modelStopAtMs,
    remainingModelMs: (now = Date.now()) => Math.max(0, modelStopAtMs - now),
    remainingTotalMs: (now = Date.now()) => Math.max(0, returnByMs - now),
  };
}

function reviewRunGate(
  ctx: ReviewWorkCtx,
  timing: ReviewRunTiming,
  publishAbortState: { staleHead?: boolean },
  staleHeadAtPublish: { value: boolean },
): ReviewRunGate {
  const deadlineReached = () =>
    Date.now() >= timing.modelStopAtMs || Date.now() >= timing.returnByMs;
  const checkCancellationBase = async (): Promise<ReviewRunGateResult | undefined> => {
    if (deadlineReached()) return { kind: "finalize", reason: "deadline" };
    if (await shouldSkipWork(ctx.pool, ctx.item)) {
      const fresh = await getWorkItem(ctx.pool, ctx.item.id);
      const attribution = fresh?.type === "review" ? fresh.payload.cancelAttribution : undefined;
      return attribution != null
        ? { kind: "stop", reason: "cancelled", attribution }
        : { kind: "stop", reason: "superseded" };
    }
    if (deadlineReached()) return { kind: "finalize", reason: "deadline" };
    return undefined;
  };
  return {
    check: async () => {
      const cancelled = await checkCancellationBase();
      if (cancelled) return cancelled;
      if ((await ctx.prSurface.getHeadSha()) !== ctx.headSha) {
        staleHeadAtPublish.value = true;
        publishAbortState.staleHead = true;
        return { kind: "stop", reason: "stale_head" };
      }
      return deadlineReached() ? { kind: "finalize", reason: "deadline" } : { kind: "continue" };
    },
    checkCancellation: async () => {
      const cancelled = await checkCancellationBase();
      if (cancelled) return cancelled;
      return deadlineReached() ? { kind: "finalize", reason: "deadline" } : { kind: "continue" };
    },
  };
}

async function scheduleStaleHeadReplacement(
  ctx: ReviewWorkCtx,
  beforeBuild?: () => Promise<void>,
): Promise<StaleReviewRescheduleResult | undefined> {
  if (ctx.leaseEpoch == null) {
    throw new AppError({
      domain: "agent_work",
      kind: "pr_actor_lease_lost",
      message: "PR actor lease is no longer held by this execution",
      context: { workItemId: ctx.item.id },
    });
  }
  if (await shouldSkipWork(ctx.pool, ctx.item)) return undefined;
  await beforeBuild?.();
  return (
    (await tryBuildStaleReviewRescheduleResult(ctx.pool, ctx.item, ctx.leaseEpoch, ctx.boss)) ??
    undefined
  );
}

async function closeStoredReviewVerdict(
  ctx: ReviewWorkCtx,
  opts: {
    readonly outcome: OwnVerdictOutcome;
    readonly summaryCommentId?: number | null;
    readonly lastFailure?: ReviewRunResult["lastFailure"];
  },
) {
  if (opts.outcome.kind === "not_published" && opts.lastFailure != null) {
    logWarn("review_check_run_failure_classified", {
      owner: ctx.item.owner,
      repo: ctx.item.repo,
      pr: ctx.item.prNumber,
      ...classifiedFailureLogFields(opts.lastFailure),
    });
  }
  const summaryCommentId =
    opts.summaryCommentId !== undefined
      ? opts.summaryCommentId
      : await getSummaryCommentGithubId(ctx.pool, ctx.item.resourceKey, ctx.reviewLens);
  await verdictFor(ctx, { summaryCommentId }).close(opts.outcome);
  await tryPublishCloseOutcomeReview({
    prSurface: ctx.prSurface,
    outcome: opts.outcome,
    summaryCommentId,
    headSha: ctx.item.headSha,
    workItemId: ctx.item.id,
    pool: ctx.pool,
    leaseEpoch: ctx.leaseEpoch,
    owner: ctx.item.owner,
    repo: ctx.item.repo,
    prNumber: ctx.item.prNumber,
  });
}

async function runLightweightCompletionOrSkip(ctx: ReviewWorkCtx): Promise<LightweightPhaseResult> {
  if (ctx.payload.source !== "auto") return { done: false, prefetchedPrFiles: undefined };
  const prefetchedPrFiles = await recordReviewPhaseSpan("preflight", () =>
    ctx.prSurface.listChangedFiles(
      { maxPrFilesListed: MAX_PR_FILES_LISTED, maxPrFilesPatchBytes: MAX_PR_FILES_PATCH_BYTES },
      undefined,
    ),
  );
  const observedHeadSha = prefetchedPrFiles.headSha;
  if (
    observedHeadSha != null &&
    observedHeadSha.length > 0 &&
    observedHeadSha.toLowerCase() !== ctx.headSha.toLowerCase()
  ) {
    if (ctx.payload.staleHeadRescheduled) throw staleHeadReplacementExhaustedError(ctx.item);
    const reschedule = await scheduleStaleHeadReplacement(ctx, () =>
      closeStoredReviewVerdict(ctx, { outcome: { kind: "stale_head" } }),
    );
    if (reschedule) return { done: true, result: reschedule };
  }
  assertPullRequestFilesHeadSha(prefetchedPrFiles, ctx.headSha);
  const preflight = buildReviewPreflightMetadataFromPullRequestFiles(prefetchedPrFiles);
  await ctx.env.beginAttempt();
  const lightweightResult = await tryLightweightAutoReviewCompletion(ctx.pool, {
    item: ctx.item,
    reviewLens: ctx.reviewLens,
    prSurface: ctx.prSurface,
    preflight,
    model: ctx.cfg.models.model,
    leaseEpoch: ctx.leaseEpoch,
    boss: ctx.boss,
    checkFailSeverity: ctx.cfg.review.checkFailSeverity,
    botUserId: ctx.botUserId,
  });
  if (!lightweightResult.handled) return { done: false, prefetchedPrFiles };
  logInfo("review_lightweight_completion", {
    owner: ctx.item.owner,
    repo: ctx.item.repo,
    pr: ctx.item.prNumber,
    reviewLens: ctx.reviewLens,
    published: lightweightResult.published,
  });
  setReviewRunMetricFields({
    published: lightweightResult.published,
    publishAttempts: 0,
    lightweight: true,
  });
  logReviewRunCompleted();
  ctx.profile.record({ outcome: "lightweight", publishAttempts: 0, publishStepCount: 0 });
  ctx.profile.capture();
  await verdictFor(ctx, {
    headSha: ctx.headSha,
    summaryCommentId: lightweightResult.published ? lightweightResult.summaryId : null,
  }).close(
    lightweightResult.published
      ? {
          kind: "published",
          ...lightweightResult.check,
          ...(lightweightResult.check.conclusion === "success"
            ? { summary: "Documentation-only change set." }
            : {}),
        }
      : { kind: "cancelled", summary: "Review was cancelled before lightweight completion." },
  );
  return { done: true, result: { kind: "completed" } };
}

async function fetchPriorInlineFeedback(ctx: ReviewWorkCtx): Promise<SettledPriorInlineFeedback> {
  const onError = (error: unknown) => {
    logWarn("prior_inline_feedback_fetch_failed", {
      owner: ctx.item.owner,
      repo: ctx.item.repo,
      pr: ctx.item.prNumber,
      reviewLens: ctx.reviewLens,
      message: errorMessage(error),
    });
  };
  try {
    return {
      ok: true,
      value: await fetchPriorInlineFeedbackBlockForReview({
        prSurface: ctx.prSurface,
        botUserId: ctx.botUserId,
        reviewLens: ctx.reviewLens,
        maintainerDecisionAssociations: ctx.cfg.associations.maintainerDecision,
        onPriorFeedbackError: onError,
      }),
    };
  } catch (error) {
    onError(error);
    return { ok: false, error };
  }
}

function reviewProfileFields(input: {
  readonly snapshot: ReviewRunMetricsSnapshot | null;
  readonly provider: string;
  readonly model: string;
  readonly reviewLens: ReviewMode;
  readonly source: ReviewWorkPayload["source"];
}): ReviewProfileFields {
  return {
    model: input.model,
    provider: input.provider,
    reviewLens: input.reviewLens,
    source: input.source,
    ...(input.snapshot
      ? {
          findingsCount: input.snapshot.findingsCount,
          specialistReport: input.snapshot.specialistOutcomes.report ?? 0,
          specialistEmpty: input.snapshot.specialistOutcomes.empty ?? 0,
          specialistError: input.snapshot.specialistOutcomes.error ?? 0,
          specialistSkipped: input.snapshot.specialistOutcomes.skipped ?? 0,
        }
      : {}),
  };
}

function createReviewProfileSession(args: {
  readonly cfg: Pick<Config, "models">;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly payload: ReviewWorkPayload;
  readonly getClaim: () => DurableExecutionContext["claim"];
}): ReviewProfileSession {
  let pending: ReviewProfileRecord | undefined;
  let captured: Extract<WorkCompletion, { kind: "review-profile" }> | undefined;
  return {
    record(record) {
      if (!pending && !captured) pending = record;
    },
    capture() {
      if (captured || !pending) return captured;
      const snapshot = snapshotReviewRunMetrics();
      const claim = args.getClaim();
      const publishAttempts = pending.publishAttempts ?? snapshot?.publishAttempts ?? 0;
      const publishStepCount = pending.publishStepCount ?? snapshot?.publishStepCount ?? 0;
      const base = {
        kind: "review-profile" as const,
        durationMs: durationMsFromClaim(claim),
        attemptCount: claim?.attemptCount ?? args.item.attemptCount,
        publish: { publishAttempts, publishStepCount },
        ...reviewProfileFields({
          snapshot,
          provider: args.cfg.models.provider,
          model: args.cfg.models.model,
          reviewLens: args.reviewLens,
          source: args.payload.source,
        }),
      };
      switch (pending.outcome) {
        case "degraded": {
          const degradedReasons = degradedReasonsFromReviewFlags({ publishAttempts, snapshot });
          captured = {
            ...base,
            outcome: "degraded",
            degradedReason: degradedReasons[0] ?? "publish_retry",
            ...(degradedReasons.length > 0 ? { degradedReasons } : {}),
          };
          break;
        }
        case "failed":
          captured = {
            ...base,
            outcome: "failed",
            failure: pending.lastFailure
              ? workFailureReasonFromClassified(pending.lastFailure)
              : { failureDomain: "unknown", errorKind: "unknown" },
          };
          break;
        case "published":
        case "superseded":
        case "lightweight":
          captured = { ...base, outcome: pending.outcome };
          break;
        default: {
          const exhaustive: never = pending.outcome;
          return exhaustive;
        }
      }
      return captured;
    },
  };
}

async function handleReviewPublishResult(
  ctx: ReviewWorkCtx,
  result: ReviewRunResult,
  policyUnavailable: boolean,
  opts?: { readonly skipVerdictClose?: boolean },
): Promise<DurableExecutionResult> {
  const snapshot = snapshotReviewRunMetrics();
  const outcome = reviewWorkOutcome({
    published: result.published,
    publishSuperseded: result.publishSuperseded,
    publishAttempts: result.publishAttempts,
    snapshot,
  });
  if (!result.published) {
    if (result.publishSuperseded) {
      logInfo("review_publish_superseded", {
        owner: ctx.item.owner,
        repo: ctx.item.repo,
        pr: ctx.item.prNumber,
        publishAttempts: result.publishAttempts,
      });
      ctx.profile.record({
        outcome,
        publishAttempts: result.publishAttempts,
        publishStepCount: result.publishStepCount,
      });
      if (!opts?.skipVerdictClose) {
        await closeStoredReviewVerdict(ctx, { outcome: { kind: "superseded" } });
      }
    } else {
      const lastFailure =
        result.lastFailure ??
        snapshot?.lastFailure ??
        classifyFailure(new Error("Review was not published"), { phase: "publish" });
      logWarn("review_not_published", {
        owner: ctx.item.owner,
        repo: ctx.item.repo,
        pr: ctx.item.prNumber,
        publishAttempts: result.publishAttempts,
        publishDegraded: true,
        ...classifiedFailureLogFields(lastFailure),
      });
      ctx.profile.record({
        outcome,
        lastFailure,
        publishAttempts: result.publishAttempts,
        publishStepCount: result.publishStepCount,
      });
      if (!opts?.skipVerdictClose) {
        await closeStoredReviewVerdict(ctx, { outcome: { kind: "not_published" }, lastFailure });
      }
    }
  } else {
    ctx.profile.record({
      outcome,
      publishAttempts: result.publishAttempts,
      publishStepCount: result.publishStepCount,
    });
    if (!opts?.skipVerdictClose) {
      const composed = closeOutcomeForCoverage(result.coverage, result.findingCheck);
      await closeStoredReviewVerdict(ctx, {
        outcome:
          composed.kind === "not_published"
            ? result.findingCheck != null
              ? { kind: "published", ...result.findingCheck }
              : ownVerdictFromSummaryDetail(
                  await createPublishContext(ctx.pool, {
                    workItemId: ctx.item.id,
                    resourceKey: ctx.item.resourceKey,
                    reviewLens: ctx.reviewLens,
                  }).completed("summary_comment"),
                )
            : composed,
      });
    }
  }
  const degradation: ReviewDegradationReason[] = [];
  if (!(result.published || result.publishSuperseded)) degradation.push("publish_not_completed");
  if (result.published && policyUnavailable) degradation.push("repo_policy_unavailable");
  return degradation.length === 0 ? { kind: "completed" } : { kind: "completed", degradation };
}

async function assembleTrustedReviewContext(
  repositoryView: PrRepositoryView,
  priorInlineFeedback: string | undefined,
  checkoutCoverage: ReturnType<PrRepositoryView["workspace"]["reader"]["getCoverage"]>,
) {
  const changedFiles = repositoryView.preflight.files.map((file) => file.filename);
  const snapshot = repositoryView.workspace.policySnapshot;
  const snapshotFiles = snapshot.kind === "ok" ? snapshot.files : [];
  const [repoPolicy, instructionFiles] = await Promise.all([
    loadRepoPolicy(
      snapshotFiles
        .filter((f) => f.path.endsWith(".mdc"))
        .map(({ path, body }) => ({ path, body })),
      MAX_REPO_POLICY_BYTES,
    ),
    loadAgentInstructionFiles(
      snapshotFiles
        .filter((f) => isAgentInstructionPath(f.path))
        .map(({ path, body }) => ({ path, body })),
      MAX_AGENT_INSTRUCTION_BYTES,
    ),
  ]);
  if (repoPolicy.kind === "invalid") {
    logWarn("repo_policy_invalid", {
      path: join(repositoryView.agentCwd, REPO_POLICY_DIRNAME),
      reason: repoPolicy.reason,
    });
  }
  const proposedPolicyChangeBlock =
    (await renderProposedPolicyChanges({
      changedFiles: repositoryView.workspace.reader.changedFiles,
      readHead: (path, maxFileBytes) =>
        repositoryView.workspace.reader.readSource(path, maxFileBytes),
    })) || undefined;
  const trustedContext = buildTrustedReviewContextForReview({
    pathProfile: buildReviewPathProfile(repositoryView.preflight.files.map((f) => f.filename)),
    sizeBudget: buildReviewSizeBudget(repositoryView.preflight),
    priorInlineFeedback,
    repoPolicyBlock:
      repoPolicy.kind === "ok"
        ? renderRepoPolicyBlock({ policy: repoPolicy.policy, changedFiles }) || undefined
        : undefined,
    agentInstructionFilesBlock:
      instructionFiles.kind === "ok"
        ? renderAgentInstructionFilesBlock({ files: instructionFiles.files }) || undefined
        : undefined,
    proposedPolicyChangeBlock,
    checkoutCoverage,
    symbolIndexStatus:
      (await repositoryView.workspace.reader.whenSymbolIndexReady?.()) ??
      repositoryView.workspace.reader.getSymbolIndexStatus(),
  });
  return { repoPolicy, trustedContext };
}

function makeRecordPublishStep(ctx: ReviewWorkCtx) {
  return attachSummaryCommentCoordination(
    (step, detail) =>
      createPublishContext(ctx.pool, {
        workItemId: ctx.item.id,
        resourceKey: ctx.item.resourceKey,
        reviewLens: ctx.reviewLens,
        step,
        githubId: detail?.githubId,
        detail: detail?.meta,
        leaseEpoch: ctx.leaseEpoch,
      }).record(),
    {
      pool: ctx.pool,
      workItemId: ctx.item.id,
      resourceKey: ctx.item.resourceKey,
      leaseEpoch: ctx.leaseEpoch,
    },
  );
}

function computeVerdictOutcomeForPlan(params: {
  readonly plan: SavedReviewSummaryArtifact;
  readonly findingInventory: FindingInventory | undefined;
  readonly checkFailSeverity: Config["review"]["checkFailSeverity"];
}): OwnVerdictOutcome {
  const inventory: FindingInventory = params.findingInventory ?? {
    completeness: "complete",
    findings: new Map(),
    sameIdCopies: [],
    canonicalOf: () => null,
  };
  const findingView = buildFindingView(
    inventory,
    {
      kind: "reviewed",
      ledger: params.plan.ledger,
      duplicates: [],
    },
    params.checkFailSeverity,
  );
  const check = findingCheck(findingView);
  const closeOutcome = closeOutcomeForCoverage(params.plan.coverage, check);
  return closeOutcome.kind === "not_published" ? { kind: "published", ...check } : closeOutcome;
}

function matchesSummaryCommentReceipt(result: unknown, commentId: number | null) {
  return (
    isRecord(result) &&
    typeof result.id === "number" &&
    Number.isSafeInteger(result.id) &&
    result.id > 0 &&
    typeof result.updated === "boolean" &&
    result.id === commentId
  );
}

async function tryCompleteFromPublishedReceipt(
  ctx: ReviewWorkCtx,
  publishContext: ReviewExecutorPublishContext,
): Promise<boolean> {
  if (!publishContext.publishState.summaryPublished) return false;
  const summaryDetail = await createPublishContext(ctx.pool, {
    workItemId: ctx.item.id,
    resourceKey: ctx.item.resourceKey,
    reviewLens: ctx.reviewLens,
  }).completed("summary_comment");
  let usable =
    summaryDetail?.lightweightCompletion === true &&
    (await ctx.prSurface.getHeadSha()) === ctx.headSha;
  if (
    !usable &&
    summaryDetail &&
    ctx.item.headSha === ctx.headSha &&
    (summaryDetail.ownVerdictKind === "published" ||
      (summaryDetail.ownVerdictKind === "partial" &&
        typeof summaryDetail.ownVerdictNote === "string" &&
        summaryDetail.ownVerdictNote.trim().length > 0)) &&
    typeof summaryDetail.ownCheckFailing === "boolean"
  ) {
    const operationKey = reviewSummaryOperationKey(ctx.item.resourceKey, ctx.reviewLens);
    const intent = await getOperationIntent(ctx.pool, ctx.item.id, operationKey);
    usable =
      intent?.workItemId === ctx.item.id &&
      intent.operationKey === operationKey &&
      intent.mutationKind === "github.summary_comment" &&
      intent.status === "reconciled" &&
      intent.detail.step === "summary_comment" &&
      intent.detail.resourceKey === ctx.item.resourceKey &&
      intent.detail.reviewLens === ctx.reviewLens &&
      intent.detail.operationMarker === operationIntentMarker(operationKey, ctx.item.id) &&
      matchesSummaryCommentReceipt(
        intent.detail[OPERATION_INTENT_RESULT_KEY],
        publishContext.progressCommentGithubId,
      ) &&
      (await ctx.prSurface.getHeadSha()) === ctx.headSha;
  }
  if (!usable) return false;
  const fence = fenceForEpoch(ctx.leaseEpoch);
  const storedVerdict = await postgresVerdictProjectionStore.getVerdictProjection(ctx.pool, {
    workItemId: ctx.item.id,
    projectionKind: "review_verdict",
    fence,
  });
  const unsettled = storedVerdict?.verdictStatus === "pending" ? storedVerdict : null;
  const settledRow =
    unsettled == null
      ? null
      : await postgresVerdictProjectionStore.upsertVerdictProjection(ctx.pool, {
          workItemId: unsettled.workItemId,
          projectionKind: unsettled.projectionKind,
          resourceKey: unsettled.resourceKey,
          reviewLens: ctx.reviewLens,
          headSha: ctx.headSha,
          payload: buildVerdictProjectionPayload({
            kind: "review_verdict",
            headSha: ctx.headSha,
            reviewLens: ctx.reviewLens,
            outcome: ownVerdictFromSummaryDetail(summaryDetail),
            commitStatusEnabled: ctx.commitStatusEnabled,
            summaryCommentId: publishContext.progressCommentGithubId,
            owner: ctx.item.owner,
            repo: ctx.item.repo,
            prNumber: ctx.item.prNumber,
          }),
          fence,
        });
  await cleanupWorkOutputArtifactBestEffort({
    client: ctx.pool,
    workItemId: ctx.item.id,
    artifactKind: "review_summary",
    fence,
  });
  try {
    if (unsettled == null) {
      await closeStoredReviewVerdict(ctx, {
        outcome: ownVerdictFromSummaryDetail(summaryDetail),
        summaryCommentId: publishContext.progressCommentGithubId,
      });
    } else if (settledRow != null) {
      await projectVerdictOutboxRow({
        pool: ctx.pool,
        prSurface: ctx.prSurface,
        row: settledRow,
        owner: ctx.item.owner,
        repo: ctx.item.repo,
        prNumber: ctx.item.prNumber,
        fence,
        signal: ctx.env.signal,
        summaryCommentIdOverride: publishContext.progressCommentGithubId,
      });
    }
  } catch (error) {
    logWarn("review_receipt_cleanup_deferred", {
      workItemId: ctx.item.id,
      installationId: ctx.item.installationId,
      message: errorMessage(error),
    });
  }
  return true;
}

async function resolveProjectProgressCommentUrl(
  ctx: ReviewWorkCtx,
  publishContext: ReviewExecutorPublishContext,
): Promise<string> {
  let commentId: number | null | undefined = publishContext.progressCommentGithubId;
  try {
    commentId =
      (await getSummaryCommentGithubId(ctx.pool, ctx.item.resourceKey, ctx.reviewLens)) ??
      publishContext.progressCommentGithubId;
  } catch (error) {
    logWarn("review_progress_comment_lookup_failed", {
      owner: ctx.item.owner,
      repo: ctx.item.repo,
      pr: ctx.item.prNumber,
      message: errorMessage(error),
    });
  }
  if (commentId == null) {
    const resolved = await ctx.prSurface
      .resolveProgressComment(REVIEW_SUMMARY_SENTINEL, publishContext.progressCommentGithubId)
      .catch(() => null);
    commentId = resolved?.id ?? null;
  }
  return (
    reviewCheckDetailsUrl(ctx.item.owner, ctx.item.repo, ctx.item.prNumber, commentId) ??
    `https://github.com/${ctx.item.owner}/${ctx.item.repo}/pull/${ctx.item.prNumber}`
  );
}

async function supersedePendingVerdictBestEffort(
  ctx: ReviewWorkCtx,
  row: VerdictProjectionRow | null,
) {
  if (row == null || row.verdictStatus !== "pending") return;
  await postgresVerdictProjectionStore
    .markVerdictProjectionSuperseded(ctx.pool, {
      workItemId: row.workItemId,
      projectionKind: row.projectionKind,
      fence: fenceForEpoch(ctx.leaseEpoch),
    })
    .catch((error: unknown) => {
      logWarn("verdict_projection_supersede_failed", {
        workItemId: ctx.item.id,
        message: errorMessage(error),
      });
    });
}

async function runClaimedReview(ctx: ReviewWorkCtx): Promise<DurableExecutionResult> {
  if (!ctx.payload.staleHeadRescheduled && ctx.payload.staleHeadReplacement !== undefined) {
    const staleHeadResult = await scheduleStaleHeadReplacement(ctx, () =>
      verdictFor(ctx, { summaryCommentId: null }).close({ kind: "stale_head" }),
    );
    if (staleHeadResult) return staleHeadResult;
  }

  const publishContext = await recordReviewPhaseSpan("db-read", () =>
    loadReviewExecutorPublishContext(ctx.pool, ctx.item.id, ctx.item.resourceKey, ctx.reviewLens),
  );
  if (await tryCompleteFromPublishedReceipt(ctx, publishContext)) return { kind: "completed" };

  await ctx.env.ensureReviewAccess?.();
  await verdictFor(ctx, { headSha: ctx.headSha, signal: ctx.env.signal }).pending();

  const fence = fenceForEpoch(ctx.leaseEpoch);
  const inputFingerprint = reviewSummaryArtifactInputFingerprint({
    workItemId: ctx.item.id,
    headSha: ctx.headSha,
    reviewLens: ctx.reviewLens,
  });
  const legacyInputFingerprint = legacyReviewSummaryArtifactInputFingerprint({
    workItemId: ctx.item.id,
    headSha: ctx.headSha,
    reviewLens: ctx.reviewLens,
  });

  let projectSucceeded = false;
  let projectedSummary: {
    readonly summaryCommentId: number;
    readonly settledOutcome: OwnVerdictOutcome;
  } | null = null;

  return runPhasedExecutor<SavedReviewSummaryArtifact, DurableExecutionResult>({
    pool: ctx.pool,
    workItemId: ctx.item.id,
    artifactKind: "review_summary",
    headSha: ctx.headSha,
    inputFingerprint,
    compatibleInputFingerprints: [legacyInputFingerprint],
    fence,
    maxPublicationAttempts: maxAttempts(ctx.cfg),
    verdictProjectionKind: "review_verdict",
    decode: decodeReviewSummaryArtifact,
    checkFreshness: async () => {
      if ((await ctx.prSurface.getHeadSha()) === ctx.headSha) {
        return { ok: true };
      }
      if (ctx.payload.staleHeadRescheduled) throw staleHeadReplacementExhaustedError(ctx.item);
      const reschedule = await scheduleStaleHeadReplacement(ctx, () =>
        closeStoredReviewVerdict(ctx, { outcome: { kind: "stale_head" } }),
      );
      if (reschedule) return { ok: false, result: reschedule };
      return { ok: true };
    },
    produce: async () => {
      const lightweight = await runLightweightCompletionOrSkip(ctx);
      if (lightweight.done) {
        return { kind: "short_circuit", result: lightweight.result };
      }

      const priorInlineFeedback = fetchPriorInlineFeedback(ctx);
      const staleHeadAtPublish = { value: false };
      const publishAbortState: { staleHead?: boolean } = {};
      const rateLimitCircuit = await openRunRateLimitCircuit({
        pool: ctx.pool,
        installationId: ctx.item.installationId,
        type: "review",
        workItemId: ctx.item.id,
        onOpened: () => {
          recordReviewMetric({ kind: "rate_limit_circuit_opened" });
        },
      });

      return runWithRateLimitCircuit(rateLimitCircuit, () =>
        ctx.env.withAdmittedRepositoryView(
          {
            repositorySizeKb: ctx.payload.repositorySizeKb,
            ...(lightweight.prefetchedPrFiles !== undefined
              ? { prFiles: lightweight.prefetchedPrFiles }
              : {}),
            baseSha: extractPullRequestBaseSha(ctx.env.pullRequest) ?? undefined,
          },
          async (repositoryView) => {
            const priorResult = await priorInlineFeedback;
            if (!priorResult.ok) throw priorResult.error;

            const checkoutCoverage = repositoryView.workspace.reader.getCoverage();
            const agentEventsContext = resolveAgentEventsContext(ctx.cfg, {
              pool: ctx.pool,
              workItemId: ctx.item.id,
              installationId: ctx.item.installationId,
              owner: ctx.item.owner,
              repo: ctx.item.repo,
              prNumber: ctx.item.prNumber,
            });
            if (agentEventsContext) {
              safeEmitCoverageEvent(agentEventsContext, ctx.cfg, {
                coverageMode: checkoutCoverage.mode,
                pathsInCheckout: checkoutCoverage.pathsInCheckout,
                truncated: checkoutCoverage.changeSetTruncated,
              });
            }

            const { repoPolicy, trustedContext } = await assembleTrustedReviewContext(
              repositoryView,
              priorResult.value,
              checkoutCoverage,
            );
            const timing = reviewRunTimingFromJob(ctx.env.job);
            const recordPublishStep = makeRecordPublishStep(ctx);
            const result = await runOrchestratedPrReview({
              cfg: ctx.cfg,
              prSurface: ctx.prSurface,
              owner: ctx.item.owner,
              repo: ctx.item.repo,
              prNumber: ctx.item.prNumber,
              headSha: ctx.headSha,
              mode: ctx.reviewLens,
              userSupplement: ctx.payload.userSupplement,
              trustedContext,
              workItemId: ctx.item.id,
              resumedPlacements: publishContext.resumedPlacements,
              cwd: repositoryView.agentCwd,
              workspace: repositoryView.workspace,
              repoPolicy,
              shouldLinkToSummary: publishContext.shouldLinkToSummary,
              progressCommentIdHint: publishContext.progressCommentGithubId,
              hasDescriptionReviewMap: prBodyHasDescriptionReviewMap(ctx.env.pullRequest?.body),
              initialPublishState: {
                published: publishContext.publishState.summaryPublished,
                inlineReviewIds: publishContext.publishState.inlineReviewIds,
                threadCallCount: publishContext.publishState.threadCallCount,
              },
              recordPublishStep,
              reviewSource: ctx.payload.source,
              staleHeadRescheduled: ctx.payload.staleHeadRescheduled,
              publishAbortState,
              timing,
              gate: reviewRunGate(ctx, timing, publishAbortState, staleHeadAtPublish),
              prTitle: ctx.env.pullRequest?.title ?? "",
              prBody: ctx.env.pullRequest?.body ?? null,
              shouldAbortPublish: async () => {
                if (await ctx.env.shouldAbortPublish()) return true;
                if ((await ctx.prSurface.getHeadSha()) !== ctx.headSha) {
                  staleHeadAtPublish.value = true;
                  publishAbortState.staleHead = true;
                  return true;
                }
                return false;
              },
              publicationMode: "plan",
              boss: ctx.boss,
              sessionContext: ctx.env.durability,
              signal: ctx.env.signal,
              escalation: ctx.env.escalation,
              createSession: ctx.createSession,
              botUserId: ctx.botUserId,
            });

            if (result.stopReason === "host_abort" && !result.published) {
              throw new AppError({
                domain: "agent",
                kind: "session_aborted",
                message: "Review stopped because the host aborted this run",
                context: { workItemId: ctx.item.id },
              });
            }
            if (staleHeadAtPublish.value || result.stopReason === "stale_head") {
              if (ctx.payload.staleHeadRescheduled) {
                throw staleHeadReplacementExhaustedError(ctx.item);
              }
              const reschedule = await scheduleStaleHeadReplacement(ctx, () =>
                closeStoredReviewVerdict(ctx, { outcome: { kind: "stale_head" } }),
              );
              if (reschedule) return { kind: "short_circuit" as const, result: reschedule };
            }

            const policyUnavailable =
              repositoryView.workspace.policySnapshot.kind === "unavailable";
            if (result.publicationPlan == null) {
              if (result.failureNoticeNeeded) {
                const inventory =
                  result.findingInventory ??
                  (await loadFindingInventoryOrUnavailable(ctx.prSurface, {
                    renames: new Map(),
                    deletedPaths: new Set(),
                    botUserId: ctx.botUserId,
                  }));
                await publishReviewRunFailureNotice({
                  cfg: ctx.cfg,
                  setup: { prSurface: ctx.prSurface },
                  summaryCoordination: recordPublishStep.summaryCommentCoordination,
                  owner: ctx.item.owner,
                  repo: ctx.item.repo,
                  prNumber: ctx.item.prNumber,
                  reviewMode: ctx.reviewLens,
                  publishAttempts: result.publishAttempts,
                  ...(result.lastFailure != null ? { lastFailure: result.lastFailure } : {}),
                  findingView: buildFindingView(
                    inventory,
                    { kind: "not_reviewed" },
                    ctx.cfg.review.checkFailSeverity,
                  ),
                });
              }
              return {
                kind: "short_circuit" as const,
                result: await handleReviewPublishResult(ctx, result, policyUnavailable),
              };
            }

            const renames: Array<readonly [string, string]> = [];
            const deletedPaths: string[] = [];
            for (const file of repositoryView.workspace.reader.changedFiles) {
              if (file.status === "renamed" && file.oldPath != null) {
                renames.push([file.oldPath, file.path]);
              }
              if (file.status === "deleted") {
                deletedPaths.push(file.path);
              }
            }

            const output: SavedReviewSummaryArtifact = {
              payload: result.publicationPlan.payload,
              ledger: result.publicationPlan.ledger,
              coverage: result.publicationPlan.coverage,
              ...(result.publicationPlan.plannedInlineBatches != null &&
              result.publicationPlan.plannedInlineBatches.length > 0
                ? { plannedInlineBatches: result.publicationPlan.plannedInlineBatches }
                : {}),
              ...(result.publicationPlan.policyAlert === undefined
                ? {}
                : { policyAlert: result.publicationPlan.policyAlert }),
              policyUnavailable,
              ...(renames.length > 0 ? { renames } : {}),
              ...(deletedPaths.length > 0 ? { deletedPaths } : {}),
              ...(result.publicationPlan.declaredDuplicateGroups != null &&
              result.publicationPlan.declaredDuplicateGroups.length > 0
                ? { declaredDuplicateGroups: result.publicationPlan.declaredDuplicateGroups }
                : {}),
              ...(result.publicationPlan.startedAtMs === undefined
                ? {}
                : { startedAtMs: result.publicationPlan.startedAtMs }),
            };

            const initialOutcome = computeVerdictOutcomeForPlan({
              plan: output,
              findingInventory: result.findingInventory,
              checkFailSeverity: ctx.cfg.review.checkFailSeverity,
            });
            const verdictPayload = buildVerdictProjectionPayload({
              kind: "review_verdict",
              headSha: ctx.headSha,
              reviewLens: ctx.reviewLens,
              outcome: initialOutcome,
              commitStatusEnabled: ctx.commitStatusEnabled,
              summaryCommentId: publishContext.progressCommentGithubId,
              owner: ctx.item.owner,
              repo: ctx.item.repo,
              prNumber: ctx.item.prNumber,
              provisional: true,
            });

            return {
              kind: "output" as const,
              output,
              verdictProjection: {
                projectionKind: "review_verdict" as const,
                resourceKey: ctx.item.resourceKey,
                reviewLens: ctx.reviewLens,
                headSha: ctx.headSha,
                payload: verdictPayload,
              },
            };
          },
        ),
      );
    },
    project: async (saved, meta) => {
      projectSucceeded = false;
      projectedSummary = null;
      if (meta.fromArtifact) {
        logInfo("work_output_artifact_reused", {
          workItemId: ctx.item.id,
          artifactKind: "review_summary",
          headSha: ctx.headSha,
          attemptCount: meta.publicationAttempt,
        });
      }
      const publishAttempts = Math.max(0, meta.publicationAttempt - 1);

      const staleHeadAtPublish = { value: false };
      const publishAbortState: { staleHead?: boolean } = {};
      const recordPublishStep = makeRecordPublishStep(ctx);
      const findingInventory = await loadFindingInventoryOrUnavailable(ctx.prSurface, {
        renames: new Map(saved.renames ?? []),
        deletedPaths: new Set(saved.deletedPaths ?? []),
        botUserId: ctx.botUserId,
      });
      const publishSession = createReviewPublishSession({
        cfg: ctx.cfg,
        ctx: {
          owner: ctx.item.owner,
          repo: ctx.item.repo,
          prNumber: ctx.item.prNumber,
          headSha: ctx.headSha,
          hasDescriptionReviewMap: prBodyHasDescriptionReviewMap(ctx.env.pullRequest?.body),
        },
        prSurface: ctx.prSurface,
        findingInventory,
        mode: ctx.reviewLens,
        botUserId: ctx.botUserId,
        shouldLinkToSummary: publishContext.shouldLinkToSummary,
        progressCommentIdHint: publishContext.progressCommentGithubId,
        recordPublishStep,
        agentEvents: resolveAgentEventsContext(ctx.cfg, ctx.env.durability) ?? undefined,
        workItemId: ctx.item.id,
        operationIntent: {
          client: ctx.pool,
          workItemId: ctx.item.id,
          resourceKey: ctx.item.resourceKey,
          leaseEpoch: ctx.leaseEpoch,
        },
        pool: ctx.pool,
        installationId: ctx.item.installationId,
        boss: ctx.boss,
        verdictWorkItemId: ctx.item.id,
        verdictResourceKey: ctx.item.resourceKey,
        verdictLeaseEpoch: ctx.leaseEpoch,
        resolveProgressCommentUrl: () => resolveProjectProgressCommentUrl(ctx, publishContext),
        shouldAbortPublish: async () => {
          if (await ctx.env.shouldAbortPublish()) return true;
          if ((await ctx.prSurface.getHeadSha()) !== ctx.headSha) {
            staleHeadAtPublish.value = true;
            publishAbortState.staleHead = true;
            return true;
          }
          return false;
        },
        publishAbortState,
        ...(saved.policyAlert === undefined ? {} : { policyAlert: saved.policyAlert }),
      });

      for (const group of saved.declaredDuplicateGroups ?? []) {
        publishSession.duplicateCleanup.declare(group);
      }

      const handleStopped = async (
        reason: "superseded" | "stale_head",
        stepsCompleted: number,
      ): Promise<DurableExecutionResult> => {
        await supersedePendingVerdictBestEffort(ctx, meta.verdictProjection);
        if (staleHeadAtPublish.value || reason === "stale_head") {
          if (ctx.payload.staleHeadRescheduled) {
            throw staleHeadReplacementExhaustedError(ctx.item);
          }
          const reschedule = await scheduleStaleHeadReplacement(ctx, () =>
            closeStoredReviewVerdict(ctx, { outcome: { kind: "stale_head" } }),
          );
          if (reschedule) return reschedule;
        }
        return handleReviewPublishResult(
          ctx,
          {
            lastAssistant: {
              role: "assistant",
              content: [],
              api: "openai-responses",
              provider: ctx.cfg.models.provider,
              model: ctx.cfg.models.model,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "stop",
              timestamp: Date.now(),
            },
            published: false,
            publishSuperseded: true,
            publishAttempts,
            publishStepCount: stepsCompleted,
            coverage: saved.coverage,
          },
          saved.policyUnavailable,
        );
      };

      const publishedBatchOutcomes: PublishedPlannedBatchOutcome[] = [];
      let completedSteps = 0;
      for (const batch of saved.plannedInlineBatches ?? []) {
        const batchResult = await publishPlannedInlineBatch(batch, publishSession);
        if (batchResult.kind === "stopped") {
          return handleStopped(batchResult.reason, completedSteps);
        }
        publishedBatchOutcomes.push(batchResult);
        completedSteps += 1;
      }

      const effectiveLedger = reconcileLedgerAfterPlannedBatches(
        saved.ledger,
        publishedBatchOutcomes,
      );
      const effectivePayload =
        publishedBatchOutcomes.length > 0
          ? { ...saved.payload, findings: ledgerFindings(effectiveLedger) }
          : saved.payload;

      const published = await publishReviewSummaryOnly(publishSession, {
        payload: effectivePayload,
        ledger: effectiveLedger,
        coverage: saved.coverage,
        ...(saved.startedAtMs === undefined ? {} : { startedAtMs: saved.startedAtMs }),
        deferVerdictProjection: true,
      });
      if (published.kind === "stopped") {
        return handleStopped(published.reason, completedSteps);
      }
      completedSteps += 1;
      const closeOutcome = closeOutcomeForCoverage(saved.coverage, published.check);
      const settledOutcome: OwnVerdictOutcome =
        closeOutcome.kind === "not_published"
          ? { kind: "published", ...published.check }
          : closeOutcome;
      projectSucceeded = true;
      projectedSummary = {
        summaryCommentId: published.summaryCommentId,
        settledOutcome,
      };

      if (meta.verdictProjection == null) {
        const verdictPayload = buildVerdictProjectionPayload({
          kind: "review_verdict",
          headSha: ctx.headSha,
          reviewLens: ctx.reviewLens,
          outcome: settledOutcome,
          commitStatusEnabled: ctx.commitStatusEnabled,
          summaryCommentId: published.summaryCommentId,
          owner: ctx.item.owner,
          repo: ctx.item.repo,
          prNumber: ctx.item.prNumber,
        });
        const row = await postgresVerdictProjectionStore.upsertVerdictProjection(ctx.pool, {
          workItemId: ctx.item.id,
          projectionKind: "review_verdict",
          resourceKey: ctx.item.resourceKey,
          reviewLens: ctx.reviewLens,
          headSha: ctx.headSha,
          payload: verdictPayload,
          fence,
        });
        if (row != null) {
          await projectVerdictOutboxRow({
            pool: ctx.pool,
            prSurface: ctx.prSurface,
            row,
            owner: ctx.item.owner,
            repo: ctx.item.repo,
            prNumber: ctx.item.prNumber,
            fence,
            signal: ctx.env.signal,
            summaryCommentIdOverride: published.summaryCommentId,
          });
        }
      }

      return handleReviewPublishResult(
        ctx,
        {
          lastAssistant: {
            role: "assistant",
            content: [],
            api: "openai-responses",
            provider: ctx.cfg.models.provider,
            model: ctx.cfg.models.model,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          },
          published: true,
          publishSuperseded: false,
          publishAttempts,
          publishStepCount: completedSteps,
          coverage: saved.coverage,
          findingCheck: published.check,
        },
        saved.policyUnavailable,
        { skipVerdictClose: true },
      );
    },
    projectVerdict: async (verdictRow) => {
      if (!projectSucceeded || projectedSummary == null) return;
      const summary = projectedSummary;
      const refreshedPayload = buildVerdictProjectionPayload({
        kind: "review_verdict",
        headSha: ctx.headSha,
        reviewLens: ctx.reviewLens,
        outcome: summary.settledOutcome,
        commitStatusEnabled: ctx.commitStatusEnabled,
        summaryCommentId: summary.summaryCommentId,
        owner: ctx.item.owner,
        repo: ctx.item.repo,
        prNumber: ctx.item.prNumber,
      });
      const refreshedRow =
        (await postgresVerdictProjectionStore.upsertVerdictProjection(ctx.pool, {
          workItemId: verdictRow.workItemId,
          projectionKind: verdictRow.projectionKind,
          resourceKey: verdictRow.resourceKey,
          reviewLens: ctx.reviewLens,
          headSha: ctx.headSha,
          payload: refreshedPayload,
          fence,
        })) ?? verdictRow;
      await projectVerdictOutboxRow({
        pool: ctx.pool,
        prSurface: ctx.prSurface,
        row: refreshedRow,
        owner: ctx.item.owner,
        repo: ctx.item.repo,
        prNumber: ctx.item.prNumber,
        fence,
        signal: ctx.env.signal,
        summaryCommentIdOverride: summary.summaryCommentId,
      });
    },
    cleanupOnProject: () => projectSucceeded,
  });
}

export type ReviewRunDependencies = {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly getBotIdentity: () => Promise<BotIdentity>;
  readonly createSession: typeof createFeaturePiSession;
};

function pullRequestClosed(pullRequest: PullRequestForFileList | undefined): boolean {
  return pullRequest != null && (pullRequest.merged === true || pullRequest.state === "closed");
}

export async function runReviewForWorkItem(
  item: ReviewWorkItem,
  env: DurableExecutionContext,
  deps: ReviewRunDependencies,
): Promise<DurableExecutionResult> {
  const { cfg, pool, boss } = deps;
  const reviewLens = item.reviewLens;
  const payload = item.payload;
  initReviewRunMetrics({
    provider: cfg.models.provider,
    model: cfg.models.model,
    mode: reviewLens,
  });
  const profile = createReviewProfileSession({
    cfg,
    item,
    reviewLens,
    payload,
    getClaim: () => env.claim,
  });
  let botUserId: number;
  try {
    const bot = await deps.getBotIdentity();
    bindSurfaceBotUserId(env.prSurface, bot.userId);
    botUserId = bot.userId;
  } catch (error) {
    logWarn("prior_inline_feedback_fetch_failed", {
      owner: item.owner,
      repo: item.repo,
      pr: item.prNumber,
      reviewLens,
      message: errorMessage(error),
    });
    throw error;
  }
  const result = await runClaimedReview({
    cfg,
    pool,
    boss,
    item,
    reviewLens,
    payload,
    env,
    prSurface: env.prSurface,
    headSha: env.headSha,
    leaseEpoch: env.leaseEpoch,
    commitStatusEnabled: cfg.features.commitStatus,
    profile,
    botUserId,
    createSession: deps.createSession,
  });
  const completion = profile.capture();
  const finished = result.kind === "completed" && completion ? { ...result, completion } : result;
  if (result.kind !== "completed") return finished;
  const followUp = await schedulePushFollowUp({
    pool,
    item,
    payload,
    reviewCadence: cfg.features.reviewCadence,
    prSurface: env.prSurface,
    boundHeadSha: env.headSha,
    leaseEpoch: env.leaseEpoch,
    pullRequestClosed: pullRequestClosed(env.pullRequest),
    boss,
  });
  return followUp ?? finished;
}
