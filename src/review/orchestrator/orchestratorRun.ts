import { readFile } from "node:fs/promises";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Pool } from "pg";
import type { PgBoss } from "pg-boss";
import {
  combineAbortSignals,
  findFatalProviderError,
  isCancelAbortError,
  isNonRetryableProviderError,
  type TurnEnd,
} from "../../agent/providers.ts";
import {
  resolveAgentEventsContext,
  safeEmitDecisionEvent,
} from "../../agent/runtime/agentEvents.ts";
import {
  assistantFromText,
  runValidationRepairLoop,
  type createFeaturePiSession,
} from "../../agent/runtime/featureSession.ts";
import {
  modelAssignmentForRole,
  resolveModelPolicy,
  type PiSession,
  type PiSessionSendOptions,
} from "../../agent/runtime/types.ts";
import {
  createGovernedReviewEvidenceReader,
  type GovernedReadWindow,
} from "../../agent/tools/workspaceToolset.ts";
import { loadRenderableHeadCi, requestHeadCiProjection } from "../../agentWork/prHeadCiState.ts";
import { getSummaryCommentGithubId } from "../../agentWork/publishRecordRepository.ts";
import { escalatedToolRounds, type EscalationPlan } from "../../agentWork/retryPolicy.ts";
import { reviewCheckDetailsUrl } from "../../agentWork/reviewVerdict.ts";
import { prResourceKey } from "../../agentWork/types.ts";
import { AppError, errorLogFields, errorMessage, toAppError } from "../../errors/appError.ts";
import { classifyFailure, classifiedFailureLogFields } from "../../errors/classifiedFailure.ts";
import { logInfo, logWarn } from "../../evlog.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import {
  appendBriefContextSlices,
  appendChangedFileSeed,
  appendTrustedSpecialistContext,
  ORCHESTRATOR_MISSING_BRIEF_ERROR,
  ORCHESTRATOR_MISSING_SUMMARY_ERROR,
  ORCHESTRATOR_RECOVER_SUMMARY_INSTRUCTION,
  orchestratorSystemPrompt,
  renderBriefMessage,
  renderJudgmentRetry,
  renderJudgmentTurn,
  renderOrchestratorBriefRepair,
  renderOrchestratorReconTurn,
  renderOrchestratorRecoveryBootstrap,
  renderOrchestratorSummaryRepair,
  renderSynthesisTurn,
} from "../../prompts/orchestratorPrompt.ts";
import { assertWorkspacePath } from "../../prWorkspace/repositoryReader.ts";
import {
  BRIEF_SLICE_MAX_TOTAL_BYTES,
  MAX_TOOL_ROUNDS,
  ORCHESTRATOR_JUDGMENT_MAX_SESSIONS,
  ORCHESTRATOR_JUDGMENT_MAX_TOOL_ROUNDS,
  PUBLISH_RECOVERY_ROUNDS,
  REVIEW_SEED_MAX_DIFF_BYTES,
  REVIEW_SEED_MAX_TOTAL_BYTES,
  SUBMIT_ONLY_MAX_TOOL_ROUNDS,
  SURROUNDING_CONTEXT_MAX_TOTAL_BYTES,
  VALIDATION_REPAIR_ROUNDS,
  type AnyReviewLens,
  type ReviewCancelAttribution,
} from "../../settings/index.ts";
import { createAsyncMutex } from "../../util/asyncMutex.ts";
import {
  OPENED_PATH_MAX_CHARS,
  unreadChangedFilesNote,
  unreadChangedPaths,
  type DeliveredFileRead,
} from "../evidenceLedger.ts";
import { buildFindingView } from "../findingLifecycle.ts";
import {
  bindSurfaceBotUserId,
  loadFindingInventoryOrUnavailable,
  openReviewThreads,
  type AcceptedOpenThread,
  type FindingInventory,
} from "../findingMarker.ts";
import { redactWorkOutputArtifactPayload } from "../../agentWork/workOutputArtifactRepository.ts";
import { redactOutboundSecrets } from "../../security/redact.ts";
import { redactReviewPayloadSecrets } from "../findingPipeline.ts";
import { publishReviewSummaryOnly } from "../publish/publishSummaryOnly.ts";
import type {
  PlannedInlineBatch,
  ReviewPublicationPlanCore,
} from "../publish/reviewPublicationPlan.ts";
import {
  createBoundPolicyJudge,
  createReviewPublishSession,
  createReviewSummaryComment,
  type ReviewPublishSession,
} from "../publish/reviewPublish.ts";
import { recordedPolicyBaseSha, reviewPolicySummaryAlert } from "../repoPolicy.ts";
import { reviewPayloadFromFindings, type WorkSource } from "../reviewSchema.ts";
import {
  publishReviewRunFailureNotice,
  renderReviewCancelledNotice,
  renderReviewProgressComment,
  type SpecialistTickState,
} from "../run/reviewRender.ts";
import {
  initReviewRunMetrics,
  logReviewRunCompleted,
  recordAgentTurnMetrics,
  recordClassifiedFailure,
  setReviewRunMetricFields,
  snapshotReviewRunMetrics,
} from "../run/reviewRunMetrics.ts";
import {
  buildChangedFileSeed,
  buildReviewRunSetup,
  changedFileSeedByteSize,
  ledgerForFindingSource,
  recordChangedFileSeed,
  reviewSeedByteBudgetForModelWindow,
  type ReviewRunParams,
  type ReviewRunResult,
} from "../run/reviewRunSetup.ts";
import {
  awaitingRelationTargets,
  buildDeclareDuplicateTool,
  buildPublishSummaryTool,
  buildPublishThreadTool,
  buildSpecialistBriefTool,
  buildSurroundingContextSlices,
  createJudgmentLanePool,
  createPublishSummaryState,
  judgmentInventory,
  loadCitedExcerpts,
  materializeBriefContextSlices,
  recordMaterializedBriefSlices,
  slimAcceptedFindings,
  type JudgmentLane,
  type SpecialistBrief,
} from "./orchestratorTools.ts";
import {
  countAcceptedForSource,
  createFindingLedger,
  createOrchestratorPhaseRef,
  ledgerFindings,
  nextStep,
  resolveSkippedSpecialists,
  settleBefore,
  SPECIALIST_IDS,
  specialistDonePhase,
  wrongPhaseExecutor,
  type FindingLedger,
  type FindingSource,
  type OrchestratedRunLifecycle,
  type OrchestratedRunState,
  type ReviewCoverage,
  type ReviewRunGate,
  type ReviewRunGateResult,
  type ReviewRunTiming,
  type ReviewStep,
  type ReviewStepFacts,
  type SpecialistId,
  type SpecialistOutcome,
} from "./orchestratorTypes.ts";
import { runSpecialist } from "./specialistRun.ts";

const UNREAD_COVERAGE_PATH_LIMIT = 500;

export type OrchestratedReviewRunParams = ReviewRunParams & {
  readonly timing: ReviewRunTiming;
  readonly gate: ReviewRunGate;
  readonly prTitle: string;
  readonly prBody: string | null;
  readonly escalation?: EscalationPlan;
  readonly saveSummaryArtifact?: ReviewPublishSession["saveSummaryArtifact"];
  readonly publicationMode?: "live" | "plan";
  readonly createSession: typeof createFeaturePiSession;
};

type ProgressTickBase = {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly leaseEpoch?: number | null;
  readonly resourceKey: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly mode: AnyReviewLens;
  readonly headSha: string;
  readonly source: WorkSource;
  readonly prSurface: PrSurface;
  readonly hintCommentId?: number | null;
  readonly installationId?: number;
  readonly boss?: PgBoss;
};

export type TickProgressCommentArgs = ProgressTickBase &
  (
    | {
        readonly progressRevision: 1 | 2 | 3 | 4 | 5 | 6;
        readonly tickState: Extract<SpecialistTickState, { readonly kind: "specialists" }>;
      }
    | {
        readonly progressRevision: 1 | 2 | 3 | 4 | 5 | 6 | 7;
        readonly tickState: Extract<SpecialistTickState, { readonly kind: "terminal" }>;
      }
  );

export type WriteCancelledProgressCommentArgs = {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly leaseEpoch?: number | null;
  readonly resourceKey: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly mode: AnyReviewLens;
  readonly attribution: ReviewCancelAttribution;
  readonly prSurface: PrSurface;
  readonly hintCommentId?: number | null;
};

