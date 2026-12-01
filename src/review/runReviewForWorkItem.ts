import { buildReviewSizeBudget } from "./run/reviewSizeBudget.ts";
import { buildReviewPathProfile } from "./placement/reviewPathProfile.ts";
import type { BotIdentity } from "../github/appAuth.ts";
import {
  createPublishContext,
  OPERATION_INTENT_RESULT_KEY,
  operationIntentMarker,
  reviewSummaryOperationKey,
} from "../agentWork/publishOnce.ts";
import { getOperationIntent } from "../agentWork/operationIntentRepository.ts";
import { isRecord } from "../util/typeGuards.ts";
import { join } from "node:path";
import type { Pool } from "pg";
import type { JobWithMetadata, PgBoss } from "pg-boss";
import {
  type Config,
  isAgentInstructionPath,
  MAX_REPO_POLICY_BYTES,
  MAX_AGENT_INSTRUCTION_BYTES,
  REPO_POLICY_DIRNAME,
  MAX_PR_FILES_LISTED,
  MAX_PR_FILES_PATCH_BYTES,
  REVIEW_FINALIZATION_WINDOW_MS,
} from "../settings/index.ts";
import {
  degradedReasonFromReviewFlags,
  durationMsFromClaim,
  reviewWorkOutcome,
  workFailureReasonFromClassified,
  type WorkCompletedOutcome,
} from "../analytics/workCompleted.ts";
import { AppError } from "../errors/appError.ts";
import { classifyFailure, classifiedFailureLogFields } from "../errors/classifiedFailure.ts";
import type { PrSurface } from "../github/prSurface.ts";
import { runWithRateLimitCircuit } from "../github/rateLimitCircuit.ts";
import { openRunRateLimitCircuit } from "../agent/runtime/rateLimitCircuit.ts";
import {
  assertPullRequestFilesHeadSha,
  type ListPullRequestFilesResult,
  type PullRequestForFileList,
} from "../github/listPullRequestFiles.ts";
import { runOrchestratedPrReview } from "./orchestrator/orchestratorRun.ts";
import type { ReviewRunResult } from "./run/reviewRunTypes.ts";
import type { ReviewRunGate, ReviewRunTiming } from "./orchestrator/orchestratorTypes.ts";
import { loadRepoPolicy, renderRepoPolicyBlock } from "./repoPolicy.ts";
import {
  loadAgentInstructionFiles,
  renderAgentInstructionFilesBlock,
} from "./agentInstructionFiles.ts";
import { renderProposedPolicyChanges } from "./proposedPolicyChanges.ts";
import { policyProvenance } from "./policySnapshotUse.ts";
import { buildTrustedReviewContextForReview } from "../prompts/orchestrator/prompt.ts";
import { fetchPriorInlineFeedbackBlockForReview } from "./run/reviewTrustedContext.ts";
import {
  loadRawFindingInventory,
  type RawFindingInventory,
} from "./findingIdentity/findingInventory.ts";
import {
  resolveAgentEventsContext,
  safeEmitCoverageEvent,
} from "../agent/runtime/agentEventSink.ts";
import { buildReviewPreflightMetadataFromPullRequestFiles } from "./placement/reviewPreflightFiles.ts";
import type { ReviewMode } from "./reviewSchema.ts";
import {
  initReviewRunMetrics,
  logReviewRunCompleted,
  recordReviewMetric,
  recordReviewPhaseSpan,
  setReviewRunMetricFields,
  snapshotReviewRunMetrics,
} from "./run/reviewRunMetrics.ts";
import { logInfo, logWarn } from "../evlog.ts";
import { attachSummaryCommentCoordination } from "./publish/reviewSummaryComment.ts";
import { tryPublishCloseOutcomeReview } from "./publish/publishCloseOutcomeReview.ts";
import type { createFeaturePiSession } from "../agent/runtime/createFeatureSession.ts";
import type { PrRepositoryView } from "../prWorkspace/prRepositoryView.ts";
import { prBodyHasDescriptionReviewMap } from "../agent/description/descriptionRender.ts";
import { tryLightweightAutoReviewCompletion } from "../agentWork/reviewLightweightCompletion.ts";
import {
  closeOutcomeForCoverage,
  reviewVerdict,
  type OwnVerdictOutcome,
  ownVerdictFromSummaryDetail,
} from "../agentWork/reviewVerdict.ts";
import {
  getSummaryCommentGithubId,
  loadReviewExecutorPublishContext,
  type ReviewExecutorPublishContext,
} from "../agentWork/publishRecordRepository.ts";
import { getWorkItem, shouldSkipWork } from "../agentWork/workItemStateRepository.ts";

