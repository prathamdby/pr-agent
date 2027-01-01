import { randomUUID } from "node:crypto";
import { annotateExecution, startWorkTrace } from "../traces/recorder.ts";
import type { JobWithMetadata, PgBoss } from "pg-boss";
import type { Pool } from "pg";
import {
  type Config,
  DEFERRED_HEAD_SHA,
  GITHUB_REACTION_MINUS_ONE,
  GITHUB_REACTION_PLUS_ONE,
  ASK_QUEUE,
  DESCRIPTION_QUEUE,
  REVIEW_QUEUE,
  VERIFICATION_QUEUE,
  type GithubReactionContent,
} from "../settings/index.ts";
import {
  captureWorkRetried,
  captureWorkExecutionStopped,
  captureWorkTerminal,
  type WorkExecutionStopReason,
  recordWorkCompleted,
  type WorkCompletion,
  durationMsFromClaim,
  workFailureReasonFromClassified,
} from "../analytics/workCompleted.ts";
import { loadCiWorkTelemetry } from "./prHeadCiState.ts";
import { AppError, errorLogFields, errorMessage, isAppError } from "../errors/appError.ts";
import { logError, logInfo, logWarn } from "../evlog.ts";
import type { InstallationToken } from "../github/installationToken.ts";
import type { createFeaturePiSession } from "../agent/runtime/featureSession.ts";
import {
  changeGithubPreflightFailureCount,
  productionInstallationSurface,
  resolveInstallationPolicy,
  type InstallationSurface,
} from "./installationSurface.ts";
import { sanitizeLogMessage } from "../security/redact.ts";
import { isCancelAbortError } from "../agent/providers.ts";
import { classifyFailure, classifiedFailureLogFields } from "../errors/classifiedFailure.ts";
import type { PullRequestForFileList } from "../github/listPullRequestFiles.ts";
import type { PrSurface, PrSurfaceMutationBoundary } from "../github/prSurface.ts";
import {
  attachWorkItemPayload,
  getWorkItem,
  getWorkItemCore,
  getWorkItemPayload,
  markWorkCancelled,
  shouldSkipWork,
  type WorkClaim,
} from "./workItemStateRepository.ts";
import { armLeaseWatchdogHop, isPrActorLeaseHeld } from "./prActorLease.ts";
import {
  openLeasedExecution,
  startCancelObserve,
  startLeaseRenewal,
  type LeasedExecution,
  type LeasedExecutionRuntime,
} from "./leasedExecution.ts";
import {
  escalationForAttempt,
  maxAttempts,
  retryDispositionFor,
  type EscalationPlan,
  type RetryDisposition,
} from "./retryPolicy.ts";
import {
  installationGroupId,
  isWorkItemType,
  type AckTarget,
  type AgentWorkItem,
  type AgentWorkItemCore,
  type WorkType,
} from "./types.ts";
import { inTransaction, queryOne } from "../db/postgres.ts";
import { reconcilePendingIntents } from "./publishOnce.ts";
import {
  withPrRepositoryView,
  workspaceCheckoutProperties,
  workspaceCheckoutTelemetryFromError,
  type PreparePrRepositoryViewParams,
  type PrRepositoryView,
  type WorkspaceCheckoutProperties,
} from "../prWorkspace/localPrWorkspace.ts";
import type { GitSandboxMode } from "../security/contracts.ts";
import {
  assertEssentialInstallationCapabilities,
  essentialInstallationOperations,
  type ReviewCapabilityPolicy,
} from "../github/installationCapabilities.ts";
import { getSharedRateLimitCircuit } from "../github/rateLimitCircuit.ts";

export type DurableExecutionContext = {
  readonly job: JobWithMetadata<{ workItemId: string }>;
  prSurface: PrSurface;
  headSha: string;
  pullRequest?: PullRequestForFileList;
  leaseEpoch: number | null;
  signal: AbortSignal;
  beginAttempt: () => Promise<WorkClaim>;
  readonly ensureReviewAccess?: () => Promise<void>;
  withAdmittedRepositoryView: <T>(
    options: Pick<
      PreparePrRepositoryViewParams,
      "repositorySizeKb" | "prFiles" | "baseSha" | "includePolicySnapshot" | "includeSymbolIndex"
    >,
    run: (view: PrRepositoryView) => Promise<T>,
  ) => Promise<T>;
  readonly durability: {
    readonly pool: Pool;
    readonly workItemId: string;
    readonly installationId: number;
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
    readonly executionId: string;
    readonly attemptCount?: number;
  };
  shouldAbortPublish: () => Promise<boolean>;
  readonly claim?: WorkClaim;
  readonly escalation?: EscalationPlan;
};

function noteWorkspaceCheckout(
  record: ((properties: WorkspaceCheckoutProperties) => void) | undefined,
  observe: () => Parameters<typeof workspaceCheckoutProperties>[0] | undefined,
) {
  if (!record) return;
  try {
    const observed = observe();
    if (observed) record(workspaceCheckoutProperties(observed));
  } catch (error) {
    logWarn("agent_work_checkout_telemetry_failed", {
      message: sanitizeLogMessage(errorMessage(error)),
    });
  }
}