export async function tickProgressComment(args: TickProgressCommentArgs) {
  try {
    const rendered = await loadRenderableHeadCi(
      args.pool,
      args.owner,
      args.repo,
      args.headSha,
      args.installationId,
    );
    const summary = createReviewSummaryComment({
      prSurface: args.prSurface,
      reviewLens: args.mode,
      coordination: {
        pool: args.pool,
        resourceKey: args.resourceKey,
        workItemId: args.workItemId,
        ...(args.leaseEpoch !== undefined ? { leaseEpoch: args.leaseEpoch } : {}),
      },
    });
    const write = {
      body: renderReviewProgressComment({
        mode: args.mode,
        headSha: args.headSha,
        source: args.source,
        ciSummary: rendered.summary,
        ciVersion: rendered.version,
        tickState: args.tickState,
        progressRevision: args.progressRevision,
        progressWorkItemId: args.workItemId,
      }),
      hintCommentId: args.hintCommentId,
      ciHeadSha: args.headSha,
      ciVersion: rendered.version,
    };
    if (args.progressRevision === 7) await summary.conclude(write);
    else await summary.tick({ ...write, progressRevision: args.progressRevision });
    if (args.installationId != null && args.installationId > 0) {
      await requestHeadCiProjection(
        args.boss,
        {
          installationId: args.installationId,
          owner: args.owner,
          repo: args.repo,
          headSha: args.headSha,
        },
        { kind: "when_due", pool: args.pool, renderedVersion: rendered.version },
      );
    }
  } catch (error) {
    logWarn("review_progress_tick_failed", {
      mode: args.mode,
      owner: args.owner,
      repo: args.repo,
      pr: args.prNumber,
      progressRevision: args.progressRevision,
      message: errorMessage(error),
    });
  }
}

type PendingProgressTick = {
  readonly progressRevision: 1 | 2 | 3 | 4 | 5 | 6;
  readonly tickState: Extract<SpecialistTickState, { readonly kind: "specialists" }>;
};

function createProgressTickQueue(tickBase: ProgressTickBase | null) {
  let closed = false;
  let pending: PendingProgressTick | null = null;
  let inFlight: Promise<void> | null = null;

  const drain = async () => {
    while (pending != null) {
      if (closed) break;
      const next = pending;
      pending = null;
      if (tickBase) {
        await tickProgressComment({ ...tickBase, ...next });
      }
    }
  };

  const kick = () => {
    if (inFlight != null || closed || pending == null || !tickBase) return;
    inFlight = drain().finally(() => {
      inFlight = null;
      if (!closed && pending != null) kick();
    });
  };

  return {
    schedule(tick: PendingProgressTick) {
      if (closed || !tickBase) return;
      pending = tick;
      kick();
    },
    async drain() {
      for (;;) {
        if (inFlight == null && !closed && pending != null) kick();
        const active = inFlight;
        if (active == null) return;
        await active;
      }
    },
    close() {
      closed = true;
      pending = null;
    },
    async closeAndDrain(deadlineMs?: number) {
      closed = true;
      pending = null;
      if (inFlight == null) return;
      if (deadlineMs == null) {
        await inFlight;
        return;
      }
      await settleBefore(inFlight, deadlineMs);
    },
  };
}

export async function writeCancelledProgressComment(args: WriteCancelledProgressCommentArgs) {
  try {
    await createReviewSummaryComment({
      prSurface: args.prSurface,
      reviewLens: args.mode,
      coordination: {
        pool: args.pool,
        resourceKey: args.resourceKey,
        workItemId: args.workItemId,
        ...(args.leaseEpoch !== undefined ? { leaseEpoch: args.leaseEpoch } : {}),
      },
    }).conclude({
      body: renderReviewCancelledNotice({
        attribution: args.attribution,
        progressRevision: 7,
        progressWorkItemId: args.workItemId,
      }),
      hintCommentId: args.hintCommentId,
    });
  } catch (error) {
    logWarn("review_progress_cancel_notice_failed", {
      mode: args.mode,
      owner: args.owner,
      repo: args.repo,
      pr: args.prNumber,
      message: errorMessage(error),
    });
  }
}

export async function pumpSpecialistCompletions(args: {
  readonly pending: ReadonlyMap<SpecialistId, Promise<SpecialistOutcome>>;
  readonly onOutcome: (outcome: SpecialistOutcome) => Promise<void>;
  readonly shouldContinue: () => boolean;
  readonly maxInFlight?: number;
}): Promise<SpecialistOutcome[]> {
  const completed: SpecialistOutcome[] = [];
  let notifyCompletion: (() => void) | undefined;
  const enqueue = (outcome: SpecialistOutcome) => {
    completed.push(outcome);
    const notify = notifyCompletion;
    notifyCompletion = undefined;
    notify?.();
  };
  for (const [specialist, promise] of args.pending.entries()) {
    void promise.then(enqueue).catch((error: unknown) => {
      const appError = toAppError(error, {
        domain: "review",
        kind: "specialist_promise_rejected",
      });
      logWarn("review_specialist_promise_rejected", {
        specialist,
        ...errorLogFields(appError),
      });
      enqueue({ kind: "error", specialist, error: appError, durationMs: 0 });
    });
  }

  const takeCompleted = async (): Promise<SpecialistOutcome> => {
    for (;;) {
      const outcome = completed.shift();
      if (outcome !== undefined) return outcome;
      await new Promise<void>((resolve) => {
        notifyCompletion = resolve;
      });
    }
  };

  const handleOutcome = async (outcome: SpecialistOutcome) => {
    try {
      await args.onOutcome(outcome);
    } catch (error) {
      const appError = toAppError(error, {
        domain: "review",
        kind: "orchestrator_outcome_handler_failed",
        context: { specialist: outcome.specialist, outcomeKind: outcome.kind },
      });
      logWarn("review_specialist_outcome_handler_failed", {
        specialist: outcome.specialist,
        outcomeKind: outcome.kind,
        durationMs: outcome.durationMs,
        ...errorLogFields(appError),
      });
    }
  };

  const outcomes: SpecialistOutcome[] = [];
  const maxInFlight = Math.max(1, args.maxInFlight ?? 1);
  const slots: Promise<void>[] = [];
  let launching = true;

  while (outcomes.length < args.pending.size) {
    const outcome = await takeCompleted();
    outcomes.push(outcome);
    if (!launching) continue;
    if (!args.shouldContinue()) {
      launching = false;
      continue;
    }
    if (maxInFlight === 1) {
      await handleOutcome(outcome);
      continue;
    }
    if (slots.length >= maxInFlight) {
      await Promise.race(slots);
      if (!args.shouldContinue()) {
        launching = false;
        continue;
      }
    }
    const job = handleOutcome(outcome).finally(() => {
      const index = slots.indexOf(job);
      if (index >= 0) void slots.splice(index, 1);
    });
    slots.push(job);
  }
  await Promise.all(slots);
  return outcomes;
}