import {
  schedulePushFollowUp,
  staleHeadReplacementExhaustedError,
  tryBuildStaleReviewRescheduleResult,
  type StaleReviewRescheduleResult,
} from "../agentWork/reviewReschedule.ts";
import type { EscalationPlan } from "../agentWork/retryPolicy.ts";
import {
  type DurableExecutionContext,
  type DurableExecutionResult,
} from "../agentWork/durableJob.ts";
import { type ReviewWorkItem, type ReviewWorkPayload } from "../agentWork/types.ts";
import type { ReviewProfileFields, WorkCompletion } from "../analytics/workCompleted.ts";
import type { ReviewRunMetricsSnapshot } from "./run/reviewRunMetrics.ts";
import { errorMessage } from "../errors/errorMessage.ts";
import { createReviewArtifactBinding, encodeReviewArtifact } from "./recovery/reviewArtifacts.ts";
import { openReviewRecovery } from "./recovery/reviewRecovery.ts";
import {
  reviewRecoveryBaseSha,
  reviewRecoveryInputDigest,
  reviewRecoveryModelApis,
} from "./recovery/reviewRecoveryBinding.ts";
import { openReviewArtifactStore } from "../agentWork/reviewArtifactRepository.ts";

type ReviewDegradationReason = "publish_not_completed" | "repo_policy_unavailable";

type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

type SettledPriorInlineFeedback = Result<string | undefined>;

type LightweightPhaseResult =
  | { readonly done: true; readonly result: DurableExecutionResult }
  | { readonly done: false; readonly prefetchedPrFiles: ListPullRequestFilesResult | undefined };

function reviewRunTimingFromJob(job: JobWithMetadata<{ workItemId: string }>) {
  const startedOnMs = job.startedOn.getTime();
  const returnByMs = startedOnMs + job.expireInSeconds * 1000 * 0.8;
  const modelStopAtMs = Math.max(startedOnMs, returnByMs - REVIEW_FINALIZATION_WINDOW_MS);
  return ((pinnedReturn: ReviewRunTiming) => pinnedReturn)({
    returnByMs,
    modelStopAtMs,
    remainingModelMs: (now = Date.now()) => Math.max(0, modelStopAtMs - now),
    remainingTotalMs: (now = Date.now()) => Math.max(0, returnByMs - now),
  });
}

function reviewRunGate(args: {
  readonly pool: Pool;
  readonly item: ReviewWorkItem;
  readonly headSha: string;
  readonly timing: ReviewRunTiming;
  readonly prSurface: PrSurface;
  readonly publishAbortState: { staleHead?: boolean };
  readonly staleHeadAtPublish: { value: boolean };
}) {
  const deadlineReached = () =>
    Date.now() >= args.timing.modelStopAtMs || Date.now() >= args.timing.returnByMs;
  return ((pinnedReturn: ReviewRunGate) => pinnedReturn)({
    check: async () => {
      if (deadlineReached()) return { kind: "finalize", reason: "deadline" };
      if (await shouldSkipWork(args.pool, args.item)) {
        const fresh = await getWorkItem(args.pool, args.item.id);
        const attribution = fresh?.type === "review" ? fresh.payload.cancelAttribution : undefined;
        if (attribution != null) {
          return { kind: "stop", reason: "cancelled", attribution };
        }
        return { kind: "stop", reason: "superseded" };
      }
      if (deadlineReached()) return { kind: "finalize", reason: "deadline" };
      const latestHeadSha = await args.prSurface.getHeadSha();
      if (latestHeadSha !== args.headSha) {
        args.staleHeadAtPublish.value = true;
        args.publishAbortState.staleHead = true;
        return { kind: "stop", reason: "stale_head" };
      }
      if (deadlineReached()) return { kind: "finalize", reason: "deadline" };
      return { kind: "continue" };
    },
  });
}

async function scheduleStaleHeadReplacement(args: {
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly item: ReviewWorkItem;
  readonly leaseEpoch: number | null;
  readonly beforeBuild?: () => Promise<void>;
}) {
  if (args.leaseEpoch == null) {
    throw new AppError({
      domain: "agent_work",
      kind: "pr_actor_lease_lost",
      message: "PR actor lease is no longer held by this execution",
      context: { workItemId: args.item.id },
    });
  }
  if (await shouldSkipWork(args.pool, args.item)) {
    return ((
      pinnedReturn:
        | (StaleReviewRescheduleResult | undefined)
        | Promise<StaleReviewRescheduleResult | undefined>,
    ) => pinnedReturn)(undefined);
  }
  await args.beforeBuild?.();
  return ((
    pinnedReturn:
      | (StaleReviewRescheduleResult | undefined)
      | Promise<StaleReviewRescheduleResult | undefined>,
  ) => pinnedReturn)(
    (await tryBuildStaleReviewRescheduleResult(args.pool, args.item, args.leaseEpoch, args.boss)) ??
      undefined,
  );
}

async function handleStaleHeadReschedule(args: {
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly payload: ReviewWorkPayload;
  readonly prSurface: PrSurface;
  readonly leaseEpoch: number | null;
  readonly commitStatusEnabled: boolean;
}) {
  const { pool, item, reviewLens, payload, prSurface, leaseEpoch, commitStatusEnabled } = args;
  if (
    (payload.source !== "slash" && payload.source !== "auto") ||
    payload.staleHeadRescheduled ||
    payload.staleHeadReplacement === undefined
  ) {
    return ((
      pinnedReturn:
        | (StaleReviewRescheduleResult | undefined)
        | Promise<StaleReviewRescheduleResult | undefined>,
    ) => pinnedReturn)(undefined);
  }
  return ((
    pinnedReturn:
      | (StaleReviewRescheduleResult | undefined)
      | Promise<StaleReviewRescheduleResult | undefined>,
  ) => pinnedReturn)(
    scheduleStaleHeadReplacement({
      pool,
      boss: args.boss,
      item,
      leaseEpoch,
      beforeBuild: async () => {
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
          commitStatusEnabled,
          summaryCommentId: null,
        }).close({ kind: "stale_head" });
      },
    }),
  );
}