export function createDurableExecutionContext(
  params: Omit<
    DurableExecutionContext,
    "claim" | "escalation" | "withAdmittedRepositoryView" | "durability" | "shouldAbortPublish"
  > & {
    readonly pool: Pool;
    readonly item: AgentWorkItem;
    readonly getClaim: () => WorkClaim | undefined;
    readonly getEscalation: () => EscalationPlan | undefined;
    readonly executionId?: string;
    readonly sandboxMode?: GitSandboxMode;
    readonly recordWorkspaceCheckout?: (properties: WorkspaceCheckoutProperties) => void;
  },
): DurableExecutionContext {
  const {
    pool,
    item,
    getClaim,
    getEscalation,
    beginAttempt,
    executionId,
    recordWorkspaceCheckout,
    ...context
  } = params;
  const runtimeExecutionId = executionId ?? randomUUID();
  let admission: Promise<WorkClaim> | undefined;
  const admit = () => (admission ??= beginAttempt());
  return {
    ...context,
    beginAttempt: admit,
    withAdmittedRepositoryView: async (options, run) => {
      await admit();
      const skipPolicySnapshot = options.includePolicySnapshot === false;
      const resolvedBaseSha = skipPolicySnapshot
        ? undefined
        : (options.baseSha ??
          (typeof context.pullRequest?.base?.sha === "string" &&
          context.pullRequest.base.sha.trim().length > 0
            ? context.pullRequest.base.sha.trim()
            : undefined));
      try {
        return await withPrRepositoryView(
          {
            ...options,
            ...(skipPolicySnapshot ? { baseSha: undefined } : {}),
            ...(resolvedBaseSha !== undefined ? { baseSha: resolvedBaseSha } : {}),
            installationId: item.installationId,
            ...(item.repoId != null ? { repoId: item.repoId } : {}),
            owner: item.owner,
            repo: item.repo,
            prNumber: item.prNumber,
            headSha: context.headSha,
            pullRequest: context.pullRequest,
            sandboxMode: params.sandboxMode,
            gitCredentialAuth: () => context.prSurface.gitCredentialAuth(),
          },
          (view) => {
            noteWorkspaceCheckout(recordWorkspaceCheckout, () => ({
              telemetry: view.workspace.checkoutTelemetry,
              reused: view.reused,
            }));
            return run(view);
          },
        );
      } catch (error) {
        noteWorkspaceCheckout(recordWorkspaceCheckout, () => {
          const telemetry = workspaceCheckoutTelemetryFromError(error);
          return telemetry ? { telemetry, reused: false } : undefined;
        });
        throw error;
      }
    },
    durability: {
      pool,
      workItemId: item.id,
      installationId: item.installationId,
      owner: item.owner,
      repo: item.repo,
      prNumber: item.prNumber,
      executionId: runtimeExecutionId,
      get attemptCount() {
        return getClaim()?.attemptCount;
      },
    },
    shouldAbortPublish: async () =>
      context.signal.aborted ||
      (await shouldSkipWork(pool, item)) ||
      (context.leaseEpoch != null &&
        !(await isPrActorLeaseHeld(pool, item.id, context.leaseEpoch))),
    get claim() {
      return getClaim();
    },
    get escalation() {
      return getEscalation();
    },
  };
}

export type DurableRuntime = LeasedExecutionRuntime & {
  readonly installationSurface: InstallationSurface;
};

export function createDurableRuntime(dependencies: Partial<DurableRuntime> = {}): DurableRuntime {
  return {
    installationSurface: productionInstallationSurface,
    transaction: inTransaction,
    startLeaseRenewal,
    startCancelObserve,
    ...dependencies,
  };
}

export type DurableExecutionResult =
  | {
      readonly kind: "completed";
      readonly degradation?: readonly string[];
      readonly completion?: WorkCompletion;
    }
  | {
      readonly kind: "rescheduled";
      readonly replacementWorkItemId: string;
      readonly afterComplete: (boss: PgBoss) => Promise<void>;
    };

export type DurableHeadResolution = {
  readonly headSha: string;
  readonly pullRequest?: PullRequestForFileList;
};

export type DurableJobSpec<T extends WorkType = WorkType> = {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly job: JobWithMetadata<{ workItemId: string }>;
  readonly type: T;
  readonly prActorLease?: { readonly queue: string };
  readonly runtime?: DurableRuntime;
  readonly acceptItem?: (item: Extract<AgentWorkItemCore, { type: T }>) => boolean;
  readonly contextPolicy: {
    readonly commenterId: (item: Extract<AgentWorkItem, { type: T }>) => number | undefined;
  };
  readonly resolveHeadSha: (
    prSurface: PrSurface,
    item: Extract<AgentWorkItem, { type: T }>,
  ) => Promise<DurableHeadResolution>;
  readonly execute: (
    item: Extract<AgentWorkItem, { type: T }>,
    env: DurableExecutionContext,
  ) => Promise<DurableExecutionResult>;
  readonly onTerminalFailure?: (
    item: Extract<AgentWorkItem, { type: T }>,
    prSurface: PrSurface | undefined,
    error: unknown,
    leaseEpoch?: number | null,
  ) => Promise<void>;
  readonly onCancelled?: (
    item: Extract<AgentWorkItemCore, { type: T }>,
    prSurface: PrSurface,
    reason: string,
    leaseEpoch?: number | null,
  ) => Promise<void>;
};

export async function resolveWorkItemHead(
  prSurface: PrSurface,
  item: AgentWorkItemCore,
): Promise<DurableHeadResolution> {
  return item.headSha === DEFERRED_HEAD_SHA ? prSurface.getHead() : { headSha: item.headSha };
}

async function isBotCommenter(
  installationSurface: InstallationSurface,
  cfg: Config,
  commenterId?: number,
): Promise<boolean> {
  if (commenterId == null) return false;
  const bot = await installationSurface.botIdentity(cfg);
  return bot.userId === commenterId;
}

async function recordRescheduledParentCompleted(
  itemId: string,
  type: WorkType,
  replacementWorkItemId: string,
) {
  logInfo("agent_work_completed", {
    type,
    workItemId: itemId,
    rescheduled: true,
    replacementWorkItemId,
  });
}