export function reviewRunCoverage(
  failedSpecialists: readonly SpecialistId[],
  unreadPaths: readonly string[],
  unjudgedSpecialists: readonly SpecialistId[] = [],
  skippedSpecialists: readonly SpecialistId[] = [],
): ReviewCoverage {
  const failed = [...failedSpecialists];
  const skipped = [...skippedSpecialists];
  const dispatchedCount = SPECIALIST_IDS.length - skipped.length;
  if (dispatchedCount > 0 && failed.length === dispatchedCount) return { kind: "none", failed };
  const paths: string[] = [];
  for (const path of unreadPaths) {
    const bounded = path.slice(0, OPENED_PATH_MAX_CHARS);
    if (bounded.length === 0) continue;
    paths.push(bounded);
    if (paths.length === UNREAD_COVERAGE_PATH_LIMIT) break;
  }
  const unjudged = [...unjudgedSpecialists];
  const skippedField = skipped.length > 0 ? { skipped } : {};
  if (failed.length === 0 && paths.length === 0 && unjudged.length === 0 && skipped.length === 0) {
    return { kind: "full" };
  }
  const sentences: string[] = [];
  if (failed.length > 0) {
    sentences.push(
      `Coverage partial: ${failed.join(", ")} specialist${failed.length === 1 ? "" : "s"} failed.`,
    );
  }
  if (skipped.length > 0) {
    sentences.push(
      `Coverage partial: ${skipped.join(", ")} specialist${skipped.length === 1 ? "" : "s"} skipped.`,
    );
  }
  if (paths.length > 0) sentences.push(unreadChangedFilesNote(unreadPaths));
  if (unjudged.length > 0) sentences.push(`Not judged: ${unjudged.join(", ")}.`);
  return {
    kind: "partial",
    note: sentences.join(" "),
    ...(failed.length > 0 ? { failed } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(unjudged.length > 0 ? { unjudged } : {}),
    ...skippedField,
  };
}

type SendResult =
  | { readonly kind: "sent"; readonly text: string; readonly end: TurnEnd }
  | { readonly kind: "failed"; readonly error: AppError };

type JudgmentDegradeCause =
  | { readonly reason: "judgment_failed"; readonly error: unknown }
  | { readonly reason: "judgment_unpublished"; readonly turnEnd: TurnEnd }
  | { readonly reason: "judgment_unavailable" };

function initialState(): OrchestratedRunState {
  return {
    recon: "running",
    specialists: {
      correctness: { phase: "waiting" },
      security: { phase: "waiting" },
      quality: { phase: "waiting" },
      tests: { phase: "waiting" },
    },
    outcomes: {},
    completionOrder: [],
    failedSpecialists: [],
    skippedSpecialists: [],
    briefFallback: false,
    judgment: "model",
    lifecycle: { kind: "running" },
    progressRevision: 0,
    summary: { kind: "pending" },
  };
}

function fallbackBrief(params: OrchestratedReviewRunParams): SpecialistBrief {
  const files = params.workspace.reader.changedFiles.map((file) => file.path);
  return {
    prIntent:
      "Reconnaissance did not produce a valid structured brief. Pull request metadata is provided separately as untrusted evidence.",
    architectureNotes: "Reconnaissance did not produce a valid structured brief.",
    riskAreas: files.slice(0, 12).map((file) => ({
      area: file.slice(0, 200),
      files: [file],
      reason: "Changed file requires specialist inspection.",
    })),
    fileMap: files.length > 0 ? files.join("\n").slice(0, 6000) : "No changed files were listed.",
    specialistFocus: {
      correctness: "Check behavior, state transitions, and error handling.",
      security: "Check trust boundaries, authorization, and sensitive data handling.",
      quality: "Check maintainability, module ownership, and avoidable complexity.",
      tests: "Check regression coverage and missing failure-path tests.",
    },
  };
}

function initialLedger(params: OrchestratedReviewRunParams): FindingLedger {
  const resumed = params.resumedPlacements ?? [];
  return createFindingLedger({
    accepted: resumed,
    inlineReviewIds: [
      ...(params.initialPublishState?.inlineReviewIds ?? []),
      ...resumed.flatMap((p) => (p.kind === "summary_only" ? [] : [p.reviewId])),
    ],
    postedInlineCount: resumed.filter((p) => p.kind !== "summary_only").length,
    threadCallCount: params.initialPublishState?.threadCallCount ?? 0,
  });
}

function nextProgressRevision(revision: OrchestratedRunState["progressRevision"]): 3 | 4 | 5 | 6 {
  if (revision <= 2) return 3;
  if (revision === 3) return 4;
  if (revision === 4) return 5;
  return 6;
}

function acceptedOpenThreads(ledger: FindingLedger): AcceptedOpenThread[] {
  return ledger.accepted.flatMap((accepted) =>
    accepted.kind === "summary_only"
      ? []
      : [
          {
            id: accepted.findingId,
            path: accepted.placement.finding.file,
            startLine: accepted.placement.finding.startLine,
            endLine: accepted.placement.finding.endLine,
            title: accepted.placement.finding.title,
            detail: accepted.placement.finding.detail,
            severity: accepted.placement.finding.severity,
            lens: accepted.source,
          },
        ],
  );
}

function disposeLateSession(promise: Promise<PiSession> | null) {
  void promise
    ?.then(async (late) => {
      await late.abort().catch(() => undefined);
      await late.dispose().catch(() => undefined);
    })
    .catch(() => undefined);
}

async function loadReviewFindingInventory(
  params: OrchestratedReviewRunParams,
): Promise<FindingInventory> {
  const renames = new Map<string, string>();
  const deletedPaths = new Set<string>();
  for (const file of params.workspace.reader.changedFiles) {
    if (file.status === "renamed" && file.oldPath != null) renames.set(file.oldPath, file.path);
    if (file.status === "deleted") deletedPaths.add(file.path);
  }
  return loadFindingInventoryOrUnavailable(params.prSurface, {
    renames,
    deletedPaths,
    ...(params.botUserId != null ? { botUserId: params.botUserId } : {}),
  });
}

async function resolveReviewSeedByteBudget(
  cfg: OrchestratedReviewRunParams["cfg"],
  attemptModel?: { readonly provider: string; readonly model: string },
): Promise<number> {
  const { createSessionModels } = await import("../../agent/runtime/modelsCatalog.ts");
  const sessionModels = await createSessionModels(cfg).catch(() => null);
  if (!sessionModels) return reviewSeedByteBudgetForModelWindow(undefined);
  const policy = resolveModelPolicy(cfg);
  const assignments = [
    attemptModel ?? modelAssignmentForRole(policy, "orchestrator"),
    attemptModel ?? modelAssignmentForRole(policy, "specialist"),
  ];
  let narrowest: { readonly contextWindow: number; readonly maxTokens: number } | undefined;
  for (const assignment of assignments) {
    const resolved = sessionModels.models.getModel(assignment.provider, assignment.model);
    if (!resolved) continue;
    if (narrowest == null || resolved.contextWindow < narrowest.contextWindow) {
      narrowest = { contextWindow: resolved.contextWindow, maxTokens: resolved.maxTokens };
    }
  }
  return reviewSeedByteBudgetForModelWindow(narrowest);
}

export async function runOrchestratedPrReview(
  params: OrchestratedReviewRunParams,
): Promise<ReviewRunResult> {
  const reviewMode = params.mode ?? "review";
  initReviewRunMetrics({
    provider: params.cfg.models.provider,
    model: params.cfg.models.model,
    mode: reviewMode,
  });
  const setup = buildReviewRunSetup({
    cfg: params.cfg,
    prSurface: params.prSurface,
    owner: params.owner,
    repo: params.repo,
    prNumber: params.prNumber,
    headSha: params.headSha,
    userSupplement: params.userSupplement,
    trustedContext: params.trustedContext,
    workspace: params.workspace,
    ...(params.workItemId != null || params.sessionContext?.workItemId != null
      ? { workItemId: params.workItemId ?? params.sessionContext?.workItemId }
      : {}),
  });
  const sourceLedger = (source: FindingSource) =>
    ledgerForFindingSource(source, {
      orchestrator: setup.evidenceLedger,
      specialists: setup.specialistLedgers,
    });
  const sessionCwd = params.cwd ?? params.workspace.agentCwd;
  const phaseRef = createOrchestratorPhaseRef("recon");
  const rawReadEvidence = createGovernedReviewEvidenceReader(
    params.workspace.reader,
    params.headSha,
  );
  const rawSeedReadEvidence = createGovernedReviewEvidenceReader(
    params.workspace.reader,
    params.headSha,
  );
  const readEvidenceCache = new Map<string, Promise<DeliveredFileRead | null>>();
  const cachedRead =
    (readerFn: (window: GovernedReadWindow) => Promise<DeliveredFileRead | null>) =>
    (window: GovernedReadWindow): Promise<DeliveredFileRead | null> => {
      const key = `${window.path}\0${window.startLine}\0${window.endLine}\0${window.allowLineWindowTruncation ? 1 : 0}`;
      let pending = readEvidenceCache.get(key);
      if (pending == null) {
        pending = readerFn(window);
        readEvidenceCache.set(key, pending);
      }
      return pending;
    };
  const readEvidence = cachedRead(rawReadEvidence);
  const seedReadEvidence = cachedRead(rawSeedReadEvidence);
  const findingInventoryPromise = loadReviewFindingInventory(params);
  const modelSeedByteBudget = await resolveReviewSeedByteBudget(
    params.cfg,
    params.escalation?.model,
  );
  const changedFileSeed = await buildChangedFileSeed({
    reader: params.workspace.reader,
    headSha: params.headSha,
    read: seedReadEvidence,
    maxDiffBytes: Math.min(REVIEW_SEED_MAX_DIFF_BYTES, Math.floor(modelSeedByteBudget * 0.45)),
    maxTotalBytes: Math.min(REVIEW_SEED_MAX_TOTAL_BYTES, Math.floor(modelSeedByteBudget * 0.45)),
  });
  const remainingSeedBytes = Math.max(
    0,
    modelSeedByteBudget - changedFileSeedByteSize(changedFileSeed),
  );
  const surroundingSlices = await buildSurroundingContextSlices({
    reader: params.workspace.reader,
    changedFileSeed,
    read: readEvidence,
    headSha: params.headSha,
    maxTotalBytes: Math.min(SURROUNDING_CONTEXT_MAX_TOTAL_BYTES, remainingSeedBytes),
  });
  recordChangedFileSeed(setup.evidenceLedger, changedFileSeed);
  recordMaterializedBriefSlices(setup.evidenceLedger, surroundingSlices);
  const seededOrchestratorUserContent = appendBriefContextSlices(
    appendChangedFileSeed(setup.orchestratorUserContent, changedFileSeed),
    surroundingSlices,
  );
  const briefTool = buildSpecialistBriefTool(phaseRef);
  const state = initialState();
  const coverageNow = (): ReviewCoverage =>
    reviewRunCoverage(
      state.failedSpecialists,
      unreadChangedPaths({
        ledgers: [setup.evidenceLedger, ...SPECIALIST_IDS.map((id) => setup.specialistLedgers[id])],
        changedFiles: params.workspace.reader.changedFiles,
        isPathInCheckout: (path) => params.workspace.reader.isPathInCheckout(path),
        diffIndex: setup.cachedDiffIndex,
      }),
      SPECIALIST_IDS.filter((id) => state.specialists[id].phase === "unjudged"),
      state.skippedSpecialists,
    );
  const agentEvents = resolveAgentEventsContext(params.cfg, params.sessionContext);
  const planOnly = params.publicationMode === "plan";
  const plannedInlineBatches: PlannedInlineBatch[] = [];
  const planCapture: {
    publicationPlan: ReviewPublicationPlanCore | null;
    failureNoticeNeeded: boolean;
  } = {
    publicationPlan: null,
    failureNoticeNeeded: false,
  };
  const recordPublicationPlan = (plan: Omit<ReviewPublicationPlanCore, "plannedInlineBatches">) => {
    const startedAtMs = plan.startedAtMs ?? snapshotReviewRunMetrics()?.startedAtMs;
    planCapture.publicationPlan = {
      ...plan,
      ...(plannedInlineBatches.length > 0
        ? { plannedInlineBatches: [...plannedInlineBatches] }
        : {}),
      ...(startedAtMs === undefined ? {} : { startedAtMs }),
    };
  };
  const coordination = params.recordPublishStep?.summaryCommentCoordination;
  const tickBase: ProgressTickBase | null = coordination
    ? {
        pool: coordination.pool,
        workItemId: coordination.workItemId,
        resourceKey: coordination.resourceKey,
        owner: params.owner,
        repo: params.repo,
        prNumber: params.prNumber,
        mode: reviewMode,
        headSha: params.headSha,
        source: params.reviewSource ?? "auto",
        prSurface: setup.prSurface,
        hintCommentId: params.progressCommentIdHint,
        installationId: params.sessionContext?.installationId,
        boss: params.boss,
      }
    : null;
  const tickQueue = createProgressTickQueue(tickBase);
  const resolveProgressCommentUrl = async (): Promise<string | undefined> => {
    await tickQueue.drain();
    let commentId: number | null | undefined = params.progressCommentIdHint;
    if (coordination) {
      try {
        commentId =
          (await getSummaryCommentGithubId(
            coordination.pool,
            coordination.resourceKey,
            reviewMode,
          )) ?? params.progressCommentIdHint;
      } catch (error) {
        logWarn(
          "review_progress_comment_lookup_failed",
          errorLogFields(
            toAppError(error, { domain: "review", kind: "progress_comment_lookup_failed" }),
          ),
        );
      }
    }
    return reviewCheckDetailsUrl(params.owner, params.repo, params.prNumber, commentId);
  };
  if (params.botUserId != null) {
    bindSurfaceBotUserId(setup.prSurface, params.botUserId);
  }
  const findingInventory = await findingInventoryPromise;
  const publishSession = createReviewPublishSession({
    cfg: params.cfg,
    ctx: {
      owner: params.owner,
      repo: params.repo,
      prNumber: params.prNumber,
      headSha: params.headSha,
      hasDescriptionReviewMap: params.hasDescriptionReviewMap ?? false,
    },
    prSurface: setup.prSurface,
    findingInventory,
    ...(params.botUserId != null ? { botUserId: params.botUserId } : {}),
    mode: reviewMode,
    cachedDiffIndex: setup.cachedDiffIndex,
    shouldLinkToSummary: params.shouldLinkToSummary,
    progressCommentIdHint: params.progressCommentIdHint,
    recordPublishStep: params.recordPublishStep,
    agentEvents: agentEvents ?? undefined,
    workItemId: params.workItemId,
    operationIntent: coordination
      ? {
          client: coordination.pool,
          workItemId: coordination.workItemId,
          resourceKey: coordination.resourceKey,
          leaseEpoch: coordination.leaseEpoch,
        }
      : undefined,
    pool: params.sessionContext?.pool,
    installationId: params.sessionContext?.installationId,
    boss: params.boss,
    verdictWorkItemId:
      coordination?.workItemId ?? params.workItemId ?? params.sessionContext?.workItemId,
    verdictResourceKey:
      coordination?.resourceKey ?? prResourceKey(params.owner, params.repo, params.prNumber),
    verdictLeaseEpoch: coordination?.leaseEpoch,
    resolveProgressCommentUrl,
    shouldAbortPublish: params.shouldAbortPublish,
    publishAbortState: params.publishAbortState,
    policyAlert: reviewPolicySummaryAlert(
      params.workspace.policySnapshot,
      params.workspace.reader.changedFiles,
    ),
    ...(params.saveSummaryArtifact === undefined
      ? {}
      : { saveSummaryArtifact: params.saveSummaryArtifact }),
  });
  const publishMutex = createAsyncMutex();
  const publishThread = buildPublishThreadTool({
    phaseRef,
    session: publishSession,
    serialize: publishMutex,
    policy: {
      repoPolicy: params.repoPolicy,
      policyBaseSha: recordedPolicyBaseSha(params.workspace.policySnapshot),
      boundPolicyJudge: createBoundPolicyJudge(params.cfg),
      readCheckoutFile: async (relativePath) => {
        try {
          return await readFile(
            assertWorkspacePath(params.workspace.agentCwd, relativePath),
            "utf8",
          );
        } catch {
          return undefined;
        }
      },
      checkoutCoverage: params.workspace.reader.getCoverage(),
      isPathInCheckout: (path) => params.workspace.reader.isPathInCheckout(path),
    },
    inventory: findingInventory,
    evidenceLedgerFor: sourceLedger,
    initialLedger: initialLedger(params),
    ...(planOnly
      ? {
          recordPlannedBatch: (batch: PlannedInlineBatch) => {
            plannedInlineBatches.push(batch);
          },
        }
      : {}),
  });
  setup.bindReviewThreads(() =>
    openReviewThreads(findingInventory, acceptedOpenThreads(publishThread.getLedger())),
  );
  const summaryState = createPublishSummaryState({
    published: params.initialPublishState?.published,
    check: null,
  });
  const publishSummary = buildPublishSummaryTool({
    phaseRef,
    session: publishSession,
    state: summaryState,
    getLedger: publishThread.getLedger,
    getCoverage: coverageNow,
    ...(planOnly ? { planSummary: recordPublicationPlan } : {}),
  });
  const declareDuplicate = buildDeclareDuplicateTool({
    phaseRef,
    session: publishSession,
    serialize: publishMutex,
  });

  const recordCreateFailure = (error: unknown) => {
    state.judgment = "degraded";
    const appError = toAppError(error, {
      domain: "review",
      kind: "orchestrator_session_create_failed",
      context: { owner: params.owner, repo: params.repo, pr: params.prNumber },
    });
    const failure = classifyFailure(appError, { phase: "recon" });
    recordClassifiedFailure(failure);
    logWarn("review_orchestrator_session_create_failed", {
      ...errorLogFields(appError),
      ...classifiedFailureLogFields(failure),
    });
  };

  let session: PiSession | null = null;
  try {
    const sessionCreation = params.createSession({
      role: "orchestrator",
      cfg: params.cfg,
      systemPrompt: orchestratorSystemPrompt,
      tools: [
        ...setup.workspaceTools.piTools,
        briefTool.piTool,
        publishThread.piTool,
        declareDuplicate.piTool,
        publishSummary.piTool,
      ],
      executors: {
        ...setup.workspaceTools.executors,
        submit_specialist_brief: briefTool.executor,
        publish_thread: publishThread.executor,
        declare_duplicate: declareDuplicate.executor,
        publish_summary: async (args) => {
          await tickQueue.closeAndDrain();
          return publishSummary.executor(args);
        },
      },
      attemptModel: params.escalation?.model,
      sessionContext: params.sessionContext,
      hostSignal: params.signal,
    });
    const creation = await settleBefore(
      sessionCreation,
      Math.min(params.timing.modelStopAtMs, params.timing.returnByMs),
      params.signal,
    );
    if (creation.kind === "settled") {
      session = creation.value;
    } else if (creation.kind === "deadline") {
      state.judgment = "degraded";
      state.lifecycle = { kind: "finalizing", reason: "deadline" };
      disposeLateSession(sessionCreation);
      const deadlineFailure = classifyFailure(
        new AppError({
          domain: "review",
          kind: "orchestrator_session_create_deadline",
          message: "Orchestrator session create deadline reached",
          context: { owner: params.owner, repo: params.repo, pr: params.prNumber },
        }),
        { phase: "recon" },
      );
      recordClassifiedFailure(deadlineFailure);
      logWarn("review_orchestrator_session_create_deadline", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        ...classifiedFailureLogFields(deadlineFailure),
      });
    } else if (creation.kind === "aborted") {
      disposeLateSession(sessionCreation);
    } else {
      recordCreateFailure(creation.error);
      const fatal = findFatalProviderError(creation.error);
      if (fatal !== undefined) throw fatal;
    }
  } catch (error) {
    recordCreateFailure(error);
    const fatal = findFatalProviderError(error);
    if (fatal !== undefined) throw fatal;
  }

  const specialistControllers = new Map<SpecialistId, AbortController>();
  let sessionRetired = session == null;
  const fatalProviderState: { error: AppError | null } = { error: null };
  let lastText = "";
  let publishAttempts = 0;
  let publishStepCount = 0;
  let dedicatedOrdinal = 0;
  const primaryLane: JudgmentLane | null =
    session == null
      ? null
      : {
          kind: "primary",
          session,
          phaseRef,
          publishThread,
          declareDuplicate: declareDuplicate.executor,
          bootstrapPending: false,
        };
  let primaryBootstrapDelivered = primaryLane == null || !primaryLane.bootstrapPending;
  let primaryTranscriptStarted = false;
  let markPrimaryBootstrapDelivered = () => {
    primaryBootstrapDelivered = true;
  };
  const primaryBootstrapped = new Promise<void>((resolve) => {
    const deliver = () => {
      primaryBootstrapDelivered = true;
      resolve();
    };
    markPrimaryBootstrapDelivered = deliver;
    if (primaryBootstrapDelivered) deliver();
  });

  const judgmentPool = createJudgmentLanePool({
    primary: primaryLane,
    maxLanes: ORCHESTRATOR_JUDGMENT_MAX_SESSIONS,
    createDedicated: async () => {
      const index = dedicatedOrdinal;
      dedicatedOrdinal += 1;
      logInfo("review_judgment_session_created", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
      });
      const dedicatedPhaseRef = createOrchestratorPhaseRef("judgment");
      const dedicatedPublish = publishThread.bindSession(dedicatedPhaseRef);
      const dedicatedDeclareDuplicate = buildDeclareDuplicateTool({
        phaseRef: dedicatedPhaseRef,
        session: publishSession,
        serialize: publishMutex,
      });
      const judgmentTools = setup.createJudgmentWorkspaceTools
        ? setup.createJudgmentWorkspaceTools("lane-" + String(index), () =>
            openReviewThreads(findingInventory, acceptedOpenThreads(publishThread.getLedger())),
          )
        : setup.workspaceTools;
      const sessionPromise = params.createSession({
        role: "orchestrator",
        cfg: params.cfg,
        systemPrompt: orchestratorSystemPrompt,
        tools: [
          ...judgmentTools.piTools,
          briefTool.piTool,
          dedicatedPublish.piTool,
          dedicatedDeclareDuplicate.piTool,
          publishSummary.piTool,
        ],
        executors: {
          ...judgmentTools.executors,
          submit_specialist_brief: wrongPhaseExecutor(dedicatedPhaseRef, "submit_specialist_brief"),
          publish_thread: dedicatedPublish.executor,
          declare_duplicate: dedicatedDeclareDuplicate.executor,
          publish_summary: wrongPhaseExecutor(dedicatedPhaseRef, "publish_summary"),
        },
        attemptModel: params.escalation?.model,
        sessionContext: params.sessionContext,
        hostSignal: params.signal,
      });
      const created = await settleBefore(
        sessionPromise,
        Math.min(params.timing.modelStopAtMs, params.timing.returnByMs),
        params.signal,
      );
      if (created.kind !== "settled") {
        disposeLateSession(sessionPromise);
        return null;
      }
      return {
        kind: "dedicated" as const,
        session: created.value,
        phaseRef: dedicatedPhaseRef,
        publishThread: dedicatedPublish,
        declareDuplicate: dedicatedDeclareDuplicate.executor,
        bootstrapPending: true,
      };
    },
  });

  const abortForFatalProviderError = (error: AppError) => {
    fatalProviderState.error ??= error;
    markPrimaryBootstrapDelivered();
    for (const controller of specialistControllers.values()) controller.abort();
    void judgmentPool.abortAll(params.timing.returnByMs);
    if (!sessionRetired) {
      sessionRetired = true;
      if (session) void session.abort().catch(() => undefined);
    }
  };

  const retireSession = async () => {
    markPrimaryBootstrapDelivered();
    await judgmentPool.abortAll(params.timing.returnByMs);
    if (sessionRetired) return;
    sessionRetired = true;
    if (!session) return;
    const abortPromise = session.abort();
    await settleBefore(abortPromise, params.timing.returnByMs);
    void abortPromise.catch(() => undefined);
  };

  const haltRun = async (lifecycle: OrchestratedRunLifecycle) => {
    state.lifecycle = lifecycle;
    tickQueue.close();
    for (const controller of specialistControllers.values()) controller.abort();
    void judgmentPool.abortAll(params.timing.returnByMs);
    await retireSession();
  };

  const applyPublishStop = async (): Promise<boolean> => {
    const reason = publishThread.getStopReason() ?? summaryState.stoppedReason;
    if (!reason) return false;
    await haltRun({ kind: "stopped", reason });
    return true;
  };

  const stopFromGateResult = async (gate: ReviewRunGateResult): Promise<boolean> => {
    if (gate.kind === "continue") return false;
    await haltRun(
      gate.kind === "stop"
        ? gate.reason === "cancelled"
          ? { kind: "stopped", reason: "cancelled", attribution: gate.attribution }
          : { kind: "stopped", reason: gate.reason }
        : { kind: "finalizing", reason: gate.reason },
    );
    return true;
  };

  const stopForHostAbort = async () => {
    if (state.lifecycle.kind === "stopped" || state.lifecycle.kind === "finalizing") return;
    if (await stopFromGateResult(await params.gate.check())) return;
    await haltRun({ kind: "stopped", reason: "host_abort" });
  };

  const sendWithRetry = async (
    phase: "recon" | "judgment" | "synthesis",
    prompt: string,
    options?: Pick<
      PiSessionSendOptions,
      "maxToolRounds" | "deadlineMs" | "reservedTerminalTool" | "reservedTerminalAttempts"
    >,
    target: JudgmentLane | null = primaryLane,
  ): Promise<SendResult> => {
    if (target?.kind === "dedicated" && !primaryBootstrapDelivered) await primaryBootstrapped;
    if (target) target.phaseRef.current = phase;
    const contextLost =
      target?.kind === "primary" &&
      !primaryTranscriptStarted &&
      !prompt.startsWith(seededOrchestratorUserContent);
    let turnPrompt = contextLost ? [seededOrchestratorUserContent, prompt].join("\n\n") : prompt;
    if (target?.bootstrapPending) {
      turnPrompt = renderOrchestratorRecoveryBootstrap({
        userContent: seededOrchestratorUserContent,
        briefSerialized: JSON.stringify(briefTool.getBrief() ?? fallbackBrief(params)),
        reportsSerialized: [],
        ledgerSerialized: JSON.stringify(publishThread.getLedger().accepted),
        prompt,
      });
      target.bootstrapPending = false;
    }

    let firstError: AppError | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (sessionRetired || !target) {
        return {
          kind: "failed",
          error:
            firstError ??
            new AppError({
              domain: "review",
              kind: "orchestrator_session_retired",
              message: "Orchestrator session is no longer available",
              context: { phase },
            }),
        };
      }
      const gate = await params.gate.check();
      if (
        gate.kind === "finalize" ||
        Date.now() >= params.timing.modelStopAtMs ||
        Date.now() >= params.timing.returnByMs
      ) {
        await haltRun({ kind: "finalizing", reason: "deadline" });
        return {
          kind: "failed",
          error: new AppError({
            domain: "review",
            kind: "orchestrator_model_deadline",
            message: "Orchestrator model deadline reached",
            context: { phase, attempt },
          }),
        };
      }
      if (gate.kind === "stop") {
        await stopFromGateResult(gate);
        return {
          kind: "failed",
          error: new AppError({
            domain: "review",
            kind: "orchestrator_stopped",
            message: "Orchestrator stopped before the model send",
            context: { phase, attempt, reason: gate.reason },
          }),
        };
      }
      try {
        if (target.kind === "primary") markPrimaryBootstrapDelivered();
        const sendPromise = target.session.send(turnPrompt, {
          ...options,
          phase,
          checkpointId: `${target.session.role}:${phase}`,
        });
        const send = await settleBefore(
          sendPromise,
          Math.min(params.timing.modelStopAtMs, params.timing.returnByMs),
          params.signal,
        );
        if (send.kind === "deadline") {
          await haltRun({ kind: "finalizing", reason: "deadline" });
          void sendPromise.catch(() => undefined);
          return {
            kind: "failed",
            error: new AppError({
              domain: "review",
              kind: "orchestrator_model_deadline",
              message: "Orchestrator model deadline reached during send",
              context: { phase, attempt },
            }),
          };
        }
        if (send.kind === "aborted") {
          void sendPromise.catch(() => undefined);
          await target.session.abort().catch(() => undefined);
          await stopForHostAbort();
          return {
            kind: "failed",
            error: new AppError({
              domain: "agent",
              kind: "session_aborted",
              message: "Orchestrator send aborted by host signal",
              context: { phase, attempt },
            }),
          };
        }
        if (send.kind === "rejected") throw send.error;
        if (target.kind === "primary") primaryTranscriptStarted = true;
        recordAgentTurnMetrics(send.value);
        return { kind: "sent", text: send.value.text, end: send.value.end };
      } catch (error) {
        const appError = toAppError(error, {
          domain: "review",
          kind: "orchestrator_send_failed",
          context: { phase, attempt },
        });
        firstError ??= appError;
        if (isCancelAbortError(error) || params.signal?.aborted) {
          await stopForHostAbort();
          return { kind: "failed", error: appError };
        }
        const fatal = findFatalProviderError(appError);
        if (fatal !== undefined) {
          recordClassifiedFailure(classifyFailure(fatal, { phase }));
          abortForFatalProviderError(fatal);
          if (target.kind === "primary") await retireSession();
          else await target.session.abort().catch(() => undefined);
          throw fatal;
        }
        if (isNonRetryableProviderError(appError)) {
          if (target.kind === "primary") await retireSession();
          else await target.session.abort().catch(() => undefined);
          break;
        }
        const failure = classifyFailure(appError, { phase });
        recordClassifiedFailure(failure);
        logWarn("review_orchestrator_send_retry", {
          phase,
          attempt,
          ...errorLogFields(appError),
          ...classifiedFailureLogFields(failure),
        });
      }
    }
    const terminalError =
      firstError ??
      new AppError({
        domain: "review",
        kind: "orchestrator_send_failed",
        message: "Orchestrator send failed twice",
        context: { phase },
      });
    recordClassifiedFailure(classifyFailure(terminalError, { phase }));
    return { kind: "failed", error: terminalError };
  };

  const snapshotSpecialists = (): OrchestratedRunState["specialists"] => ({
    correctness: state.specialists.correctness,
    security: state.specialists.security,
    quality: state.specialists.quality,
    tests: state.specialists.tests,
  });

  const scheduleTick = () => {
    const revision = state.progressRevision;
    if (!tickBase || revision === 0 || revision === 7) return;
    tickQueue.schedule({
      progressRevision: revision,
      tickState: { kind: "specialists", recon: state.recon, specialists: snapshotSpecialists() },
    });
  };

  const writeTerminalTick = async (
    stopped: Extract<OrchestratedRunLifecycle, { kind: "stopped" }>,
  ) => {
    if (!tickBase) return;
    await tickQueue.closeAndDrain();
    const progressRevision =
      stopped.reason === "host_abort" ? nextProgressRevision(state.progressRevision) : 7;
    state.progressRevision = progressRevision;
    if (stopped.reason === "cancelled") {
      await writeCancelledProgressComment({ ...tickBase, attribution: stopped.attribution });
      return;
    }
    await tickProgressComment({
      ...tickBase,
      progressRevision,
      tickState: {
        kind: "terminal",
        reason: stopped.reason,
        recon: state.recon,
        specialists: snapshotSpecialists(),
      },
    });
  };

  const recordOutcome = async (outcome: SpecialistOutcome) => {
    await publishMutex.run(async () => {
      if (state.outcomes[outcome.specialist] != null) return;
      state.outcomes[outcome.specialist] = outcome;
      state.completionOrder.push(outcome.specialist);
      if (outcome.kind !== "error") {
        const seeded = state.failedSpecialists.indexOf(outcome.specialist);
        if (seeded >= 0) state.failedSpecialists.splice(seeded, 1);
      }
      if (outcome.kind === "empty") {
        state.progressRevision = nextProgressRevision(state.progressRevision);
        state.specialists[outcome.specialist] = { phase: "no_findings" };
        scheduleTick();
      } else if (outcome.kind === "error") {
        state.progressRevision = nextProgressRevision(state.progressRevision);
        state.specialists[outcome.specialist] = { phase: "failed" };
        if (!state.failedSpecialists.includes(outcome.specialist)) {
          state.failedSpecialists.push(outcome.specialist);
        }
        const failure = classifyFailure(outcome.error, {
          phase: "specialist",
          toolName: outcome.specialist,
        });
        recordClassifiedFailure(failure);
        logWarn("review_specialist_failed", {
          specialist: outcome.specialist,
          durationMs: outcome.durationMs,
          ...errorLogFields(outcome.error),
          ...classifiedFailureLogFields(failure),
        });
        const fatal = findFatalProviderError(outcome.error);
        if (fatal !== undefined) {
          abortForFatalProviderError(fatal);
          return;
        }
        scheduleTick();
      }
    });
  };

  const recordUnjudgedReport = async (
    outcome: Extract<SpecialistOutcome, { readonly kind: "report" }>,
    cause: JudgmentDegradeCause,
  ) => {
    if (state.lifecycle.kind === "stopped") return;
    const publishStop = await publishSession.stopReason();
    if (publishStop != null) {
      await haltRun({ kind: "stopped", reason: publishStop });
      return;
    }
    const recorded = await publishMutex.run(async () => {
      if (state.lifecycle.kind === "stopped") return false;
      state.judgment = "degraded";
      state.specialists[outcome.specialist] = { phase: "unjudged" };
      setReviewRunMetricFields({ judgmentDegraded: true });
      if (agentEvents) {
        const submittedCount = outcome.report.findings.length;
        const alreadyAccepted = countAcceptedForSource(
          publishThread.getLedger(),
          outcome.specialist,
        );
        safeEmitDecisionEvent(agentEvents, params.cfg, {
          specialist: outcome.specialist,
          phase: "judgment",
          submittedCount,
          acceptedCount: 0,
          rejectedCount: 0,
          unjudgedCount: Math.max(0, submittedCount - alreadyAccepted),
          degradedReason: cause.reason,
          severityRaised: 0,
          severityLowered: 0,
          ...(cause.reason === "judgment_unpublished" ? { turnEnd: cause.turnEnd } : {}),
        });
      }
      if (cause.reason === "judgment_failed") {
        const appError = toAppError(cause.error, {
          domain: "review",
          kind: "orchestrator_report_handler_failed",
          context: { specialist: outcome.specialist },
        });
        logWarn("review_orchestrator_report_handler_failed", {
          specialist: outcome.specialist,
          ...errorLogFields(appError),
        });
      }
      return true;
    });
    if (!recorded) return;
    if (cause.reason === "judgment_unavailable") await retireSession();
    await publishMutex.run(async () => {
      state.progressRevision = nextProgressRevision(state.progressRevision);
      scheduleTick();
    });
  };

  const publishDeterministicSummary = async () => {
    if (summaryState.published) return;
    await tickQueue.closeAndDrain();
    const ledger = publishThread.getLedger();
    const coverage = coverageNow();
    if (planOnly) {
      if (coverage.kind === "none") {
        throw new AppError({
          domain: "review",
          kind: "summary_coverage_none",
          message: "Cannot publish a review summary when every specialist failed",
          context: { failedSpecialists: coverage.failed },
        });
      }
      const redactedPayload = redactReviewPayloadSecrets(
        redactWorkOutputArtifactPayload(reviewPayloadFromFindings(ledgerFindings(ledger))),
      );
      const redactedLedger = redactWorkOutputArtifactPayload(ledger);
      const redactedPolicyAlert =
        publishSession.policyAlert === undefined
          ? undefined
          : redactOutboundSecrets(publishSession.policyAlert);
      const declaredDuplicateGroups = publishSession.duplicateCleanup.declaredGroups();
      recordPublicationPlan({
        payload: redactedPayload,
        ledger: redactedLedger,
        coverage,
        ...(redactedPolicyAlert === undefined ? {} : { policyAlert: redactedPolicyAlert }),
        ...(declaredDuplicateGroups.length > 0 ? { declaredDuplicateGroups } : {}),
      });
      summaryState.published = true;
      state.summary = { kind: "published" };
      return;
    }
    let result: Awaited<ReturnType<typeof publishReviewSummaryOnly>>;
    try {
      result = await publishReviewSummaryOnly(publishSession, {
        payload: reviewPayloadFromFindings(ledgerFindings(ledger)),
        ledger,
        coverage,
      });
    } catch (error) {
      publishAttempts += 1;
      throw error;
    }
    if (result.kind === "stopped") {
      state.lifecycle = { kind: "stopped", reason: result.reason };
      return;
    }
    summaryState.published = true;
    summaryState.check = result.check;
    state.summary = { kind: "published" };
  };

  const publishFailureNotice = async () => {
    await tickQueue.closeAndDrain();
    if (planOnly) {
      planCapture.failureNoticeNeeded = true;
      state.summary = { kind: "failed" };
      return;
    }
    const lastFailure = snapshotReviewRunMetrics()?.lastFailure ?? undefined;
    await publishReviewRunFailureNotice({
      cfg: params.cfg,
      setup,
      summaryCoordination: coordination,
      owner: params.owner,
      repo: params.repo,
      prNumber: params.prNumber,
      reviewMode,
      publishAttempts,
      ...(lastFailure != null ? { lastFailure } : {}),
      findingView: buildFindingView(
        findingInventory,
        { kind: "not_reviewed" },
        params.cfg.review.checkFailSeverity,
      ),
    });
    state.summary = { kind: "failed" };
  };

  let outcomes: SpecialistOutcome[] = [];
  let recoveryRoundsRun = 0;

  const stepFacts = (): ReviewStepFacts => ({
    hasSession: session != null,
    sessionRetired,
    briefSubmitted: briefTool.getBrief() != null,
    hostAborted: params.signal?.aborted === true,
    lifecycle: state.lifecycle.kind,
    failedSpecialists: state.failedSpecialists.length,
    specialistCount: SPECIALIST_IDS.length - state.skippedSpecialists.length,
    summaryPublished: summaryState.published,
    recoveryRoundsRun,
    recoveryRoundLimit: PUBLISH_RECOVERY_ROUNDS,
  });

  const handleSpecialistOutcome = async (outcome: SpecialistOutcome) => {
    try {
      const gate =
        outcome.kind === "report" && params.gate.checkCancellation != null
          ? await params.gate.checkCancellation()
          : await params.gate.check();
      if (await stopFromGateResult(gate)) return;
      await recordOutcome(outcome);
      if (outcome.kind !== "report") return;
      const lane = await judgmentPool.acquire();
      if (!lane) {
        await recordUnjudgedReport(outcome, { reason: "judgment_unavailable" });
        return;
      }
      try {
        lane.publishThread.setSource(outcome.specialist);
        lane.publishThread.setReport(outcome.report);
        const callsBefore = lane.publishThread.getCallCount();
        const ledgerBefore = publishThread.getLedger();
        publishStepCount += 1;
        const citedExcerpts = await loadCitedExcerpts({
          specialist: outcome.specialist,
          report: outcome.report,
          findingLedger: ledgerBefore,
          evidenceLedger: setup.specialistLedgers[outcome.specialist],
          read: readEvidence,
          headSha: params.headSha,
        });
        const promptInventory = judgmentInventory(
          findingInventory,
          outcome.report.findings,
          ledgerBefore.accepted,
        );
        const relationTargets = awaitingRelationTargets({
          specialist: outcome.specialist,
          report: outcome.report,
          ledger: ledgerBefore,
          inventory: findingInventory,
          shownFindingIds: promptInventory.shownFindingIds,
        });
        const judgment = await sendWithRetry(
          "judgment",
          renderJudgmentTurn(
            outcome,
            slimAcceptedFindings(outcome, ledgerBefore),
            promptInventory,
            citedExcerpts,
            relationTargets,
          ),
          {
            maxToolRounds: escalatedToolRounds(
              ORCHESTRATOR_JUDGMENT_MAX_TOOL_ROUNDS,
              params.escalation,
            ),
            reservedTerminalTool: "publish_thread",
            reservedTerminalAttempts: 3,
          },
          lane,
        );
        if (judgment.kind === "failed") {
          await recordUnjudgedReport(outcome, { reason: "judgment_failed", error: judgment.error });
          return;
        }
        lastText = judgment.text;
        let judgmentEnd = judgment.end;
        if (await applyPublishStop()) return;
        const unpublished = () =>
          outcome.report.findings.length > 0 && lane.publishThread.getCallCount() === callsBefore;
        if (unpublished()) {
          const retry = await sendWithRetry(
            "judgment",
            renderJudgmentRetry(outcome.specialist, lane.publishThread.getLastOverlapError()),
            {
              maxToolRounds: 0,
              reservedTerminalTool: "publish_thread",
            },
            lane,
          );
          if (retry.kind === "failed") {
            await recordUnjudgedReport(outcome, { reason: "judgment_failed", error: retry.error });
            return;
          }
          lastText = retry.text;
          judgmentEnd = retry.end;
          if (await applyPublishStop()) return;
        }
        if (unpublished()) {
          logWarn("review_judgment_unpublished", {
            owner: params.owner,
            repo: params.repo,
            pr: params.prNumber,
            specialist: outcome.specialist,
            findings: outcome.report.findings.length,
            turnEnd: judgmentEnd,
          });
          await recordUnjudgedReport(outcome, {
            reason: "judgment_unpublished",
            turnEnd: judgmentEnd,
          });
          return;
        }
        await publishMutex.run(async () => {
          state.progressRevision = nextProgressRevision(state.progressRevision);
          state.specialists[outcome.specialist] = specialistDonePhase(
            ledgerBefore,
            publishThread.getLedger(),
            outcome.specialist,
          );
          scheduleTick();
        });
      } finally {
        judgmentPool.release(lane);
      }
    } catch (error) {
      const fatal = findFatalProviderError(error);
      if (fatal !== undefined) {
        abortForFatalProviderError(fatal);
        return;
      }
      await recordOutcome(outcome);
      if (outcome.kind !== "report") throw error;
      await recordUnjudgedReport(outcome, { reason: "judgment_failed", error });
    }
  };

  const dispatchSpecialists = async () => {
    const submittedBrief = briefTool.getBrief();
    const brief = submittedBrief ?? fallbackBrief(params);
    const skipped =
      submittedBrief == null
        ? []
        : resolveSkippedSpecialists(submittedBrief, {
            changeSet: {
              paths: params.workspace.reader.changedFiles.map((file) => file.path),
              truncated: params.workspace.reader.stats.truncated,
            },
          });
    state.skippedSpecialists.splice(0, state.skippedSpecialists.length, ...skipped);
    if (submittedBrief == null) {
      state.briefFallback = true;
      logWarn("review_brief_fallback", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        sessionRetired,
      });
    }
    state.recon = "done";
    for (const specialist of SPECIALIST_IDS) {
      state.specialists[specialist] = state.skippedSpecialists.includes(specialist)
        ? { phase: "skipped" }
        : { phase: "running" };
    }
    if (state.progressRevision === 0 || state.progressRevision === 1) {
      state.progressRevision = state.progressRevision === 0 ? 1 : 2;
      scheduleTick();
    }

    const threadsAtDispatch = openReviewThreads(
      findingInventory,
      acceptedOpenThreads(publishThread.getLedger()),
    );
    const activeSpecialists = SPECIALIST_IDS.filter(
      (specialist) => !state.skippedSpecialists.includes(specialist),
    );
    const reconReads = setup.evidenceLedger.snapshot();
    const slicesBySpecialist = new Map(
      await Promise.all(
        activeSpecialists.map(
          async (specialist) =>
            [
              specialist,
              await materializeBriefContextSlices({
                brief,
                specialist,
                changedFileSeed,
                reader: params.workspace.reader,
                read: readEvidence,
                headSha: params.headSha,
                reconReads,
                extraSlices: surroundingSlices,
                maxTotalBytes: Math.min(BRIEF_SLICE_MAX_TOTAL_BYTES, remainingSeedBytes),
              }),
            ] as const,
        ),
      ),
    );
    const pending = new Map<SpecialistId, Promise<SpecialistOutcome>>();
    for (const specialist of activeSpecialists) {
      recordChangedFileSeed(setup.specialistLedgers[specialist], changedFileSeed);
      const briefSlices = slicesBySpecialist.get(specialist) ?? [];
      recordMaterializedBriefSlices(setup.specialistLedgers[specialist], briefSlices);
      const controller = new AbortController();
      specialistControllers.set(specialist, controller);
      pending.set(
        specialist,
        runSpecialist({
          cfg: params.cfg,
          cwd: sessionCwd,
          specialist,
          briefMessage: appendTrustedSpecialistContext(
            appendBriefContextSlices(
              appendChangedFileSeed(
                renderBriefMessage(
                  brief,
                  specialist,
                  submittedBrief == null
                    ? { pullRequestMetadata: { title: params.prTitle, body: params.prBody } }
                    : undefined,
                ),
                changedFileSeed,
              ),
              briefSlices,
            ),
            setup.trustedContext,
          ),
          workspaceTools: setup.createSpecialistWorkspaceTools(specialist, () => threadsAtDispatch),
          timeoutMs: Math.max(
            0,
            Math.min(params.cfg.review.specialistTimeoutMs, params.timing.remainingModelMs()),
          ),
          shouldContinue: () =>
            state.lifecycle.kind === "running" && fatalProviderState.error == null,
          signal: combineAbortSignals([params.signal, controller.signal]),
          evidenceLedger: setup.specialistLedgers[specialist],
          headSha: params.headSha,
          checkoutCoverage: params.workspace.reader.getCoverage(),
          isPathInCheckout: (path) => params.workspace.reader.isPathInCheckout(path),
          agentEvents: agentEvents ?? undefined,
          escalation: params.escalation,
          createSession: params.createSession,
        }),
      );
    }

    outcomes = await pumpSpecialistCompletions({
      pending,
      shouldContinue: () => state.lifecycle.kind === "running" && fatalProviderState.error == null,
      onOutcome: handleSpecialistOutcome,
      maxInFlight: ORCHESTRATOR_JUDGMENT_MAX_SESSIONS,
    });
    await judgmentPool.disposeAll();
    if (fatalProviderState.error != null) throw fatalProviderState.error;
    if (state.lifecycle.kind !== "running") return;
    for (const outcome of outcomes) {
      if (state.outcomes[outcome.specialist] != null) continue;
      await recordOutcome(outcome);
      if (outcome.kind !== "report") continue;
      await recordUnjudgedReport(
        outcome,
        sessionRetired || !session
          ? { reason: "judgment_unavailable" }
          : {
              reason: "judgment_failed",
              error: new AppError({
                domain: "review",
                kind: "orchestrator_outcome_unhandled",
                message: "Specialist outcome missed judgment pump",
                context: { specialist: outcome.specialist },
              }),
            },
      );
    }
  };

  const finishSummarySend = async (result: SendResult) => {
    if (result.kind === "sent") lastText = result.text;
    else state.judgment = "degraded";
    await applyPublishStop();
  };

  const markCompleteUnlessStopped = () => {
    if (state.lifecycle.kind !== "stopped") state.lifecycle = { kind: "complete" };
  };

  const runStep = async (step: ReviewStep) => {
    if (fatalProviderState.error != null) throw fatalProviderState.error;
    switch (step.kind) {
      case "recon": {
        const recon = await sendWithRetry(
          "recon",
          renderOrchestratorReconTurn(seededOrchestratorUserContent),
          { maxToolRounds: escalatedToolRounds(MAX_TOOL_ROUNDS, params.escalation) },
        );
        if (recon.kind === "sent") lastText = recon.text;
        else state.judgment = "degraded";
        break;
      }
      case "repair_brief": {
        let repairSent = true;
        await runValidationRepairLoop({
          rounds: VALIDATION_REPAIR_ROUNDS,
          shouldContinue: () => repairSent && briefTool.getBrief() == null && !sessionRetired,
          getValidationError: () =>
            briefTool.getValidationError() ?? ORCHESTRATOR_MISSING_BRIEF_ERROR,
          clearValidationError: briefTool.clearValidationError,
          repair: async (validationError) => {
            const repair = await sendWithRetry(
              "recon",
              renderOrchestratorBriefRepair(validationError),
              { maxToolRounds: SUBMIT_ONLY_MAX_TOOL_ROUNDS },
            );
            repairSent = repair.kind === "sent";
            if (repair.kind === "sent") lastText = repair.text;
            else state.judgment = "degraded";
          },
        });
        break;
      }
      case "stop_on_host_abort":
        await stopForHostAbort();
        break;
      case "dispatch_specialists":
        await dispatchSpecialists();
        break;
      case "terminal_tick":
        if (state.lifecycle.kind === "stopped") await writeTerminalTick(state.lifecycle);
        break;
      case "finalize_deadline":
        for (const outcome of outcomes) {
          if (state.outcomes[outcome.specialist] == null) await recordOutcome(outcome);
          if (
            outcome.kind === "report" &&
            state.specialists[outcome.specialist].phase === "running"
          ) {
            await recordUnjudgedReport(outcome, { reason: "judgment_unavailable" });
          }
        }
        state.judgment = "degraded";
        if (
          state.failedSpecialists.length ===
          SPECIALIST_IDS.length - state.skippedSpecialists.length
        ) {
          await publishFailureNotice();
        } else {
          await publishDeterministicSummary();
        }
        markCompleteUnlessStopped();
        break;
      case "failure_notice":
        await publishFailureNotice();
        state.lifecycle = { kind: "complete" };
        break;
      case "synthesis":
        publishStepCount += 1;
        await finishSummarySend(
          await sendWithRetry(
            "synthesis",
            renderSynthesisTurn({
              acceptedFindings: publishThread.getLedger().accepted,
              partialSpecialists: state.failedSpecialists,
              outcomes: state.completionOrder.flatMap((id) => {
                const outcome = state.outcomes[id];
                return outcome ? [outcome] : [];
              }),
            }),
            { maxToolRounds: SUBMIT_ONLY_MAX_TOOL_ROUNDS },
          ),
        );
        break;
      case "repair_summary": {
        let repairSent = true;
        await runValidationRepairLoop({
          rounds: VALIDATION_REPAIR_ROUNDS,
          shouldContinue: () =>
            repairSent &&
            !summaryState.published &&
            !sessionRetired &&
            state.lifecycle.kind === "running",
          getValidationError: () =>
            summaryState.lastValidationError ?? ORCHESTRATOR_MISSING_SUMMARY_ERROR,
          clearValidationError: () => {
            summaryState.lastValidationError = null;
          },
          repair: async (validationError) => {
            const repair = await sendWithRetry(
              "synthesis",
              renderOrchestratorSummaryRepair(validationError),
              { maxToolRounds: SUBMIT_ONLY_MAX_TOOL_ROUNDS },
            );
            repairSent = repair.kind === "sent";
            await finishSummarySend(repair);
          },
        });
        break;
      }
      case "recover_summary":
        recoveryRoundsRun += 1;
        await finishSummarySend(
          await sendWithRetry("synthesis", ORCHESTRATOR_RECOVER_SUMMARY_INSTRUCTION, {
            maxToolRounds: SUBMIT_ONLY_MAX_TOOL_ROUNDS,
          }),
        );
        break;
      case "settle_summary":
        if (state.lifecycle.kind === "stopped") break;
        if (publishThread.getStopReason() != null || summaryState.stoppedReason != null) {
          state.summary = { kind: "pending" };
        } else if (summaryState.published) {
          state.summary = { kind: "published" };
        } else {
          if (!sessionRetired) {
            const lastFailure = snapshotReviewRunMetrics()?.lastFailure;
            logWarn("review_synthesis_publish_salvage", {
              owner: params.owner,
              repo: params.repo,
              pr: params.prNumber,
              publishAttempts,
              judgment: state.judgment,
              lastValidationError: summaryState.lastValidationError,
              ...(lastFailure != null ? classifiedFailureLogFields(lastFailure) : {}),
            });
          }
          await publishDeterministicSummary();
        }
        markCompleteUnlessStopped();
        break;
      case "deterministic_summary":
        if (state.lifecycle.kind === "stopped") break;
        await publishDeterministicSummary();
        markCompleteUnlessStopped();
        break;
      case "done":
        break;
      default: {
        const exhaustive: never = step;
        void exhaustive;
      }
    }
  };

  try {
    if (state.progressRevision === 0) {
      state.progressRevision = 1;
      scheduleTick();
    }
    let step = nextStep(null, stepFacts());
    while (step.kind !== "done") {
      await runStep(step);
      if (fatalProviderState.error != null) throw fatalProviderState.error;
      step = nextStep(step.kind, stepFacts());
    }
  } catch (error) {
    for (const controller of specialistControllers.values()) controller.abort();
    void judgmentPool.abortAll(params.timing.returnByMs);
    await retireSession();
    throw toAppError(error, {
      domain: "review",
      kind: "orchestrator_run_failed",
      context: { owner: params.owner, repo: params.repo, pr: params.prNumber },
    });
  } finally {
    await tickQueue.closeAndDrain(params.timing.returnByMs);
    await judgmentPool.abortAll(params.timing.returnByMs);
    await judgmentPool.disposeAll();
    if (session) {
      const disposePromise = session.dispose();
      await settleBefore(disposePromise, params.timing.returnByMs);
      void disposePromise.catch(() => undefined);
    }
    const leftoverSpillPaths = await setup.disposeSpillFiles().catch(() => undefined);
    if (leftoverSpillPaths != null && leftoverSpillPaths.length > 0) {
      logWarn("review_spill_files_undisposed", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        spillPaths: leftoverSpillPaths,
      });
    }
  }

  const specialistOutcomes: Record<string, number> = {};
  for (const id of SPECIALIST_IDS) {
    const outcome = state.outcomes[id];
    if (!outcome) continue;
    specialistOutcomes[outcome.kind] = (specialistOutcomes[outcome.kind] ?? 0) + 1;
  }
  specialistOutcomes.skipped = state.skippedSpecialists.length;
  const ledger = publishThread.getLedger();
  setReviewRunMetricFields({
    published: summaryState.published,
    publishAttempts,
    publishStepCount,
    specialistOutcomes,
    threadBatches: publishThread.getPublishedBatchCount(),
    briefFallback: state.briefFallback,
    findingsCount: ledger.postedInlineCount,
    submitCallCount: ledger.threadCallCount,
    severities: ledger.accepted.flatMap((p) =>
      p.kind === "summary_only" ? [] : [p.placement.finding.severity],
    ),
  });
  logReviewRunCompleted({ judgment: state.judgment, lifecycle: state.lifecycle.kind });
  logInfo("review_orchestrator_completed", {
    owner: params.owner,
    repo: params.repo,
    pr: params.prNumber,
    completionOrder: state.completionOrder,
    judgment: state.judgment,
  });

  const lastAssistant: AssistantMessage = assistantFromText(
    params.cfg,
    lastText,
    params.cfg.models.provider,
  );
  const lastFailure = snapshotReviewRunMetrics()?.lastFailure ?? undefined;
  return {
    lastAssistant,
    published: summaryState.published,
    publishAttempts,
    publishStepCount,
    publishSuperseded: state.lifecycle.kind === "stopped",
    ...(state.lifecycle.kind === "stopped" ? { stopReason: state.lifecycle.reason } : {}),
    ...(lastFailure != null ? { lastFailure } : {}),
    ...(summaryState.published
      ? {
          ...(summaryState.check != null ? { findingCheck: summaryState.check } : {}),
          coverage: coverageNow(),
        }
      : {}),
    ...(planCapture.publicationPlan != null
      ? { publicationPlan: planCapture.publicationPlan }
      : {}),
    ...(planCapture.failureNoticeNeeded ? { failureNoticeNeeded: true } : {}),
    ...(planOnly ? { findingInventory } : {}),
  };
}