async function closeStoredReviewVerdict(args: {
  readonly pool: Pool;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly prSurface: PrSurface;
  readonly leaseEpoch: number | null;
  readonly commitStatusEnabled: boolean;
  readonly outcome: OwnVerdictOutcome;
  readonly summaryCommentId?: number | null;
  readonly lastFailure?: ReviewRunResult["lastFailure"];
}) {
  const {
    pool,
    item,
    reviewLens,
    prSurface,
    leaseEpoch,
    commitStatusEnabled,
    outcome,
    lastFailure,
  } = args;
  if (outcome.kind === "not_published" && lastFailure != null) {
    logWarn("review_check_run_failure_classified", {
      owner: item.owner,
      repo: item.repo,
      pr: item.prNumber,
      ...classifiedFailureLogFields(lastFailure),
    });
  }
  const summaryCommentId =
    args.summaryCommentId !== undefined
      ? args.summaryCommentId
      : await getSummaryCommentGithubId(pool, item.resourceKey, reviewLens);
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
    commitStatusEnabled,
    summaryCommentId,
  }).close(outcome);
  await tryPublishCloseOutcomeReview({
    prSurface,
    outcome,
    summaryCommentId,
    headSha: item.headSha,
    workItemId: item.id,
    pool,
    leaseEpoch,
    owner: item.owner,
    repo: item.repo,
    prNumber: item.prNumber,
  });
}