async function finishRescheduledParentWorkItem(
  lease: LeasedExecution,
  itemId: string,
  type: WorkType,
  replacementWorkItemId: string,
  pool: Pool,
) {
  if (await lease.mark.completed(itemId)) {
    await recordRescheduledParentCompleted(itemId, type, replacementWorkItemId);
    return;
  }
  const refreshed = await getWorkItem(pool, itemId);
  if (refreshed?.status === "completed") {
    await recordRescheduledParentCompleted(itemId, type, replacementWorkItemId);
    return;
  }
  if (await lease.mark.forceCompletedRescheduledParent(itemId)) {
    await recordRescheduledParentCompleted(itemId, type, replacementWorkItemId);
    return;
  }
  throw new AppError({
    domain: "agent_work",
    kind: "rescheduled_parent_complete_failed",
    message: `Failed to complete rescheduled parent work item ${itemId}; retry will reuse idempotent enqueue`,
    context: { workItemId: itemId },
  });
}

function workItemAccepted<T extends WorkType>(
  item: AgentWorkItemCore | null,
  spec: DurableJobSpec<T>,
): item is Extract<AgentWorkItemCore, { type: T }> {
  if (!item || !isWorkItemType(item, spec.type)) return false;
  return !spec.acceptItem || spec.acceptItem(item);
}

type WorkItemPhase = "claiming" | "executing" | "completing";

type WorkItemPhaseState = { phase: WorkItemPhase };

function enterExecutingPhase(state: WorkItemPhaseState) {
  state.phase = "executing";
}

function isSkipCheckSuppressed(state: WorkItemPhaseState): boolean {
  return state.phase === "executing";
}

function passthroughMutationBoundary(): PrSurfaceMutationBoundary {
  return {
    signal: new AbortController().signal,
    confirmLeaseHeld: () => Promise.resolve(),
    run: (_mutation, mutate) => mutate(),
  };
}

export async function recordLostRunningTerminal(
  pool: Pool,
  core: AgentWorkItemCore,
  completion: Extract<WorkCompletion, { kind: "failure" | "cancelled" | "superseded" }>,
) {
  try {
    const timing = await queryOne<{ started_at: Date | null }>(
      pool,
      `SELECT started_at FROM agent_work_items WHERE id = $1`,
      [core.id],
    );
    if (timing?.started_at == null) return;
    const startedAt = timing.started_at;
    if (!(startedAt instanceof Date) || !Number.isFinite(startedAt.getTime())) return;
    const ci = await loadCiWorkTelemetry(pool, core.owner, core.repo, core.headSha);
    recordWorkCompleted({
      item: core,
      workType: core.type,
      completion,
      ci,
      durationMs: durationMsFromClaim({ startedAt }),
      attemptCount: core.attemptCount,
    });
  } catch (error) {
    logWarn("lost_running_work_completion_telemetry_failed", {
      workItemId: core.id,
      message: sanitizeLogMessage(errorMessage(error)),
    });
  }
}

const WORK_TYPE_QUEUES: Readonly<Record<WorkType, string>> = {
  review: REVIEW_QUEUE,
  description: DESCRIPTION_QUEUE,
  ask: ASK_QUEUE,
  verification: VERIFICATION_QUEUE,
};

function isFeatureDisabled(features: Config["features"], type: WorkType): boolean {
  if (type === "description") return features.describe === "off";
  if (type === "ask") return features.ask === "off";
  if (type === "verification") return features.verification === "off";
  return false;
}

function queueForWorkType(type: WorkType): string {
  return WORK_TYPE_QUEUES[type];
}

