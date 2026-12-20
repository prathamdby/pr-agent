import { join } from "node:path";
import type { Pool } from "pg";
import type { JobWithMetadata, PgBoss } from "pg-boss";
import { prBodyHasDescriptionReviewMap } from "../agent/description/descriptionRender.ts";
import { resolveAgentEventsContext, safeEmitCoverageEvent } from "../agent/runtime/agentEvents.ts";
import { assistantFromText } from "../agent/runtime/featureSession.ts";
import {
  openRunRateLimitCircuit,
  type createFeaturePiSession,
} from "../agent/runtime/featureSession.ts";
import type { DurableExecutionContext, DurableExecutionResult } from "../agentWork/durableJob.ts";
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
  reviewVerdict,
  type OwnVerdictOutcome,
} from "../agentWork/reviewVerdict.ts";
import type { ReviewWorkItem, ReviewWorkPayload } from "../agentWork/types.ts";
import { getWorkItem, shouldSkipWork } from "../agentWork/workItemStateRepository.ts";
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
import { runOrchestratedPrReview } from "./orchestrator/orchestratorRun.ts";
import type { ReviewRunGate, ReviewRunTiming } from "./orchestrator/orchestratorTypes.ts";
import {
  buildReviewPathProfile,
  buildReviewPreflightMetadataFromPullRequestFiles,
} from "./placement.ts";
import {
  cleanupWorkOutputArtifactBestEffort,
  loadValidatedWorkOutputArtifact,
  postgresWorkOutputArtifactStore,
} from "../agentWork/saveThenPublish.ts";
import { fenceForEpoch } from "../agentWork/writeFence.ts";
import { loadFindingInventoryOrUnavailable } from "./findingMarker.ts";
import { publishReviewSummaryOnly } from "./publish/publishSummaryOnly.ts";
import {
  attachSummaryCommentCoordination,
  createReviewPublishSession,
  tryPublishCloseOutcomeReview,
} from "./publish/reviewPublish.ts";
import {
  decodeReviewSummaryArtifact,
  reviewSummaryArtifactInputFingerprint,
} from "./publish/reviewSummaryArtifact.ts";
import {
  loadAgentInstructionFiles,
  loadRepoPolicy,
  renderAgentInstructionFilesBlock,
  renderProposedPolicyChanges,
  renderRepoPolicyBlock,
} from "./repoPolicy.ts";
import type { ReviewMode } from "./reviewSchema.ts";
import { fetchPriorInlineFeedbackBlockForReview } from "./run/reviewPriorFeedback.ts";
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
  readonly getBotIdentity: () => Promise<BotIdentity>;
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
  return {
    check: async () => {
      if (deadlineReached()) return { kind: "finalize", reason: "deadline" };
      if (await shouldSkipWork(ctx.pool, ctx.item)) {
        const fresh = await getWorkItem(ctx.pool, ctx.item.id);
        const attribution = fresh?.type === "review" ? fresh.payload.cancelAttribution : undefined;
        return attribution != null
          ? { kind: "stop", reason: "cancelled", attribution }
          : { kind: "stop", reason: "superseded" };
      }
      if (deadlineReached()) return { kind: "finalize", reason: "deadline" };
      if ((await ctx.prSurface.getHeadSha()) !== ctx.headSha) {
        staleHeadAtPublish.value = true;
        publishAbortState.staleHead = true;
        return { kind: "stop", reason: "stale_head" };
      }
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
    const bot = await ctx.getBotIdentity();
    return {
      ok: true,
      value: await fetchPriorInlineFeedbackBlockForReview({
        prSurface: ctx.prSurface,
        botUserId: bot.userId,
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
      await closeStoredReviewVerdict(ctx, { outcome: { kind: "superseded" } });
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
      await closeStoredReviewVerdict(ctx, { outcome: { kind: "not_published" }, lastFailure });
    }
  } else {
    ctx.profile.record({
      outcome,
      publishAttempts: result.publishAttempts,
      publishStepCount: result.publishStepCount,
    });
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

async function runFullReviewAgainstRepositoryView(
  ctx: ReviewWorkCtx,
  opts: {
    readonly publishContext: ReviewExecutorPublishContext;
    readonly publishAbortState: { staleHead?: boolean };
    readonly staleHeadAtPublish: { value: boolean };
    readonly priorInlineFeedback: Promise<SettledPriorInlineFeedback>;
    readonly repositoryView: PrRepositoryView;
  },
): Promise<DurableExecutionResult> {
  const { publishContext, publishAbortState, staleHeadAtPublish, repositoryView } = opts;
  const priorResult = await opts.priorInlineFeedback;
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
    recordPublishStep: attachSummaryCommentCoordination(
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
    ),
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
    saveSummaryArtifact: async (artifact) => {
      const renames: Array<readonly [string, string]> = [];
      const deletedPaths: string[] = [];
      for (const file of repositoryView.workspace.reader.changedFiles) {
        if (file.status === "renamed" && file.oldPath != null)
          renames.push([file.oldPath, file.path]);
        if (file.status === "deleted") deletedPaths.push(file.path);
      }
      await postgresWorkOutputArtifactStore.saveWorkOutputArtifact(ctx.pool, {
        workItemId: ctx.item.id,
        artifactKind: "review_summary",
        headSha: ctx.headSha,
        inputFingerprint: reviewSummaryArtifactInputFingerprint({
          workItemId: ctx.item.id,
          headSha: ctx.headSha,
          reviewLens: ctx.reviewLens,
        }),
        payload: {
          payload: artifact.payload,
          ledger: artifact.ledger,
          coverage: artifact.coverage,
          ...(artifact.policyAlert === undefined ? {} : { policyAlert: artifact.policyAlert }),
          policyUnavailable: repositoryView.workspace.policySnapshot.kind === "unavailable",
          ...(renames.length > 0 ? { renames } : {}),
          ...(deletedPaths.length > 0 ? { deletedPaths } : {}),
          ...(artifact.declaredDuplicateGroups != null &&
          artifact.declaredDuplicateGroups.length > 0
            ? { declaredDuplicateGroups: artifact.declaredDuplicateGroups }
            : {}),
          ...(artifact.startedAtMs === undefined ? {} : { startedAtMs: artifact.startedAtMs }),
        },
        fence: fenceForEpoch(ctx.leaseEpoch),
        attemptCount: ctx.env.claim?.attemptCount ?? ctx.item.attemptCount,
      });
    },
    boss: ctx.boss,
    sessionContext: ctx.env.durability,
    signal: ctx.env.signal,
    escalation: ctx.env.escalation,
    createSession: ctx.createSession,
  });

  if (result.stopReason === "host_abort" && !result.published) {
    throw new AppError({
      domain: "agent",
      kind: "session_aborted",
      message: "Review stopped because the host aborted this run",
      context: { workItemId: ctx.item.id },
    });
  }
  if (staleHeadAtPublish.value) {
    if (ctx.payload.staleHeadRescheduled) throw staleHeadReplacementExhaustedError(ctx.item);
    const reschedule = await scheduleStaleHeadReplacement(ctx, () =>
      closeStoredReviewVerdict(ctx, { outcome: { kind: "stale_head" } }),
    );
    if (reschedule) return reschedule;
  }
  if (result.published) {
    await cleanupWorkOutputArtifactBestEffort({
      client: ctx.pool,
      workItemId: ctx.item.id,
      artifactKind: "review_summary",
      fence: fenceForEpoch(ctx.leaseEpoch),
    });
  }
  return handleReviewPublishResult(
    ctx,
    result,
    repositoryView.workspace.policySnapshot.kind === "unavailable",
  );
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
  await cleanupWorkOutputArtifactBestEffort({
    client: ctx.pool,
    workItemId: ctx.item.id,
    artifactKind: "review_summary",
    fence: fenceForEpoch(ctx.leaseEpoch),
  });
  try {
    await closeStoredReviewVerdict(ctx, {
      outcome: ownVerdictFromSummaryDetail(summaryDetail),
      summaryCommentId: publishContext.progressCommentGithubId,
    });
  } catch (error) {
    logWarn("review_receipt_cleanup_deferred", {
      workItemId: ctx.item.id,
      installationId: ctx.item.installationId,
      message: errorMessage(error),
    });
  }
  return true;
}

async function tryReplaySavedReviewSummary(
  ctx: ReviewWorkCtx,
  publishContext: ReviewExecutorPublishContext,
): Promise<DurableExecutionResult | null> {
  const fence = fenceForEpoch(ctx.leaseEpoch);
  const inputFingerprint = reviewSummaryArtifactInputFingerprint({
    workItemId: ctx.item.id,
    headSha: ctx.headSha,
    reviewLens: ctx.reviewLens,
  });
  const saved = await loadValidatedWorkOutputArtifact({
    client: ctx.pool,
    workItemId: ctx.item.id,
    artifactKind: "review_summary",
    headSha: ctx.headSha,
    inputFingerprint,
    fence,
    decode: decodeReviewSummaryArtifact,
  });
  if (saved == null) return null;

  await ctx.env.beginAttempt();
  logInfo("work_output_artifact_reused", {
    workItemId: ctx.item.id,
    artifactKind: "review_summary",
    headSha: ctx.headSha,
    attemptCount: ctx.env.claim?.attemptCount ?? ctx.item.attemptCount,
  });

  if ((await ctx.prSurface.getHeadSha()) !== ctx.headSha) {
    if (ctx.payload.staleHeadRescheduled) throw staleHeadReplacementExhaustedError(ctx.item);
    const reschedule = await scheduleStaleHeadReplacement(ctx, () =>
      closeStoredReviewVerdict(ctx, { outcome: { kind: "stale_head" } }),
    );
    if (reschedule) return reschedule;
  }

  const staleHeadAtPublish = { value: false };
  const publishAbortState: { staleHead?: boolean } = {};
  const recordPublishStep = attachSummaryCommentCoordination(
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
  const findingInventory = await loadFindingInventoryOrUnavailable(ctx.prSurface, {
    renames: new Map(saved.renames ?? []),
    deletedPaths: new Set(saved.deletedPaths ?? []),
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

  const published = await publishReviewSummaryOnly(publishSession, {
    payload: saved.payload,
    ledger: saved.ledger,
    coverage: saved.coverage,
    ...(saved.startedAtMs === undefined ? {} : { startedAtMs: saved.startedAtMs }),
  });
  if (published.kind === "stopped") {
    if (staleHeadAtPublish.value || published.reason === "stale_head") {
      if (ctx.payload.staleHeadRescheduled) throw staleHeadReplacementExhaustedError(ctx.item);
      const reschedule = await scheduleStaleHeadReplacement(ctx, () =>
        closeStoredReviewVerdict(ctx, { outcome: { kind: "stale_head" } }),
      );
      if (reschedule) return reschedule;
    }
    return handleReviewPublishResult(
      ctx,
      {
        lastAssistant: assistantFromText(ctx.cfg, "", ctx.cfg.models.provider),
        published: false,
        publishSuperseded: true,
        publishAttempts: 1,
        publishStepCount: 0,
        coverage: saved.coverage,
      },
      saved.policyUnavailable,
    );
  }

  await cleanupWorkOutputArtifactBestEffort({
    client: ctx.pool,
    workItemId: ctx.item.id,
    artifactKind: "review_summary",
    fence,
  });
  return handleReviewPublishResult(
    ctx,
    {
      lastAssistant: assistantFromText(ctx.cfg, "", ctx.cfg.models.provider),
      published: true,
      publishSuperseded: false,
      publishAttempts: 1,
      publishStepCount: 1,
      coverage: saved.coverage,
      findingCheck: published.check,
    },
    saved.policyUnavailable,
  );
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

  const replayed = await tryReplaySavedReviewSummary(ctx, publishContext);
  if (replayed != null) return replayed;

  const lightweight = await runLightweightCompletionOrSkip(ctx);
  if (lightweight.done) return lightweight.result;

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
      (repositoryView) =>
        runFullReviewAgainstRepositoryView(ctx, {
          publishContext,
          publishAbortState,
          staleHeadAtPublish,
          priorInlineFeedback,
          repositoryView,
        }),
    ),
  );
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
    getBotIdentity: deps.getBotIdentity,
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