async function runLightweightCompletionOrSkip(args: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly payload: ReviewWorkPayload;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly leaseEpoch: number | null;
  readonly commitStatusEnabled: boolean;
  readonly profile: ReviewProfileSession;
  readonly beginAttempt: DurableExecutionContext["beginAttempt"];
}) {
  const {
    cfg,
    pool,
    boss,
    item,
    reviewLens,
    payload,
    prSurface,
    headSha,
    leaseEpoch,
    commitStatusEnabled,
  } = args;
  if (payload.source !== "auto") {
    return ((pinnedReturn: LightweightPhaseResult | Promise<LightweightPhaseResult>) =>
      pinnedReturn)({ done: false, prefetchedPrFiles: undefined });
  }
  const prefetchedPrFiles = await recordReviewPhaseSpan("preflight", () =>
    prSurface.listChangedFiles(
      {
        maxPrFilesListed: MAX_PR_FILES_LISTED,
        maxPrFilesPatchBytes: MAX_PR_FILES_PATCH_BYTES,
      },
      undefined,
    ),
  );
  const observedHeadSha = prefetchedPrFiles.headSha;
  if (
    observedHeadSha != null &&
    observedHeadSha.length > 0 &&
    observedHeadSha.toLowerCase() !== headSha.toLowerCase()
  ) {
    if (payload.staleHeadRescheduled) {
      throw staleHeadReplacementExhaustedError(item);
    }
    const reschedule = await scheduleStaleHeadReplacement({
      pool,
      boss,
      item,
      leaseEpoch,
      beforeBuild: () =>
        closeStoredReviewVerdict({
          pool,
          item,
          reviewLens,
          prSurface,
          leaseEpoch,
          commitStatusEnabled,
          outcome: { kind: "stale_head" },
        }),
    });
    if (reschedule) {
      return ((pinnedReturn: LightweightPhaseResult | Promise<LightweightPhaseResult>) =>
        pinnedReturn)({ done: true, result: reschedule });
    }
  }
  assertPullRequestFilesHeadSha(prefetchedPrFiles, headSha);
  const preflight = buildReviewPreflightMetadataFromPullRequestFiles(prefetchedPrFiles);
  await args.beginAttempt();
  const lightweightResult = await tryLightweightAutoReviewCompletion(pool, {
    item,
    reviewLens,
    prSurface,
    preflight,
    model: cfg.models.model,
    leaseEpoch,
    boss,
    checkFailSeverity: cfg.review.checkFailSeverity,
  });
  if (!lightweightResult.handled) {
    return ((pinnedReturn: LightweightPhaseResult | Promise<LightweightPhaseResult>) =>
      pinnedReturn)({ done: false, prefetchedPrFiles });
  }
  logInfo("review_lightweight_completion", {
    owner: item.owner,
    repo: item.repo,
    pr: item.prNumber,
    reviewLens,
    published: lightweightResult.published,
  });
  setReviewRunMetricFields({
    published: lightweightResult.published,
    publishAttempts: 0,
    lightweight: true,
  });
  logReviewRunCompleted();
  args.profile.record({ outcome: "lightweight", publishAttempts: 0, publishStepCount: 0 });
  args.profile.capture();
  await reviewVerdict({
    pool,
    prSurface,
    owner: item.owner,
    repo: item.repo,
    prNumber: item.prNumber,
    workItemId: item.id,
    resourceKey: item.resourceKey,
    reviewLens,
    headSha,
    leaseEpoch,
    commitStatusEnabled,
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
  return ((pinnedReturn: LightweightPhaseResult | Promise<LightweightPhaseResult>) => pinnedReturn)(
    { done: true, result: { kind: "completed" } },
  );
}

async function buildPriorInlineFeedbackPromise(args: {
  readonly getBotIdentity: () => Promise<BotIdentity>;
  readonly cfg: Config;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly prSurface: PrSurface;
  readonly loadRawFindingInventory: () => Promise<RawFindingInventory>;
}) {
  const { cfg, item, reviewLens, prSurface } = args;
  const logPriorFeedbackError = (error: unknown) => {
    logWarn("prior_inline_feedback_fetch_failed", {
      owner: item.owner,
      repo: item.repo,
      pr: item.prNumber,
      reviewLens,
      message: errorMessage(error),
    });
  };
  try {
    const bot = await args.getBotIdentity();
    return ((pinnedReturn: SettledPriorInlineFeedback | Promise<SettledPriorInlineFeedback>) =>
      pinnedReturn)({
      ok: true,
      value: await fetchPriorInlineFeedbackBlockForReview({
        prSurface,
        botUserId: bot.userId,
        reviewLens,
        maintainerDecisionAssociations: cfg.associations.maintainerDecision,
        onPriorFeedbackError: logPriorFeedbackError,
        loadRawFindingInventory: args.loadRawFindingInventory,
      }),
    });
  } catch (error: unknown) {
    logPriorFeedbackError(error);
    return ((pinnedReturn: SettledPriorInlineFeedback | Promise<SettledPriorInlineFeedback>) =>
      pinnedReturn)({ ok: false, error });
  }
}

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

function createReviewProfileSession(args: {
  readonly cfg: Pick<Config, "models">;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly payload: ReviewWorkPayload;
  readonly getClaim: () => ReviewWorkClaim | undefined;
}) {
  let pending: ReviewProfileRecord | undefined;
  let captured: Extract<WorkCompletion, { kind: "review-profile" }> | undefined;
  return ((pinnedReturn: ReviewProfileSession) => pinnedReturn)({
    record(record) {
      if (pending || captured) return;
      pending = record;
    },
    capture() {
      if (captured || !pending) return captured;
      const snapshot = snapshotReviewRunMetrics();
      const claim = args.getClaim();
      const publishAttempts = pending.publishAttempts ?? snapshot?.publishAttempts ?? 0;
      const publishStepCount = pending.publishStepCount ?? snapshot?.publishStepCount ?? 0;
      const fields = reviewProfileFields({
        snapshot,
        provider: args.cfg.models.provider,
        model: args.cfg.models.model,
        reviewLens: args.reviewLens,
        source: args.payload.source,
      });
      const base = {
        kind: "review-profile" as const,
        durationMs: durationMsFromClaim(claim),
        attemptCount: claim?.attemptCount ?? args.item.attemptCount,
        publish: { publishAttempts, publishStepCount },
        ...fields,
      };
      switch (pending.outcome) {
        case "degraded":
          captured = {
            ...base,
            outcome: "degraded",
            degradedReason:
              degradedReasonFromReviewFlags({ publishAttempts, snapshot }) ?? "publish_retry",
          };
          break;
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
  });
}

async function handleReviewPublishResult(args: {
  readonly pool: Pool;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly prSurface: PrSurface;
  readonly leaseEpoch: number | null;
  readonly commitStatusEnabled: boolean;
  readonly result: ReviewRunResult;
  readonly profile: ReviewProfileSession;
  readonly policyUnavailable: boolean;
}) {
  const { pool, item, reviewLens, prSurface, leaseEpoch, commitStatusEnabled, result } = args;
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
        owner: item.owner,
        repo: item.repo,
        pr: item.prNumber,
        publishAttempts: result.publishAttempts,
      });
      args.profile.record({
        outcome,
        publishAttempts: result.publishAttempts,
        publishStepCount: result.publishStepCount,
      });
      await closeStoredReviewVerdict({
        pool,
        item,
        reviewLens,
        prSurface,
        leaseEpoch,
        commitStatusEnabled,
        outcome: { kind: "superseded" },
      });
    } else {
      const lastFailure =
        result.lastFailure ??
        snapshot?.lastFailure ??
        classifyFailure(new Error("Review was not published"), { phase: "publish" });
      logWarn("review_not_published", {
        owner: item.owner,
        repo: item.repo,
        pr: item.prNumber,
        publishAttempts: result.publishAttempts,
        publishDegraded: true,
        ...classifiedFailureLogFields(lastFailure),
      });
      args.profile.record({
        outcome,
        lastFailure,
        publishAttempts: result.publishAttempts,
        publishStepCount: result.publishStepCount,
      });
      await closeStoredReviewVerdict({
        pool,
        item,
        reviewLens,
        prSurface,
        leaseEpoch,
        commitStatusEnabled,
        outcome: { kind: "not_published" },
        lastFailure,
      });
    }
  } else {
    args.profile.record({
      outcome,
      publishAttempts: result.publishAttempts,
      publishStepCount: result.publishStepCount,
    });
    if (!result.verdictClosed) {
      const composed = closeOutcomeForCoverage(result.coverage, result.findingCheck);
      await closeStoredReviewVerdict({
        pool,
        item,
        reviewLens,
        prSurface,
        leaseEpoch,
        commitStatusEnabled,
        outcome:
          composed.kind === "not_published"
            ? result.findingCheck != null
              ? { kind: "published", ...result.findingCheck }
              : ownVerdictFromSummaryDetail(
                  await createPublishContext(pool, {
                    workItemId: item.id,
                    resourceKey: item.resourceKey,
                    reviewLens,
                  }).completed("summary_comment"),
                )
            : composed,
      });
    }
  }
  const degradation: ReviewDegradationReason[] = [];
  if (!(result.published || result.publishSuperseded)) degradation.push("publish_not_completed");
  if (result.published && args.policyUnavailable) degradation.push("repo_policy_unavailable");
  if (degradation.length === 0)
    return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) =>
      pinnedReturn)({ kind: "completed" });
  return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) => pinnedReturn)(
    { kind: "completed", degradation },
  );
}