export async function runDurableWorkItem<T extends WorkType>(spec: DurableJobSpec<T>) {
  type TypedItem = Extract<AgentWorkItem, { type: T }>;
  type TypedCore = Extract<AgentWorkItemCore, { type: T }>;

  let workItem: TypedItem | undefined;
  let lease: LeasedExecution | undefined;
  const runtime = spec.runtime ?? createDurableRuntime();
  const jobSignal = spec.job.signal;
  const phaseState: WorkItemPhaseState = { phase: "claiming" };
  let seededInstallation: InstallationToken | undefined;
  let executionPrSurface: PrSurface | undefined;
  let reviewCapabilities: ReviewCapabilityPolicy | undefined;
  let boundHeadSha: string | undefined;
  let workClaim: WorkClaim | undefined;
  let executionStarted = false;
  let workspaceCheckout: WorkspaceCheckoutProperties | undefined;
  const executionId = randomUUID();
  const recordWorkspaceCheckout = (properties: WorkspaceCheckoutProperties) => {
    workspaceCheckout = properties;
    annotateExecution({ extra: properties });
  };

  async function prSurfaceForHooks(
    workItemCore: TypedCore,
    installation?: InstallationToken,
  ): Promise<PrSurface> {
    if (reviewCapabilities && !installation && !seededInstallation) {
      assertEssentialInstallationCapabilities(reviewCapabilities.observation);
    }
    const token =
      installation ??
      seededInstallation ??
      (await runtime.installationSurface.token(spec.cfg, workItemCore.installationId));
    return runtime.installationSurface.create({
      cfg: spec.cfg,
      installationId: workItemCore.installationId,
      ...(workItemCore.repoId != null ? { repoId: workItemCore.repoId } : {}),
      owner: workItemCore.owner,
      repo: workItemCore.repo,
      prNumber: workItemCore.prNumber,
      installation: token,
      capabilities: reviewCapabilities,
      mutationBoundary:
        lease?.mutationBoundary(workItemCore, { checkCancellation: false }) ??
        passthroughMutationBoundary(),
    });
  }

  async function invokeCancelledHook(
    itemCore: TypedCore,
    reason: string,
    installation?: InstallationToken,
  ) {
    if (!spec.onCancelled) return;
    const leaseEpoch = lease?.leaseEpoch ?? null;
    if (spec.prActorLease && leaseEpoch == null) {
      logInfo("agent_work_cancelled_hook_skipped_without_lease", {
        type: spec.type,
        workItemId: itemCore.id,
        reason,
      });
      return;
    }
    try {
      const prSurface = await prSurfaceForHooks(itemCore, installation);
      await spec.onCancelled(itemCore, prSurface, reason, leaseEpoch);
    } catch (error) {
      logWarn("agent_work_cancelled_hook_failed", {
        type: spec.type,
        workItemId: itemCore.id,
        reason,
        message: errorMessage(error),
      });
    }
  }

  async function markCancelledAndInvokeHook(
    itemCore: TypedCore,
    reason: string,
    installation?: InstallationToken,
    notifyHook = true,
  ) {
    let won: boolean | null;
    if (lease) {
      won = await lease.cancelWhileOwned(itemCore, reason);
    } else if (spec.prActorLease != null) {
      await spec.pool.query(
        `UPDATE agent_work_items
            SET cancel_requested_at = COALESCE(cancel_requested_at, now()),
                updated_at = now()
          WHERE id = $1
            AND status IN ('queued', 'running')`,
        [itemCore.id],
      );
      logInfo("agent_work_cancel_requested_without_lease", {
        type: spec.type,
        workItemId: itemCore.id,
        status: itemCore.status,
        reason,
      });
      return;
    } else {
      won = await markWorkCancelled(spec.pool, itemCore.id, null);
    }
    if (won === null) return;
    if (won) {
      captureWorkTerminal({
        workItemId: itemCore.id,
        installationId: itemCore.installationId,
        owner: itemCore.owner,
        repo: itemCore.repo,
        prNumber: itemCore.prNumber,
        headSha: itemCore.headSha,
        workType: spec.type,
        outcome: "cancelled",
        reason,
        source: "worker",
        executionId,
        attemptCount: workClaim?.attemptCount ?? itemCore.attemptCount,
      });
      await recordStartedCancellation(itemCore, reason);
    }
    if (notifyHook) await invokeCancelledHook(itemCore, reason, installation);
  }

  async function recordStartedCancellation(itemCore: TypedCore, reason: string) {
    const claim = workClaim;
    if (!executionStarted || claim == null) return;
    try {
      const ci = await loadCiWorkTelemetry(
        spec.pool,
        itemCore.owner,
        itemCore.repo,
        itemCore.headSha,
      );
      recordWorkCompleted({
        item: itemCore,
        workType: spec.type,
        completion: { kind: "cancelled", reason },
        ci,
        durationMs: durationMsFromClaim(claim),
        attemptCount: claim.attemptCount,
        ...(workspaceCheckout != null ? { workspaceCheckout } : {}),
      });
    } catch (error) {
      logWarn("agent_work_completion_telemetry_failed", {
        type: spec.type,
        workItemId: itemCore.id,
        message: sanitizeLogMessage(errorMessage(error)),
      });
    }
  }

  const core = await getWorkItemCore(spec.pool, spec.job.data.workItemId);
  if (!workItemAccepted(core, spec)) return;

  async function assignInstallationPolicy(
    itemCore: Pick<TypedCore, "installationId" | "owner" | "repo">,
    signal: AbortSignal,
  ) {
    if (reviewCapabilities != null) return;
    if (
      spec.type !== "ask" &&
      spec.type !== "description" &&
      spec.type !== "verification" &&
      spec.type !== "review"
    )
      return;
    const resolved = await resolveInstallationPolicy({
      cfg: spec.cfg,
      pool: spec.pool,
      installationSurface: runtime.installationSurface,
      scope: {
        installationId: itemCore.installationId,
        owner: itemCore.owner,
        repo: itemCore.repo,
      },
      signal,
      fetchTokenWhenStored: true,
    });
    reviewCapabilities = resolved.policy;
    if (resolved.installation) seededInstallation = resolved.installation;
  }

  async function assignInstallationPolicyForCancel(
    itemCore: Pick<TypedCore, "id" | "installationId" | "owner" | "repo">,
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      await assignInstallationPolicy(itemCore, signal);
      return true;
    } catch (error) {
      logWarn("agent_work_capability_policy_failed", {
        type: spec.type,
        workItemId: itemCore.id,
        message: errorMessage(error),
      });
      return false;
    }
  }

  if (
    !spec.prActorLease &&
    core.status === "queued" &&
    isFeatureDisabled(spec.cfg.features, spec.type)
  ) {
    const policyReady = await assignInstallationPolicyForCancel(core, jobSignal);
    await markCancelledAndInvokeHook(core, "feature_disabled", undefined, policyReady);
    return;
  }
  if (await shouldSkipWork(spec.pool, core)) {
    const policyReady = await assignInstallationPolicyForCancel(core, jobSignal);
    await markCancelledAndInvokeHook(core, "skipped_before_claim", undefined, policyReady);
    return;
  }
  if (jobSignal.aborted) {
    const policyReady = await assignInstallationPolicyForCancel(core, jobSignal);
    await markCancelledAndInvokeHook(core, "job_aborted_before_claim", undefined, policyReady);
    return;
  }

  lease = await openLeasedExecution({
    cfg: spec.cfg,
    pool: spec.pool,
    boss: spec.boss,
    job: spec.job,
    type: spec.type,
    core,
    prActorLease: spec.prActorLease,
    runtime,
  });
  if (!lease) return;
  const opened = lease;
  const leaseEpoch = opened.leaseEpoch;
  const executionSignal = opened.signal;
  let executionStopped = false;
  const recordExecutionStopped = (reason: WorkExecutionStopReason) => {
    if (executionStopped) return;
    executionStopped = true;
    captureWorkExecutionStopped({
      workItemId: core.id,
      installationId: core.installationId,
      owner: core.owner,
      repo: core.repo,
      prNumber: core.prNumber,
      headSha: boundHeadSha ?? core.headSha,
      workType: spec.type,
      executionId,
      reason,
      attemptCount: workClaim?.attemptCount ?? opened.claim.attemptCount,
      leaseEpoch,
    });
  };
  const onExecutionAbort = () => {
    recordExecutionStopped(
      jobSignal.aborted ? "job_aborted" : (opened.stopReason ?? "execution_aborted"),
    );
  };
  executionSignal.addEventListener("abort", onExecutionAbort, { once: true });
  if (executionSignal.aborted) onExecutionAbort();

  try {
    if (isFeatureDisabled(spec.cfg.features, spec.type)) {
      const policyReady = await assignInstallationPolicyForCancel(core, executionSignal);
      await markCancelledAndInvokeHook(core, "feature_disabled", undefined, policyReady);
      return;
    }
    workClaim = opened.claim;
    const resumed = workClaim.resumed;
    enterExecutingPhase(phaseState);
    if (workClaim.resumed) {
      logInfo("agent_work_resumed", {
        type: spec.type,
        workItemId: core.id,
        resourceKey: core.resourceKey,
        attemptCount: workClaim.attemptCount,
      });
    }

    const rawPayload = await getWorkItemPayload(spec.pool, core.id);
    if (rawPayload === undefined) {
      return;
    }
    try {
      workItem = attachWorkItemPayload(core, rawPayload);
    } catch (error) {
      try {
        await opened.mark.failed(core.id, error);
      } catch (markError) {
        logWarn("agent_work_failed_mark_failed", {
          type: spec.type,
          workItemId: core.id,
          leaseEpoch,
          message: errorMessage(markError),
        });
      }
      throw error;
    }

    const item = workItem;
    let workAdmissionAcknowledged = false;

    async function admitWork(): Promise<WorkClaim> {
      if (executionSignal.aborted) {
        throw (
          executionSignal.reason ??
          new AppError({
            domain: "agent",
            kind: "session_aborted",
            message: "Work admission aborted",
            context: { workItemId: item.id },
          })
        );
      }
      ensureReviewAccess();
      const result = await opened.mark.beginAttempt(item.id, maxAttempts(spec.cfg));
      if (result.kind === "exhausted") {
        throw new AppError({
          domain: "agent_work",
          kind: "attempts_exhausted",
          message: `Work item ${item.id} exhausted its ${maxAttempts(spec.cfg)} attempts`,
          context: {
            workItemId: item.id,
            attemptCount: result.attemptCount,
            maxAttempts: maxAttempts(spec.cfg),
          },
        });
      }
      if (result.kind === "unavailable") {
        if (await recheckSkippableAndCancel("start_rejected")) {
          throw new AppError({
            domain: "agent",
            kind: "session_aborted",
            message: "Work admission cancelled or fenced",
            context: { workItemId: item.id },
          });
        }
        throw new AppError({
          domain: "agent_work",
          kind: "admission_unavailable",
          message: "Work admission unavailable",
          context: { workItemId: item.id },
        });
      }
      workClaim = { ...result.claim, resumed };
      workAdmissionAcknowledged = true;
      if ((executionSignal as { readonly aborted: boolean }).aborted) {
        throw (
          executionSignal.reason ??
          new AppError({
            domain: "agent",
            kind: "session_aborted",
            message: "Work admission aborted",
            context: { workItemId: item.id },
          })
        );
      }
      return workClaim;
    }

    function ensureReviewAccess() {
      if (!reviewCapabilities) return;
      const observation = reviewCapabilities.observation;
      const availability = { ...observation.availability };
      for (const operation of essentialInstallationOperations) {
        availability[operation] = reviewCapabilities.access(operation);
      }
      assertEssentialInstallationCapabilities({
        ...observation,
        availability,
      });
    }

    const cancelIfSkippable = async (reason: string, notifyHook = true) => {
      if (isSkipCheckSuppressed(phaseState)) return false;
      if (!(await opened.owns())) {
        recordExecutionStopped("lease_lost");
        logInfo("agent_work_stale_execution_skipped", {
          type: spec.type,
          workItemId: item.id,
          leaseEpoch,
          reason,
        });
        return true;
      }
      if (!(await shouldSkipWork(spec.pool, item))) return false;
      recordExecutionStopped("cancellation_observed");
      if (notifyHook) {
        await markCancelledAndInvokeHook(item, reason, seededInstallation);
      } else {
        await markCancelledAndInvokeHook(item, reason, seededInstallation, false);
      }
      return true;
    };

    const recheckSkippableAndCancel = async (reason: string, notifyHook = true) => {
      phaseState.phase = "completing";
      return cancelIfSkippable(reason, notifyHook);
    };

    async function prepareDurableExecution(
      installationToken: InstallationToken,
    ): Promise<DurableExecutionContext | undefined> {
      if (
        await isBotCommenter(
          runtime.installationSurface,
          spec.cfg,
          spec.contextPolicy.commenterId(item),
        )
      ) {
        await markCancelledAndInvokeHook(item, "bot_commenter", installationToken);
        return undefined;
      }

      const prSurface = await runtime.installationSurface.create({
        cfg: spec.cfg,
        installationId: item.installationId,
        ...(item.repoId != null ? { repoId: item.repoId } : {}),
        owner: item.owner,
        repo: item.repo,
        prNumber: item.prNumber,
        installation: installationToken,
        capabilities: reviewCapabilities,
        mutationBoundary: opened.mutationBoundary(item) ?? passthroughMutationBoundary(),
      });
      const resolvedHead = await spec.resolveHeadSha(prSurface, item);
      const headSha = resolvedHead.headSha;
      if (await opened.mark.headSha(item.id, headSha)) {
        boundHeadSha = headSha;
        executionPrSurface = prSurface;
        return createDurableExecutionContext({
          pool: spec.pool,
          item,
          job: spec.job,
          prSurface,
          headSha,
          pullRequest: resolvedHead.pullRequest,
          leaseEpoch,
          signal: executionSignal,
          beginAttempt: admitWork,
          ensureReviewAccess:
            spec.type === "review"
              ? async () => {
                  ensureReviewAccess();
                }
              : undefined,
          getClaim: () => workClaim,
          executionId,
          sandboxMode: spec.cfg.security?.gitSandboxMode,
          recordWorkspaceCheckout,
          getEscalation: () =>
            workAdmissionAcknowledged && workClaim
              ? escalationForAttempt(workClaim.attemptCount, spec.cfg)
              : undefined,
        });
      }

      await recheckSkippableAndCancel("head_update_rejected");
      return undefined;
    }

    async function completeRescheduledResult(
      result: Extract<DurableExecutionResult, { kind: "rescheduled" }>,
    ) {
      opened.requireLeaseEpoch(item.id);
      await result.afterComplete(spec.boss);
      await finishRescheduledParentWorkItem(
        opened,
        item.id,
        spec.type,
        result.replacementWorkItemId,
        spec.pool,
      );
    }

    async function publishOutcomeReaction(content: GithubReactionContent) {
      try {
        const prSurface = executionPrSurface ?? (await prSurfaceForHooks(item));
        if ((prSurface.capabilities?.access("reactionsWrite") ?? "available") !== "available")
          return;
        await prSurface.setAcknowledgementReaction(reactionTargetsForWorkItem(item), content);
      } catch (error) {
        logWarn("agent_work_outcome_reaction_failed", {
          type: spec.type,
          workItemId: item.id,
          reaction: content,
          message: sanitizeLogMessage(errorMessage(error)),
        });
      }
    }

    async function recordCompletion(completion: WorkCompletion) {
      try {
        const ci = await loadCiWorkTelemetry(spec.pool, item.owner, item.repo, item.headSha);
        recordWorkCompleted({
          item,
          workType: spec.type,
          completion,
          ci,
          durationMs: durationMsFromClaim(workClaim),
          attemptCount: workClaim?.attemptCount ?? item.attemptCount,
          ...(workspaceCheckout != null ? { workspaceCheckout } : {}),
        });
      } catch (error) {
        logWarn("agent_work_completion_telemetry_failed", {
          type: spec.type,
          workItemId: item.id,
          message: sanitizeLogMessage(errorMessage(error)),
        });
      }
    }

    async function completeDurableExecution(result: DurableExecutionResult) {
      if (result.kind === "rescheduled") {
        await completeRescheduledResult(result);
        return;
      }

      if (await recheckSkippableAndCancel("skipped_after_execute", false)) return;
      const degradation = result.degradation ?? [];
      if (degradation.length) await opened.mark.degraded(item.id);
      if (!(await opened.mark.completed(item.id))) {
        await recheckSkippableAndCancel("completion_race", false);
        return;
      }
      if (result.completion) await recordCompletion(result.completion);
      logInfo("agent_work_completed", {
        type: spec.type,
        workItemId: item.id,
        executionId,
        attemptCount: workClaim?.attemptCount ?? item.attemptCount,
        installationId: item.installationId,
        owner: item.owner,
        repo: item.repo,
        prNumber: item.prNumber,
        headSha: boundHeadSha ?? item.headSha,
      });
      await publishOutcomeReaction(GITHUB_REACTION_PLUS_ONE);
    }

    async function markRetryingOrCancel(
      error: unknown,
      message: string,
      disposition: RetryDisposition,
      attemptCount: number,
    ) {
      if (await opened.mark.retrying(item.id, error)) {
        const failure = classifyFailure(error);
        const attemptLimit = maxAttempts(spec.cfg);
        const retryPhase = workAdmissionAcknowledged ? "admitted_work" : "pre_admission";
        const approachingRetryCap =
          spec.job.retryCount + 1 >= spec.job.retryLimit ||
          (workAdmissionAcknowledged && attemptCount + 1 >= attemptLimit);
        logWarn("agent_work_retrying", {
          type: spec.type,
          workItemId: item.id,
          executionId,
          installationId: item.installationId,
          owner: item.owner,
          repo: item.repo,
          prNumber: item.prNumber,
          headSha: boundHeadSha ?? item.headSha,
          message,
          ...(failure.failureDomain === "provider" ? { providerErrorKind: failure.errorKind } : {}),
          pgBossRetryCount: spec.job.retryCount,
          pgBossRetryLimit: spec.job.retryLimit,
          dbAttemptCount: attemptCount,
          dbAttemptLimit: attemptLimit,
          retryPhase,
          workAdmissionAcknowledged,
          approachingRetryCap,
          ...classifiedFailureLogFields(failure),
        });
        if (approachingRetryCap) {
          logWarn("agent_work_retry_cap_approaching", {
            type: spec.type,
            workItemId: item.id,
            executionId,
            installationId: item.installationId,
            owner: item.owner,
            repo: item.repo,
            prNumber: item.prNumber,
            pgBossRetryCount: spec.job.retryCount,
            pgBossRetryLimit: spec.job.retryLimit,
            dbAttemptCount: attemptCount,
            dbAttemptLimit: attemptLimit,
            retryPhase,
          });
        }
        if (workAdmissionAcknowledged) {
          const nextEscalation = escalationForAttempt(attemptCount + 1, spec.cfg);
          captureWorkRetried({
            workItemId: item.id,
            installationId: item.installationId,
            owner: item.owner,
            repo: item.repo,
            prNumber: item.prNumber,
            headSha: item.headSha,
            workType: spec.type,
            attemptCount,
            nextAttempt: attemptCount + 1,
            retryDisposition: disposition,
            escalationKinds: nextEscalation?.kinds ?? [],
            failure: workFailureReasonFromClassified(failure),
            ...(workspaceCheckout != null ? { workspaceCheckout } : {}),
          });
        }
        throw error;
      }
      await recheckSkippableAndCancel("retry_claim_rejected");
    }

    function itemForHooks(): TypedItem {
      if (boundHeadSha == null || boundHeadSha === item.headSha) return item;
      return { ...item, headSha: boundHeadSha };
    }

    async function invokeTerminalFailureHook(error: unknown) {
      if (!spec.onTerminalFailure) return;
      if (spec.prActorLease && leaseEpoch == null) {
        logInfo("agent_work_terminal_failure_hook_skipped_without_lease", {
          type: spec.type,
          workItemId: item.id,
        });
        return;
      }
      let prSurface: PrSurface | undefined;
      try {
        prSurface = executionPrSurface ?? (await prSurfaceForHooks(item));
      } catch (surfaceError) {
        logWarn("agent_work_terminal_failure_hook_failed", {
          type: spec.type,
          workItemId: item.id,
          message: errorMessage(surfaceError),
        });
      }
      try {
        await spec.onTerminalFailure(itemForHooks(), prSurface, error, leaseEpoch);
      } catch (publishError) {
        logWarn("agent_work_terminal_failure_hook_failed", {
          type: spec.type,
          workItemId: item.id,
          message: errorMessage(publishError),
        });
      }
    }

    async function handleDurableExecutionError(error: unknown) {
      if (isAppError(error) && error.code === "agent_work.pr_actor_lease_lost") {
        recordExecutionStopped("lease_lost");
        logInfo("agent_work_stale_execution_skipped", {
          type: spec.type,
          workItemId: item.id,
          leaseEpoch,
        });
        return;
      }
      if (isCancelAbortError(error)) {
        if (await recheckSkippableAndCancel("skipped_after_error")) return;
        recordExecutionStopped(jobSignal.aborted ? "job_aborted" : "execution_aborted");
        logInfo("agent_work_stale_execution_skipped", {
          type: spec.type,
          workItemId: item.id,
          leaseEpoch,
        });
        return;
      }
      if ((jobSignal as { readonly aborted: boolean }).aborted) {
        await recheckSkippableAndCancel("job_aborted");
        return;
      }
      if (await recheckSkippableAndCancel("skipped_after_error")) return;
      let preflightFailureCount: number | undefined;
      if (
        spec.type === "review" &&
        isAppError(error) &&
        (error.code === "github.preflight_unavailable" ||
          error.code === "github.preflight_exhausted") &&
        leaseEpoch != null
      ) {
        const count = await changeGithubPreflightFailureCount(spec.pool, {
          workItemId: item.id,
          leaseEpoch,
        });
        if (count == null) return;
        preflightFailureCount = count;
        error = new AppError({
          domain: "github",
          kind: count >= maxAttempts(spec.cfg) ? "preflight_exhausted" : "preflight_unavailable",
          message:
            count >= maxAttempts(spec.cfg)
              ? "GitHub installation access check remains unavailable after its retry budget"
              : "GitHub installation access check is unavailable",
          context: { workItemId: item.id, preflightFailureCount: count },
          cause: error,
        });
      }
      const message = errorMessage(error);
      const disposition = retryDispositionFor(error);
      const attemptCount = workClaim?.attemptCount ?? item.attemptCount;
      const budgetRemains =
        preflightFailureCount != null
          ? preflightFailureCount < maxAttempts(spec.cfg) &&
            spec.job.retryCount < spec.job.retryLimit
          : (!workAdmissionAcknowledged || attemptCount < maxAttempts(spec.cfg)) &&
            spec.job.retryCount < spec.job.retryLimit;
      const mayRetry =
        disposition === "transient"
          ? budgetRemains
          : disposition === "deterministic" && attemptCount === 1 && budgetRemains;
      if (mayRetry) {
        await markRetryingOrCancel(error, message, disposition, attemptCount);
        return;
      }

      if (!(await opened.mark.failed(item.id, error))) {
        await recheckSkippableAndCancel("failure_race");
        return;
      }
      await invokeTerminalFailureHook(error);
      await publishOutcomeReaction(GITHUB_REACTION_MINUS_ONE);
      const failure = classifyFailure(error);
      logError(
        "agent_work_failed",
        {
          type: spec.type,
          workItemId: item.id,
          installationId: item.installationId,
          owner: item.owner,
          repo: item.repo,
          pr_number: item.prNumber,
          message: sanitizeLogMessage(message),
          ...(failure.failureDomain === "provider" ? { providerErrorKind: failure.errorKind } : {}),
          retryDisposition: disposition,
          pgBossRetryCount: spec.job.retryCount,
          pgBossRetryLimit: spec.job.retryLimit,
          dbAttemptCount: attemptCount,
          skipAnalyticsException: true,
          ...errorLogFields(error),
          ...classifiedFailureLogFields(failure),
        },
        error,
      );
      await recordCompletion({
        kind: "failure",
        failure: workFailureReasonFromClassified(failure),
      });
    }

    try {
      if ((jobSignal as { readonly aborted: boolean }).aborted) {
        const policyReady = await assignInstallationPolicyForCancel(item, executionSignal);
        await markCancelledAndInvokeHook(item, "job_aborted", seededInstallation, policyReady);
        return;
      }
      if (!(await opened.owns())) {
        recordExecutionStopped("lease_lost");
        logInfo("agent_work_stale_execution_skipped", {
          type: spec.type,
          workItemId: item.id,
          leaseEpoch,
        });
        return;
      }
      const circuit = await getSharedRateLimitCircuit(spec.pool, item.installationId);
      if (circuit && circuit.openUntil.getTime() > Date.now()) {
        const deferSeconds = Math.max(
          1,
          Math.ceil((circuit.openUntil.getTime() - Date.now()) / 1000),
        );
        const deferred = new AppError({
          domain: "github",
          kind: "preflight_unavailable",
          message: "GitHub installation access check deferred by the shared rate-limit circuit",
        });
        if (await opened.mark.retrying(item.id, deferred)) {
          logWarn("agent_work_rate_limit_circuit_deferred", {
            type: spec.type,
            workItemId: item.id,
            executionId,
            installationId: item.installationId,
            owner: item.owner,
            repo: item.repo,
            prNumber: item.prNumber,
            headSha: item.headSha,
            deferSeconds,
            openUntil: circuit.openUntil.toISOString(),
            lastErrorKind: circuit.lastErrorKind,
            ...classifiedFailureLogFields(classifyFailure(deferred)),
          });
          await armLeaseWatchdogHop(spec.boss, {
            queue: spec.prActorLease?.queue ?? queueForWorkType(spec.type),
            data: { workItemId: item.id },
            singletonKey: item.id,
            deferSeconds,
            groupId: installationGroupId(item.installationId),
            workItemId: item.id,
            onSendFailure: "throw",
          });
        }
        return;
      }
      if (spec.type === "review") {
        await assignInstallationPolicy(item, executionSignal);
        const observation = reviewCapabilities?.observation;
        const observedEssentialAccess =
          observation != null &&
          essentialInstallationOperations.every(
            (operation) => observation.availability[operation] !== "unknown",
          );
        if (!seededInstallation) {
          ensureReviewAccess();
          throw new AppError({
            domain: "github",
            kind: "preflight_unavailable",
            message: "GitHub installation authentication could not be prepared",
          });
        }
        if (leaseEpoch != null && observedEssentialAccess) {
          await changeGithubPreflightFailureCount(spec.pool, {
            workItemId: item.id,
            leaseEpoch,
            reset: true,
          });
        }
      } else {
        await assignInstallationPolicy(item, executionSignal);
        seededInstallation ??= await runtime.installationSurface.token(
          spec.cfg,
          item.installationId,
        );
      }
      const execution = await prepareDurableExecution(seededInstallation);
      if (!execution) return;

      logInfo("agent_work_started", {
        type: spec.type,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        leaseEpoch,
        executionId,
        attemptCount: workClaim.attemptCount,
        installationId: item.installationId,
        owner: item.owner,
        repo: item.repo,
        prNumber: item.prNumber,
        headSha: boundHeadSha ?? item.headSha,
      });
      await reconcilePendingIntents(spec.pool, item.id, leaseEpoch);
      if (!(await opened.owns())) {
        recordExecutionStopped("lease_lost");
        logInfo("agent_work_stale_execution_skipped", {
          type: spec.type,
          workItemId: item.id,
          leaseEpoch,
        });
        return;
      }
      if ((jobSignal as { readonly aborted: boolean }).aborted) {
        await recheckSkippableAndCancel("job_aborted");
        return;
      }
      opened.observeCancellation();
      const result = await startWorkTrace(
        {
          executionId,
          workItemId: item.id,
          owner: item.owner,
          repo: item.repo,
          prNumber: item.prNumber,
          headSha: boundHeadSha ?? item.headSha,
          installationId: item.installationId,
          provider: spec.cfg.models.provider,
          model: spec.cfg.models.model,
        },
        () => {
          executionStarted = true;
          return spec.execute(item, execution);
        },
      );
      await completeDurableExecution(result);
    } catch (error) {
      await handleDurableExecutionError(error);
    }
  } finally {
    executionSignal.removeEventListener("abort", onExecutionAbort);
    await opened.release();
  }
}

export type WorkExecution<T extends WorkType> = Pick<
  DurableJobSpec<T>,
  "execute" | "onTerminalFailure" | "onCancelled"
>;

export type WorkExecutionDependencies = {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly installationSurface?: InstallationSurface;
  readonly createSession?: typeof createFeaturePiSession;
};

export function reactionTargetsForWorkItem(item: AgentWorkItem): readonly AckTarget[] {
  const stored = item.payload.ackTargets;
  if (stored != null && stored.length > 0) return stored;

  const targets: AckTarget[] = [{ kind: "pr", prNumber: item.prNumber }];
  switch (item.type) {
    case "ask": {
      const commentId = item.payload.commentId;
      if (item.payload.replyTarget.kind === "inlineReviewThread") {
        targets.push({ kind: "reviewComment", commentId });
      } else {
        targets.push({ kind: "issueComment", commentId });
      }
      break;
    }
    case "review":
    case "description":
    case "verification":
      break;
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
  return targets;
}