async function assembleTrustedReviewContext(args: {
  readonly repositoryView: PrRepositoryView;
  readonly priorInlineFeedback: string | undefined;
  readonly checkoutCoverage: ReturnType<PrRepositoryView["workspace"]["reader"]["getCoverage"]>;
}) {
  const { repositoryView, priorInlineFeedback, checkoutCoverage } = args;
  const changedFiles = (repositoryView.preflight.files ?? []).map((file) => file.filename);
  const snapshot = repositoryView.workspace.policySnapshot;
  const snapshotFiles = snapshot.kind === "ok" ? snapshot.files : [];
  const [repoPolicy, instructionFiles] = await Promise.all([
    loadRepoPolicy(
      snapshotFiles
        .filter((file) => file.path.endsWith(".mdc"))
        .map((file) => ({ path: file.path, body: file.body })),
      MAX_REPO_POLICY_BYTES,
    ),
    loadAgentInstructionFiles(
      snapshotFiles
        .filter((file) => isAgentInstructionPath(file.path))
        .map((file) => ({ path: file.path, body: file.body })),
      MAX_AGENT_INSTRUCTION_BYTES,
    ),
  ]);
  const agentInstructionFilesBlock =
    instructionFiles.kind === "ok"
      ? renderAgentInstructionFilesBlock({ files: instructionFiles.files }) || undefined
      : undefined;

  if (repoPolicy.kind === "invalid") {
    logWarn("repo_policy_invalid", {
      path: join(repositoryView.agentCwd, REPO_POLICY_DIRNAME),
      reason: repoPolicy.reason,
    });
  }
  const repoPolicyBlock =
    repoPolicy.kind === "ok"
      ? renderRepoPolicyBlock({
          policy: repoPolicy.policy,
          changedFiles,
        }) || undefined
      : undefined;
  const proposedPolicyChangeBlock =
    (await renderProposedPolicyChanges({
      changedFiles: repositoryView.workspace.reader.changedFiles,
      readHead: (path, maxFileBytes) =>
        repositoryView.workspace.reader.readSource(path, maxFileBytes),
    })) || undefined;

  const trustedContext = buildTrustedReviewContextForReview({
    pathProfile: buildReviewPathProfile(
      repositoryView.preflight.files.map((file) => file.filename),
    ),
    sizeBudget: buildReviewSizeBudget(repositoryView.preflight),
    priorInlineFeedback,
    repoPolicyBlock,
    agentInstructionFilesBlock,
    proposedPolicyChangeBlock,
    checkoutCoverage,
    symbolIndexStatus: repositoryView.workspace.reader.getSymbolIndexStatus(),
  });
  const recoveryContext = encodeReviewArtifact({
    policyProvenance: policyProvenance(snapshot),
    repoPolicyBlock,
    agentInstructionFilesBlock,
    proposedPolicyChangeBlock,
    preflight: repositoryView.preflight,
  });
  return { repoPolicy, trustedContext, recoveryContext };
}

async function runFullReviewAgainstRepositoryView(args: {
  readonly createSession: typeof createFeaturePiSession;
  readonly env: DurableExecutionContext;
  readonly job: JobWithMetadata<{ workItemId: string }>;
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly payload: ReviewWorkPayload;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly pullRequest: PullRequestForFileList | undefined;
  readonly publishContext: ReviewExecutorPublishContext;
  readonly publishAbortState: { staleHead?: boolean };
  readonly staleHeadAtPublish: { value: boolean };
  readonly priorInlineFeedback: Promise<SettledPriorInlineFeedback>;
  readonly loadRawFindingInventory: () => Promise<RawFindingInventory>;
  readonly repositoryView: PrRepositoryView;
  readonly leaseEpoch: number | null;
  readonly commitStatusEnabled: boolean;
  readonly signal: AbortSignal;
  readonly profile: ReviewProfileSession;
  readonly escalation?: EscalationPlan;
}) {
  const {
    createSession,
    cfg,
    pool,
    boss,
    item,
    reviewLens,
    payload,
    prSurface,
    headSha,
    pullRequest,
    publishContext,
    publishAbortState,
    staleHeadAtPublish,
    priorInlineFeedback,
    repositoryView,
    leaseEpoch,
    commitStatusEnabled,
    signal,
    profile,
    escalation,
  } = args;
  const {
    publishState,
    shouldLinkToSummary,
    resumedPlacements,
    progressCommentGithubId: progressCommentIdHint,
  } = publishContext;

  const priorInlineFeedbackResult = await priorInlineFeedback;
  if (!priorInlineFeedbackResult.ok) throw priorInlineFeedbackResult.error;

  const checkoutCoverage = repositoryView.workspace.reader.getCoverage();
  const agentEventsContext = resolveAgentEventsContext(cfg, {
    pool,
    workItemId: item.id,
    installationId: item.installationId,
    owner: item.owner,
    repo: item.repo,
    prNumber: item.prNumber,
  });
  if (agentEventsContext) {
    safeEmitCoverageEvent(agentEventsContext, cfg, {
      coverageMode: checkoutCoverage.mode,
      pathsInCheckout: checkoutCoverage.pathsInCheckout,
      truncated: checkoutCoverage.changeSetTruncated,
    });
  }

  const { repoPolicy, trustedContext, recoveryContext } = await assembleTrustedReviewContext({
    repositoryView,
    priorInlineFeedback: priorInlineFeedbackResult.value,
    checkoutCoverage,
  });

  const timing = reviewRunTimingFromJob(args.job);
  const gate = reviewRunGate({
    pool,
    item,
    headSha,
    timing,
    prSurface,
    publishAbortState,
    staleHeadAtPublish,
  });
  const baseSha = reviewRecoveryBaseSha(pullRequest);
  const recoveryPair = baseSha
    ? await Promise.all([
        Promise.all(
          repositoryView.workspace.reader.changedFiles
            .toSorted((a, b) => a.path.localeCompare(b.path))
            .map(async (file) => ({
              ...file,
              patch: (await repositoryView.workspace.reader.getDiffForPath(file.path)).diff,
            })),
        ),
        reviewRecoveryModelApis(cfg, escalation),
      ])
    : null;
  const recoveryDiff = recoveryPair
    ? {
        patches: recoveryPair[0],
        anchors: [...repositoryView.workspace.reader.diffIndex.files].toSorted(([a], [b]) =>
          a.localeCompare(b),
        ),
        truncated: repositoryView.workspace.reader.diffIndex.truncated,
      }
    : undefined;
  const binding =
    baseSha && recoveryPair
      ? createReviewArtifactBinding(
          {
            workItemId: item.id,
            resourceKey: item.resourceKey,
            owner: item.owner,
            repo: item.repo,
            prNumber: item.prNumber,
            installationId: item.installationId,
            baseSha,
            headSha,
            mode: "review",
          },
          reviewRecoveryInputDigest({
            cfg,
            diff: recoveryDiff,
            trustedInputs: recoveryContext,
            source: payload.source,
            userSupplement: payload.userSupplement,
            prTitle: pullRequest?.title ?? "",
            prBody: pullRequest?.body ?? null,
            escalation,
            modelApis: recoveryPair[1],
            policyProvenance: policyProvenance(repositoryView.workspace.policySnapshot),
            effectivePublicationCapabilities: {
              checksWrite:
                (prSurface.capabilities?.access("checksWrite") ?? "available") === "available",
              statusesWrite:
                cfg.features.commitStatus &&
                (prSurface.capabilities?.access("statusesWrite") ?? "available") === "available",
              labelsWrite:
                (prSurface.capabilities?.access("labelsRead") ?? "available") === "available" &&
                (prSurface.capabilities?.access("labelsWrite") ?? "available") === "available",
              reactionsWrite:
                (prSurface.capabilities?.access("reactionsWrite") ?? "available") === "available",
            },
          }),
        )
      : null;
  const recovery = binding
    ? openReviewRecovery(binding, openReviewArtifactStore(pool, binding, leaseEpoch))
    : undefined;
  const result = await runOrchestratedPrReview({
    recovery,
    cfg,
    prSurface,
    owner: item.owner,
    repo: item.repo,
    prNumber: item.prNumber,
    headSha,
    mode: reviewLens,
    userSupplement: payload.userSupplement,
    trustedContext,
    workItemId: item.id,
    resumedPlacements,
    cwd: repositoryView.agentCwd,
    workspace: repositoryView.workspace,
    repoPolicy,
    shouldLinkToSummary,
    progressCommentIdHint,
    hasDescriptionReviewMap: prBodyHasDescriptionReviewMap(pullRequest?.body),
    initialPublishState: {
      published: publishState.summaryPublished,
      inlineReviewIds: publishState.inlineReviewIds,
      threadCallCount: publishState.threadCallCount,
    },
    recordPublishStep: attachSummaryCommentCoordination(
      (step, detail) =>
        createPublishContext(pool, {
          workItemId: item.id,
          resourceKey: item.resourceKey,
          reviewLens,
          step,
          githubId: detail?.githubId,
          detail: detail?.meta,
          leaseEpoch,
        }).record(),
      {
        pool,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        leaseEpoch,
      },
    ),
    reviewSource: payload.source,
    staleHeadRescheduled: payload.staleHeadRescheduled,
    publishAbortState,
    timing,
    gate,
    prTitle: pullRequest?.title ?? "",
    prBody: pullRequest?.body ?? null,
    shouldAbortPublish: async () => {
      if (await args.env.shouldAbortPublish()) return true;
      const latestHeadSha = await prSurface.getHeadSha();
      if (latestHeadSha !== headSha) {
        staleHeadAtPublish.value = true;
        publishAbortState.staleHead = true;
        return true;
      }
      return false;
    },
    boss,
    sessionContext: args.env.durability,
    signal,
    escalation,
    createSession,
    loadRawFindingInventory: args.loadRawFindingInventory,
  });

  if (result.stopReason === "host_abort" && !result.published) {
    throw new AppError({
      domain: "agent",
      kind: "session_aborted",
      message: "Review stopped because the host aborted this run",
      context: { workItemId: item.id },
    });
  }

  if (staleHeadAtPublish.value) {
    if (payload.staleHeadRescheduled) {
      throw staleHeadReplacementExhaustedError(item);
    }
    if (payload.source === "slash" || payload.source === "auto") {
      const reschedule = await scheduleStaleHeadReplacement({
        pool,
        boss,
        item,
        leaseEpoch,
        beforeBuild: async () => {
          await closeStoredReviewVerdict({
            pool,
            item,
            reviewLens,
            prSurface,
            leaseEpoch,
            commitStatusEnabled,
            outcome: { kind: "stale_head" },
          });
        },
      });
      if (reschedule)
        return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) =>
          pinnedReturn)(reschedule);
    }
  }

  return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) => pinnedReturn)(
    handleReviewPublishResult({
      pool,
      item,
      reviewLens,
      prSurface,
      leaseEpoch,
      commitStatusEnabled,
      result,
      profile,
      policyUnavailable: repositoryView.workspace.policySnapshot.kind === "unavailable",
    }),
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

async function runClaimedReview(args: {
  readonly createSession: typeof createFeaturePiSession;
  readonly getBotIdentity: () => Promise<BotIdentity>;
  readonly job: JobWithMetadata<{ workItemId: string }>;
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly item: ReviewWorkItem;
  readonly reviewLens: ReviewMode;
  readonly payload: ReviewWorkPayload;
  readonly env: DurableExecutionContext;
  readonly profile: ReviewProfileSession;
}) {
  const { job, cfg, pool, boss, item, reviewLens, payload, env, profile } = args;
  const commitStatusEnabled = cfg.features.commitStatus;
  const staleHeadResult = await handleStaleHeadReschedule({
    pool,
    boss,
    item,
    reviewLens,
    payload,
    prSurface: env.prSurface,
    leaseEpoch: env.leaseEpoch,
    commitStatusEnabled,
  });
  if (staleHeadResult)
    return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) =>
      pinnedReturn)(staleHeadResult);

  const publishContext = await recordReviewPhaseSpan("db-read", () =>
    loadReviewExecutorPublishContext(pool, item.id, item.resourceKey, reviewLens),
  );
  const prSurface = env.prSurface;
  const headSha = env.headSha;
  const staleHeadAtPublish = { value: false };
  const publishAbortState: { staleHead?: boolean } = {};

  if (publishContext.publishState.summaryPublished) {
    const summaryDetail = await createPublishContext(pool, {
      workItemId: item.id,
      resourceKey: item.resourceKey,
      reviewLens: reviewLens,
    }).completed("summary_comment");
    let usableSummaryReceipt =
      summaryDetail?.lightweightCompletion === true && (await prSurface.getHeadSha()) === headSha;
    if (
      !usableSummaryReceipt &&
      summaryDetail &&
      item.headSha === headSha &&
      (summaryDetail.ownVerdictKind === "published" ||
        (summaryDetail.ownVerdictKind === "partial" &&
          typeof summaryDetail.ownVerdictNote === "string" &&
          summaryDetail.ownVerdictNote.trim().length > 0)) &&
      typeof summaryDetail.ownCheckFailing === "boolean"
    ) {
      const operationKey = reviewSummaryOperationKey(item.resourceKey, reviewLens);
      const intent = await getOperationIntent(pool, item.id, operationKey);
      const result = intent?.detail[OPERATION_INTENT_RESULT_KEY];
      usableSummaryReceipt =
        intent?.workItemId === item.id &&
        intent.operationKey === operationKey &&
        intent.mutationKind === "github.summary_comment" &&
        intent.status === "reconciled" &&
        intent.detail.step === "summary_comment" &&
        intent.detail.resourceKey === item.resourceKey &&
        intent.detail.reviewLens === reviewLens &&
        intent.detail.operationMarker === operationIntentMarker(operationKey, item.id) &&
        matchesSummaryCommentReceipt(result, publishContext.progressCommentGithubId) &&
        (await prSurface.getHeadSha()) === headSha;
    }
    if (usableSummaryReceipt) {
      try {
        await closeStoredReviewVerdict({
          pool,
          item,
          reviewLens,
          prSurface,
          leaseEpoch: env.leaseEpoch,
          commitStatusEnabled,
          outcome: ownVerdictFromSummaryDetail(summaryDetail),
          summaryCommentId: publishContext.progressCommentGithubId,
        });
      } catch (error) {
        logWarn("review_receipt_cleanup_deferred", {
          workItemId: item.id,
          installationId: item.installationId,
          message: errorMessage(error),
        });
      }
      return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) =>
        pinnedReturn)({ kind: "completed" });
    }
  }

  await env.ensureReviewAccess?.();
  await reviewVerdict({
    pool,
    commitStatusEnabled: cfg.features.commitStatus,
    prSurface,
    owner: item.owner,
    repo: item.repo,
    prNumber: item.prNumber,
    headSha,
    workItemId: item.id,
    resourceKey: item.resourceKey,
    reviewLens,
    leaseEpoch: env.leaseEpoch,
    signal: env.signal,
  }).pending();

  const lightweight = await runLightweightCompletionOrSkip({
    beginAttempt: env.beginAttempt,
    cfg,
    pool,
    boss,
    item,
    reviewLens,
    payload,
    prSurface,
    headSha,
    leaseEpoch: env.leaseEpoch,
    commitStatusEnabled,
    profile,
  });
  if (lightweight.done)
    return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) =>
      pinnedReturn)(lightweight.result);

  let rawFindingInventoryPromise: Promise<RawFindingInventory> | undefined;
  const getRawFindingInventory = () => {
    if (rawFindingInventoryPromise == null) {
      rawFindingInventoryPromise = loadRawFindingInventory(prSurface);
      void rawFindingInventoryPromise.catch(() => undefined);
    }
    return rawFindingInventoryPromise;
  };
  const priorInlineFeedback = buildPriorInlineFeedbackPromise({
    getBotIdentity: args.getBotIdentity,
    cfg,
    item,
    reviewLens,
    prSurface,
    loadRawFindingInventory: getRawFindingInventory,
  });

  const rateLimitCircuit = await openRunRateLimitCircuit({
    pool,
    installationId: item.installationId,
    type: "review",
    workItemId: item.id,
    onOpened: () => recordReviewMetric({ kind: "rate_limit_circuit_opened" }),
  });
  return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) => pinnedReturn)(
    runWithRateLimitCircuit(rateLimitCircuit, () =>
      env.withAdmittedRepositoryView(
        {
          repositorySizeKb: payload.repositorySizeKb,
          ...(lightweight.prefetchedPrFiles !== undefined
            ? { prFiles: lightweight.prefetchedPrFiles }
            : {}),
          baseSha: reviewRecoveryBaseSha(env.pullRequest) ?? undefined,
        },
        async (repositoryView) =>
          runFullReviewAgainstRepositoryView({
            createSession: args.createSession,
            env,
            job,
            cfg,
            pool,
            boss,
            item,
            reviewLens,
            payload,
            prSurface,
            headSha,
            pullRequest: env.pullRequest,
            publishContext,
            publishAbortState,
            staleHeadAtPublish,
            priorInlineFeedback,
            loadRawFindingInventory: getRawFindingInventory,
            repositoryView,
            leaseEpoch: env.leaseEpoch,
            commitStatusEnabled,
            signal: env.signal,
            profile,
            escalation: env.escalation,
          }),
      ),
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

export async function runReviewForWorkItem(
  item: ReviewWorkItem,
  env: DurableExecutionContext,
  deps: ReviewRunDependencies,
) {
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
    createSession: deps.createSession,
    getBotIdentity: deps.getBotIdentity,
    job: env.job,
    cfg,
    pool,
    boss,
    item,
    reviewLens,
    payload,
    env,
    profile,
  });
  const completion = profile.capture();
  const finished = result.kind === "completed" && completion ? { ...result, completion } : result;
  if (result.kind !== "completed")
    return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) =>
      pinnedReturn)(finished);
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
  return ((pinnedReturn: DurableExecutionResult | Promise<DurableExecutionResult>) => pinnedReturn)(
    followUp ?? finished,
  );
}

function pullRequestClosed(pullRequest: PullRequestForFileList | undefined) {
  if (pullRequest == null) return ((pinnedReturn: boolean) => pinnedReturn)(false);
  return ((pinnedReturn: boolean) => pinnedReturn)(
    pullRequest.merged === true || pullRequest.state === "closed",
  );
}

type ReviewWorkClaim = {
  readonly createdAt: Date;
  readonly startedAt: Date;
  readonly attemptCount: number;
};

function reviewProfileFields(input: {
  readonly snapshot: ReviewRunMetricsSnapshot | null;
  readonly provider: string;
  readonly model: string;
  readonly reviewLens: string;
  readonly source: "auto" | "slash";
}) {
  return ((pinnedReturn: ReviewProfileFields) => pinnedReturn)({
    model: input.model,
    provider: input.provider,
    reviewLens: input.reviewLens,
    source: input.source,
    ...(input.snapshot
      ? {
          findingsCount: input.snapshot.findingsCount,
          specialistReport: input.snapshot.specialistOutcomes?.report ?? 0,
          specialistEmpty: input.snapshot.specialistOutcomes?.empty ?? 0,
          specialistError: input.snapshot.specialistOutcomes?.error ?? 0,
        }
      : {}),
  });
}
