import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import * as v from "valibot";
import type { ReviewCoverage } from "../orchestrator/orchestratorTypes.ts";
import type { ReviewPayload } from "../reviewSchema.ts";
import type {
  PlannedInlineBatch,
  PlannedInlinePlacement,
  PublishedPlannedBatchOutcome,
} from "./reviewPublicationPlan.ts";
import { safeEmitPublishEvent, type AgentEventsContext } from "../../agent/runtime/agentEvents.ts";
import { createFeaturePiSession } from "../../agent/runtime/featureSession.ts";
import {
  createPublishContext,
  deterministicInlineBatchId,
  operationIntentMarker,
  publishOnce,
  reviewDuplicateOperationKey,
  reviewInlineBatchOperationKey,
  reviewVerdictReviewOperationKey,
  type OperationIntentContext,
} from "../../agentWork/publishOnce.ts";
import {
  claimSummaryCommentCreation,
  getProgressCommentOwner,
  getProgressCommentRevision,
  getProgressStubPostedAtMs,
  getSummaryCommentGithubId,
} from "../../agentWork/publishRecordRepository.ts";
import {
  githubReviewEventFromCloseOutcome,
  reviewCheckDetailsUrl,
  type GithubReviewEvent,
  type OwnVerdictOutcome,
} from "../../agentWork/reviewVerdict.ts";
import { prResourceKey } from "../../agentWork/types.ts";
import { fenceForEpoch } from "../../agentWork/writeFence.ts";
import { withSessionLock } from "../../db/sessionLock.ts";
import { AppError, errorLogFields, errorMessage, isAppError } from "../../errors/appError.ts";
import { classifyFailure, classifiedFailureLogFields } from "../../errors/classifiedFailure.ts";
import { logWarn } from "../../evlog.ts";
import {
  isDefinitelyNoAcceptanceReviewError,
  isKnownNoAcceptanceMutationError,
  isSelfPullRequestReviewEventRejection,
} from "../../github/githubErrors.ts";
import type {
  InstallationOperation,
  ReviewCapabilityPolicy,
} from "../../github/installationCapabilities.ts";
import {
  findPublishedThreadBatch,
  type IssueCommentRef,
  type PrReview,
  type PrSurface,
  type PublishedBatch,
} from "../../github/prSurface.ts";
import { decodePublishedBatch } from "../../github/prSurfaceMutation.ts";
import {
  BOUND_POLICY_JUDGE_SYSTEM_PROMPT,
  buildBoundPolicyJudgeUserMessage,
} from "../../prompts/orchestratorPrompt.ts";
import type { CheckoutCoverage } from "../../prWorkspace/repositoryReader.ts";
import type { CachedPrDiffIndex } from "../../prWorkspace/reviewDiffIndex.ts";
import {
  POSTGRES_LOCK_TIMEOUT_MS,
  REVIEW_PUBLISH_TRANSIENT_RETRY_DELAYS_MS,
  SUBMIT_ONLY_MAX_TOOL_ROUNDS,
  type AnyReviewLens,
  type Config,
} from "../../settings/index.ts";
import type { EvidenceLedger } from "../evidenceLedger.ts";
import {
  cappedReaffirmedSeverity,
  duplicateStepApplied,
  executeDuplicateCleanup,
  planDuplicateCleanup,
  planSameIdCleanup,
  type CleanedDuplicate,
  type DuplicateCleanupDeps,
  type DuplicateCleanupPlan,
  type DuplicateCleanupRefusal,
  type ReconcileOutcome,
} from "../findingLifecycle.ts";
import {
  isFindingId,
  parseOwnedFindingMarker,
  threadMutationLock,
  type FindingId,
  type FindingInventory,
} from "../findingMarker.ts";
import {
  prepareFindingsForPublish,
  prepareReviewPayloadForPublish,
  type PlacementIdentity,
} from "../findingPipeline.ts";
import type {
  AcceptedPlacement,
  FindingLedger,
  FindingLedgerDelta,
  FindingSource,
  ReaffirmedFinding,
  SummaryOnlyReason,
} from "../orchestrator/orchestratorTypes.ts";
import {
  publishInlineReviewComments,
  reviewFindingPlacementKey,
  type IdentifiedInlinePlacement,
  type InlinePlacement,
} from "../placement.ts";
import {
  candidatePolicyPairs,
  parseEmbeddedJsonObject,
  ruleConsidersFile,
  type RepoPolicyResult,
  type RepoPolicyRule,
} from "../repoPolicy.ts";
import {
  FINDING_INVENTORY_UNAVAILABLE_NOTE,
  REVIEW_SUMMARY_SENTINEL,
  reviewFindingEntries,
  reviewPayloadFromFindings,
  TERMINAL_REVIEW_DISMISS_MESSAGE,
  type CoverageGapCeiling,
  type ReviewFinding,
  type ReviewPublishContext,
} from "../reviewSchema.ts";
import {
  parseProgressRevisionState,
  renderInlineThreadBody,
  renderReviewPointerLensMarker,
  renderSpecialistReviewBody,
  withProgressRevisionComment,
} from "../run/reviewRender.ts";

function capabilityNotice(policy: ReviewCapabilityPolicy | undefined): string | null {
  if (!policy) return null;
  const unavailable = (operation: InstallationOperation) =>
    policy.access(operation) !== "available";
  const surfaces: string[] = [];
  for (const [name, read, write] of [
    ["Checks", "checksRead", "checksWrite"],
    ["commit statuses", "statusesRead", "statusesWrite"],
  ] as const) {
    const missingRead = unavailable(read);
    const missingWrite = unavailable(write);
    if (missingRead || missingWrite) {
      surfaces.push(
        `${name} ${missingRead && missingWrite ? "read/write" : missingRead ? "read" : "write"}`,
      );
    }
  }
  if (unavailable("actionsRead")) surfaces.push("Actions logs");
  if (unavailable("labelsRead") || unavailable("labelsWrite")) surfaces.push("labels");
  if (unavailable("reactionsWrite")) surfaces.push("reactions");
  if (!surfaces.length) return null;
  return [
    "<details>",
    "<summary>Limited permissions</summary>",
    "",
    "Unavailable for this review:",
    "",
    ...surfaces.map((surface) => `- ${surface}`),
    "",
    "</details>",
  ].join("\n");
}

export type SummaryCommentCoordination = {
  pool: Pool;
  workItemId: string;
  resourceKey: string;
  leaseEpoch?: number | null;
};

export type RecordPublishStepFn = (
  step: "inline_review" | "summary_comment" | "labels",
  detail?: { githubId?: string | number; meta?: Record<string, unknown> },
) => Promise<void>;

export type RecordPublishStepWithCoordination = RecordPublishStepFn & {
  summaryCommentCoordination?: SummaryCommentCoordination;
};

export function attachSummaryCommentCoordination(
  recordPublishStep: RecordPublishStepFn,
  coordination: SummaryCommentCoordination,
): RecordPublishStepWithCoordination {
  return Object.assign(recordPublishStep, { summaryCommentCoordination: coordination });
}

async function resolveKnownSummaryCommentRef(
  prSurface: PrSurface,
  sentinel: string,
  hintCommentId: number | null | undefined,
): Promise<{ id: number; url: string } | null> {
  const resolved = await prSurface.resolveProgressComment(sentinel, hintCommentId);
  return resolved ? { id: resolved.id, url: resolved.url } : null;
}

type ProgressCommentRevision = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
type TickRevision = Exclude<ProgressCommentRevision, 7>;

type SummaryCommentUpsertResult = {
  readonly id: number;
  readonly updated: boolean;
  readonly skipped?: true;
};

type SummaryCommentUpsertParams = {
  pool: Pool | PoolClient;
  workItemId?: string;
  leaseEpoch?: number | null;
  resourceKey: string;
  reviewLens: AnyReviewLens;
  prSurface: PrSurface;
  body: string;
  sentinel: string;
  hintCommentId?: number | null;
  knownExisting?: IssueCommentRef | null;
  alreadyScanned?: boolean;
  progressRevision?: ProgressCommentRevision;
  ciHeadSha?: string;
  ciVersion?: number;
  shouldPublish?: (client: Pool | PoolClient) => Promise<boolean>;
};

type RevisionedUpsertParams = Omit<SummaryCommentUpsertParams, "pool" | "progressRevision"> & {
  readonly pool: Pool;
  readonly progressRevision: ProgressCommentRevision;
};

async function upsertSummaryCommentWithoutRevision(
  params: SummaryCommentUpsertParams,
): Promise<SummaryCommentUpsertResult> {
  const { pool, workItemId, resourceKey, reviewLens, prSurface, body, sentinel } = params;

  if (params.knownExisting != null) {
    return prSurface.upsertProgressComment(body, sentinel, {
      id: params.knownExisting.id,
      url: params.knownExisting.url,
    });
  }

  const storedId = await getSummaryCommentGithubId(pool, resourceKey, reviewLens);
  const hintId = params.hintCommentId ?? storedId ?? null;
  const knownFromStored =
    params.alreadyScanned || hintId == null
      ? null
      : await resolveKnownSummaryCommentRef(prSurface, sentinel, hintId);
  if (knownFromStored) return prSurface.upsertProgressComment(body, sentinel, knownFromStored);

  if (workItemId == null) {
    const scanned = params.alreadyScanned ? null : await prSurface.findProgressComment(sentinel);
    return prSurface.upsertProgressComment(body, sentinel, scanned);
  }

  const claimWon =
    params.leaseEpoch == null
      ? await claimSummaryCommentCreation(pool, workItemId, resourceKey, reviewLens)
      : await claimSummaryCommentCreation(
          pool,
          workItemId,
          resourceKey,
          reviewLens,
          params.leaseEpoch,
        );
  if (claimWon) {
    const scanned = params.alreadyScanned ? null : await prSurface.findProgressComment(sentinel);
    return prSurface.upsertProgressComment(body, sentinel, scanned);
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      const delay =
        REVIEW_PUBLISH_TRANSIENT_RETRY_DELAYS_MS[attempt - 1] ??
        REVIEW_PUBLISH_TRANSIENT_RETRY_DELAYS_MS.at(-1) ??
        0;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
    const polledId = await getSummaryCommentGithubId(pool, resourceKey, reviewLens);
    if (polledId == null) continue;
    const knownFromPoll = await resolveKnownSummaryCommentRef(prSurface, sentinel, polledId);
    if (knownFromPoll) return prSurface.upsertProgressComment(body, sentinel, knownFromPoll);
  }

  const scanned = await prSurface.findProgressComment(sentinel);
  return prSurface.upsertProgressComment(body, sentinel, scanned);
}

type PreparedRevisionUpsert =
  | { readonly kind: "skipped"; readonly result: SummaryCommentUpsertResult }
  | {
      readonly kind: "write";
      readonly body: string;
      readonly hintCommentId?: number | null;
      readonly stubPostedAtMs: number | null;
    };

function skippedRevisionResult(
  currentComment: IssueCommentRef | null,
  hintCommentId?: number | null,
): SummaryCommentUpsertResult {
  if (currentComment) return { id: currentComment.id, updated: false, skipped: true };
  if (hintCommentId != null) return { id: hintCommentId, updated: false, skipped: true };
  return { id: 0, updated: false, skipped: true };
}

async function prepareSummaryCommentAtRevision(
  params: Omit<SummaryCommentUpsertParams, "pool" | "progressRevision"> & {
    readonly progressRevision: ProgressCommentRevision;
    readonly currentComment: IssueCommentRef | null;
  },
  client: Pool | PoolClient,
): Promise<PreparedRevisionUpsert> {
  const progressOwner = await getProgressCommentOwner(
    client,
    params.resourceKey,
    params.reviewLens,
  );
  const storedRevision = await getProgressCommentRevision(
    client,
    params.resourceKey,
    params.reviewLens,
  );
  const currentComment = params.currentComment;
  const bodyRevision = currentComment
    ? parseProgressRevisionState(currentComment.body ?? "")
    : null;
  if (params.shouldPublish && !(await params.shouldPublish(client))) {
    return {
      kind: "skipped",
      result: skippedRevisionResult(currentComment, params.hintCommentId),
    };
  }
  if (
    progressOwner != null &&
    params.workItemId != null &&
    progressOwner.workItemId !== params.workItemId
  ) {
    if (params.progressRevision > 0 || (currentComment == null && params.hintCommentId == null)) {
      logWarn("review_progress_skipped_foreign_owner", {
        resourceKey: params.resourceKey,
        reviewLens: params.reviewLens,
        workItemId: params.workItemId,
        ownerWorkItemId: progressOwner.workItemId,
        progressGeneration: progressOwner.generation,
        progressRevision: params.progressRevision,
      });
    }
    return {
      kind: "skipped",
      result: skippedRevisionResult(currentComment, params.hintCommentId),
    };
  }
  const storedRevisionForRun =
    storedRevision != null && storedRevision.workItemId === params.workItemId
      ? storedRevision.revision
      : -1;
  const bodyRevisionForRun =
    bodyRevision != null && bodyRevision.workItemId === params.workItemId
      ? bodyRevision.revision
      : -1;
  if (currentComment && bodyRevisionForRun >= params.progressRevision) {
    return { kind: "skipped", result: { id: currentComment.id, updated: false, skipped: true } };
  }
  if (storedRevisionForRun > params.progressRevision) {
    return {
      kind: "skipped",
      result: skippedRevisionResult(currentComment, params.hintCommentId),
    };
  }

  const stubPostedAtMs =
    params.workItemId != null && params.progressRevision === 0
      ? Date.now()
      : params.workItemId != null
        ? await getProgressStubPostedAtMs(client, params.resourceKey, params.reviewLens)
        : null;

  if (params.workItemId != null) {
    await createPublishContext(client, {
      workItemId: params.workItemId,
      resourceKey: params.resourceKey,
      reviewLens: params.reviewLens,
      step: "progress_comment",
      leaseEpoch: params.leaseEpoch ?? null,
      detail: {
        progressRevision: params.progressRevision,
        ...(stubPostedAtMs != null ? { stubPostedAtMs } : {}),
        ...(params.ciHeadSha != null
          ? { headSha: params.ciHeadSha, version: params.ciVersion ?? 0 }
          : {}),
      },
    }).record();
  }

  return {
    kind: "write",
    body: withProgressRevisionComment(params.body, params.progressRevision, params.workItemId),
    hintCommentId: currentComment?.id ?? params.hintCommentId,
    stubPostedAtMs,
  };
}

async function upsertSummaryCommentAtRevision(
  params: RevisionedUpsertParams,
): Promise<SummaryCommentUpsertResult> {
  const progressRevision = params.progressRevision;
  return withSessionLock(
    params.pool,
    { kind: "progress", resourceKey: params.resourceKey, reviewLens: params.reviewLens },
    {
      mode: "wait",
      deadline: performance.now() + POSTGRES_LOCK_TIMEOUT_MS,
      capacityError: (poolMax) =>
        Object.assign(
          new AppError({
            domain: "review",
            kind: "progress_lock_capacity",
            message: "Progress publication needs a pool with at least two connections",
            context: { poolMax },
          }),
          { mutationAccepted: false },
        ),
      timeoutError: Object.assign(
        new AppError({
          domain: "review",
          kind: "progress_lock_timeout",
          message: "Progress publication lock acquisition timed out",
          context: { timeoutMs: POSTGRES_LOCK_TIMEOUT_MS },
        }),
        { mutationAccepted: false },
      ),
      onAcquireError: (error) => {
        throw Object.assign(
          error instanceof AppError
            ? error
            : new AppError({
                domain: "review",
                kind: "progress_lock_failed",
                message: "Progress publication lock acquisition failed",
                cause: error,
              }),
          { mutationAccepted: false },
        );
      },
      onUnlockError: (error) => {
        logWarn("review_progress_unlock_failed", {
          resourceKey: params.resourceKey,
          reviewLens: params.reviewLens,
          message: errorMessage(error),
        });
      },
    },
    async () => {
      const currentComment = await params.prSurface.findProgressComment(params.sentinel);
      const prepared = await prepareSummaryCommentAtRevision(
        { ...params, progressRevision, currentComment },
        params.pool,
      );
      if (prepared.kind === "skipped") return prepared.result;
      const result = await upsertSummaryCommentWithoutRevision({
        ...params,
        pool: params.pool,
        body: prepared.body,
        hintCommentId: prepared.hintCommentId,
        knownExisting: currentComment,
        alreadyScanned: true,
      });
      if (params.workItemId != null) {
        await createPublishContext(params.pool, {
          workItemId: params.workItemId,
          resourceKey: params.resourceKey,
          reviewLens: params.reviewLens,
          step: "progress_comment",
          githubId: result.id,
          leaseEpoch: params.leaseEpoch ?? null,
          detail: {
            progressRevision: params.progressRevision,
            updated: result.updated,
            ...(prepared.stubPostedAtMs != null ? { stubPostedAtMs: prepared.stubPostedAtMs } : {}),
            ...(params.ciHeadSha != null
              ? { headSha: params.ciHeadSha, version: params.ciVersion ?? 0 }
              : {}),
          },
        }).record();
      }
      return result;
    },
  );
}

export type ReviewSummaryCommentDeps = {
  readonly prSurface: PrSurface;
  readonly reviewLens: AnyReviewLens;
  readonly coordination?: {
    readonly pool: Pool;
    readonly resourceKey: string;
    readonly workItemId?: string;
    readonly leaseEpoch?: number | null;
  };
};

type ReviewSummaryCommentWrite = {
  readonly body: string;
  readonly hintCommentId?: number | null;
  readonly ciHeadSha?: string;
  readonly ciVersion?: number;
  readonly knownExisting?: IssueCommentRef | null;
};

export type ReviewSummaryCommentTick = ReviewSummaryCommentWrite & {
  readonly progressRevision: TickRevision;
  readonly shouldPublish?: (client: Pool | PoolClient) => Promise<boolean>;
};

export function createReviewSummaryComment(deps: ReviewSummaryCommentDeps) {
  const write = (
    params: ReviewSummaryCommentWrite & {
      readonly shouldPublish?: ReviewSummaryCommentTick["shouldPublish"];
    },
    progressRevision: ProgressCommentRevision,
  ): Promise<SummaryCommentUpsertResult> => {
    const { coordination } = deps;
    const notice = capabilityNotice(deps.prSurface.capabilities);
    const body = notice == null ? params.body : `${params.body}\n\n${notice}`;
    if (coordination == null) {
      return deps.prSurface.upsertProgressComment(
        body,
        REVIEW_SUMMARY_SENTINEL,
        params.knownExisting ?? null,
      );
    }
    return upsertSummaryCommentAtRevision({
      pool: coordination.pool,
      resourceKey: coordination.resourceKey,
      workItemId: coordination.workItemId,
      leaseEpoch: coordination.leaseEpoch,
      reviewLens: deps.reviewLens,
      prSurface: deps.prSurface,
      body,
      sentinel: REVIEW_SUMMARY_SENTINEL,
      hintCommentId: params.hintCommentId,
      progressRevision,
      ciHeadSha: params.ciHeadSha,
      ciVersion: params.ciVersion,
      shouldPublish: params.shouldPublish,
    });
  };
  return {
    tick: (params: ReviewSummaryCommentTick) => write(params, params.progressRevision),
    conclude: (params: ReviewSummaryCommentWrite) => write(params, 7),
  };
}

export type DeclaredDuplicate =
  | {
      readonly kind: "accepted";
      readonly canonicalId: FindingId;
      readonly resolves: readonly FindingId[];
      readonly linksOnly: readonly FindingId[];
    }
  | { readonly kind: "refused"; readonly reason: DuplicateCleanupRefusal };

export type ReviewDuplicateCleanup = {
  readonly declare: (ids: readonly FindingId[]) => DeclaredDuplicate;
  readonly declaredGroups: () => readonly (readonly FindingId[])[];
  readonly clean: (session: ReviewPublishSession) => Promise<readonly CleanedDuplicate[]>;
};

function planIds(plan: DuplicateCleanupPlan): FindingId[] {
  return [plan.canonical.id, ...plan.duplicates.map((entry) => entry.finding.id)];
}

function cleanupDeps(session: ReviewPublishSession): DuplicateCleanupDeps {
  const { prSurface, ctx, operationIntent } = session;
  const botUserId = session.botUserId ?? 0;
  const surface = {
    prNumber: ctx.prNumber,
    getReviewThread: (threadNodeId: string) => prSurface.getReviewThread(threadNodeId),
    replyAt: (target: Parameters<DuplicateCleanupDeps["surface"]["replyAt"]>[0], body: string) =>
      prSurface.replyAt(target, body),
    resolveInlineReviewThread: (threadNodeId: string) =>
      prSurface.resolveInlineReviewThread(threadNodeId),
  };
  return {
    surface,
    botUserId,
    withThreadLock: threadMutationLock(
      session.pool ?? session.verdict?.pool,
      operationIntent?.resourceKey ?? prResourceKey(ctx.owner, ctx.repo, ctx.prNumber),
    ),
    publishStep: async (step, mutate) => {
      if (operationIntent == null) return mutate();
      await publishOnce<void>({
        fence: fenceForEpoch(operationIntent.leaseEpoch),
        client: operationIntent.client,
        workItemId: operationIntent.workItemId,
        leaseEpoch: operationIntent.leaseEpoch,
        operationKey: reviewDuplicateOperationKey(step),
        mutationKind: `github.review_${step.kind}`,
        allowsUndefinedResult: true,
        detail: {
          resourceKey: operationIntent.resourceKey,
          reviewLens: session.mode,
          duplicateId: step.duplicateId,
          canonicalId: step.canonicalId,
          threadId: step.threadId,
        },
        recover: async () =>
          (await duplicateStepApplied(surface, step, botUserId))
            ? { kind: "reconciled" as const, value: undefined }
            : { kind: "absent" as const },
        mutate,
      });
    },
  };
}

async function runCleanup(
  session: ReviewPublishSession,
  plans: readonly DuplicateCleanupPlan[],
): Promise<readonly CleanedDuplicate[]> {
  if (plans.length === 0) return [];
  const warn = (fields: Record<string, unknown>, error: unknown) => {
    logWarn("review_duplicate_cleanup_failed", {
      owner: session.ctx.owner,
      repo: session.ctx.repo,
      pr: session.ctx.prNumber,
      ...fields,
      message: errorMessage(error),
    });
  };
  try {
    if ((await session.stopReason()) != null) return [];
  } catch (error) {
    warn({}, error);
    return [];
  }
  const deps = cleanupDeps(session);
  const cleaned: CleanedDuplicate[] = [];
  for (const plan of plans) {
    for (const entry of plan.duplicates) {
      try {
        const outcomes = await executeDuplicateCleanup({ ...plan, duplicates: [entry] }, deps);
        for (const outcome of outcomes) {
          if (outcome.outcome === "skipped") continue;
          cleaned.push({
            id: outcome.duplicateId,
            canonicalId: outcome.canonicalId,
            canonicalUrl: outcome.canonicalUrl,
            resolved: outcome.outcome === "resolved",
            ...(entry.finding.threadId == null ? {} : { threadId: entry.finding.threadId }),
          });
        }
      } catch (error) {
        warn({ duplicateId: entry.finding.id, canonicalId: plan.canonical.id }, error);
      }
    }
  }
  return cleaned;
}

export function createReviewDuplicateCleanup(inventory: FindingInventory): ReviewDuplicateCleanup {
  let accepted: readonly DuplicateCleanupPlan[] = [];
  let cleaned: Promise<readonly CleanedDuplicate[]> | null = null;
  return {
    declare: (ids) => {
      const declared = new Set(ids);
      const overlapping = accepted.filter((plan) => planIds(plan).some((id) => declared.has(id)));
      const plan = planDuplicateCleanup(
        [...new Set([...ids, ...overlapping.flatMap(planIds)])],
        inventory,
      );
      if ("refused" in plan) return { kind: "refused", reason: plan.refused };
      accepted = [...accepted.filter((existing) => !overlapping.includes(existing)), plan];
      return {
        kind: "accepted",
        canonicalId: plan.canonical.id,
        resolves: plan.duplicates.filter((entry) => entry.resolve).map((entry) => entry.finding.id),
        linksOnly: plan.duplicates
          .filter((entry) => !entry.resolve)
          .map((entry) => entry.finding.id),
      };
    },
    declaredGroups: () => accepted.map(planIds),
    clean: (session) => {
      cleaned ??= runCleanup(session, [...accepted, ...planSameIdCleanup(inventory)]);
      return cleaned;
    },
  };
}

export type PublishStopReason = "superseded" | "stale_head";

export type ReviewPublishConfig = Pick<Config, "models" | "features" | "agentEvents" | "review">;

type VerdictTarget = {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly leaseEpoch: number | null | undefined;
};

export type ReviewPublishSession = {
  readonly cfg: ReviewPublishConfig;
  readonly ctx: ReviewPublishContext;
  readonly mode: AnyReviewLens;
  readonly prSurface: PrSurface;
  readonly findingInventory: FindingInventory;
  readonly botUserId?: number;
  readonly duplicateCleanup: ReviewDuplicateCleanup;
  readonly cachedDiffIndex?: CachedPrDiffIndex;
  readonly shouldLinkToSummary?: boolean;
  readonly progressCommentIdHint?: number | null;
  readonly recordPublishStep?: RecordPublishStepWithCoordination;
  readonly agentEvents?: AgentEventsContext;
  readonly workItemId?: string;
  readonly operationIntent?: OperationIntentContext;
  readonly pool?: Pool;
  readonly installationId?: number;
  readonly boss?: PgBoss;
  readonly verdict?: VerdictTarget;
  readonly resolveProgressCommentUrl: () => Promise<string | undefined>;
  readonly stopReason: () => Promise<PublishStopReason | undefined>;
  readonly policyAlert?: string;
  readonly saveSummaryArtifact?: (input: {
    readonly payload: ReviewPayload;
    readonly ledger: FindingLedger;
    readonly coverage: Exclude<ReviewCoverage, { readonly kind: "none" }>;
    readonly policyAlert?: string;
    readonly declaredDuplicateGroups?: readonly (readonly FindingId[])[];
    readonly startedAtMs?: number;
  }) => Promise<void>;
};

export type ReviewPublishSessionInput = {
  readonly cfg: ReviewPublishConfig;
  readonly ctx: ReviewPublishContext;
  readonly prSurface: PrSurface;
  readonly findingInventory: FindingInventory;
  readonly botUserId?: number;
  readonly mode?: AnyReviewLens;
  readonly cachedDiffIndex?: CachedPrDiffIndex;
  readonly shouldLinkToSummary?: boolean;
  readonly progressCommentIdHint?: number | null;
  readonly recordPublishStep?: RecordPublishStepWithCoordination;
  readonly agentEvents?: AgentEventsContext;
  readonly workItemId?: string;
  readonly operationIntent?: OperationIntentContext;
  readonly pool?: Pool;
  readonly installationId?: number;
  readonly boss?: PgBoss;
  readonly verdictWorkItemId?: string;
  readonly verdictResourceKey?: string;
  readonly verdictLeaseEpoch?: number | null;
  readonly resolveProgressCommentUrl?: () => Promise<string | undefined>;
  readonly shouldAbortPublish?: () => Promise<boolean>;
  readonly publishAbortState?: { readonly staleHead?: boolean };
  readonly policyAlert?: string;
  readonly saveSummaryArtifact?: ReviewPublishSession["saveSummaryArtifact"];
};

export function createReviewPublishSession(input: ReviewPublishSessionInput): ReviewPublishSession {
  const coordination = input.recordPublishStep?.summaryCommentCoordination;
  const verdictPool = input.pool ?? coordination?.pool;
  const verdictWorkItemId = input.verdictWorkItemId ?? coordination?.workItemId;
  const verdictResourceKey = input.verdictResourceKey ?? coordination?.resourceKey;
  return {
    cfg: input.cfg,
    ctx: input.ctx,
    mode: input.mode ?? "review",
    prSurface: input.prSurface,
    findingInventory: input.findingInventory,
    ...(input.botUserId != null ? { botUserId: input.botUserId } : {}),
    duplicateCleanup: createReviewDuplicateCleanup(input.findingInventory),
    cachedDiffIndex: input.cachedDiffIndex,
    shouldLinkToSummary: input.shouldLinkToSummary,
    progressCommentIdHint: input.progressCommentIdHint,
    recordPublishStep: input.recordPublishStep,
    agentEvents: input.agentEvents,
    workItemId: input.workItemId,
    operationIntent: input.operationIntent,
    pool: input.pool,
    installationId: input.installationId,
    boss: input.boss,
    verdict:
      verdictPool != null && verdictWorkItemId != null && verdictResourceKey != null
        ? {
            pool: verdictPool,
            workItemId: verdictWorkItemId,
            resourceKey: verdictResourceKey,
            leaseEpoch: coordination != null ? coordination.leaseEpoch : input.verdictLeaseEpoch,
          }
        : undefined,
    resolveProgressCommentUrl: input.resolveProgressCommentUrl ?? (async () => undefined),
    policyAlert: input.policyAlert,
    ...(input.saveSummaryArtifact === undefined
      ? {}
      : { saveSummaryArtifact: input.saveSummaryArtifact }),
    stopReason: async () => {
      if (!((await input.shouldAbortPublish?.()) ?? false)) return undefined;
      return input.publishAbortState?.staleHead === true ? "stale_head" : "superseded";
    },
  };
}

const BOUND_POLICY_JUDGE_TIMEOUT_MS = 20_000;
const BOUND_POLICY_SNIPPET_MAX_CHARS = 1_500;
const yesIdsSchema = v.object({ yes: v.array(v.string()) });

export type BoundPolicyJudgePair = {
  readonly id: string;
  readonly relativePath: string;
  readonly body: string;
  readonly file: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly title: string;
  readonly detail: string;
  readonly severity: ReviewFinding["severity"];
  readonly snippet?: string;
};

export type BoundPolicyJudge = (
  pairs: readonly BoundPolicyJudgePair[],
) => Promise<readonly string[]>;

export type NumberedPolicyPair = {
  readonly id: string;
  readonly finding: ReviewFinding;
  readonly rule: RepoPolicyRule;
};

function tryParseBoundPolicyYesIds(
  text: string,
  askedIds: ReadonlySet<string>,
): readonly string[] | null {
  try {
    const value = parseEmbeddedJsonObject(text);
    if (value === undefined) return null;
    const parsed = v.safeParse(yesIdsSchema, value);
    if (!parsed.success) return null;
    return parsed.output.yes.filter((id) => askedIds.has(id));
  } catch {
    return null;
  }
}

export function parseBoundPolicyYesIds(
  text: string,
  askedIds: ReadonlySet<string>,
): readonly string[] {
  return tryParseBoundPolicyYesIds(text, askedIds) ?? [];
}

export function numberCandidatePairs(
  pairs: readonly { readonly finding: ReviewFinding; readonly rule: RepoPolicyRule }[],
): readonly NumberedPolicyPair[] {
  return pairs.map((pair, index) => ({ id: `p${index}`, finding: pair.finding, rule: pair.rule }));
}

export async function citedSnippetForFinding(params: {
  readonly finding: ReviewFinding;
  readonly evidenceLedger?: EvidenceLedger;
  readonly isPathInCheckout?: (path: string) => boolean;
  readonly readCheckoutFile?: (path: string) => Promise<string | undefined>;
}): Promise<string | undefined> {
  const { finding } = params;
  if (!params.evidenceLedger?.covers(finding.file, finding.startLine, finding.endLine)) {
    return undefined;
  }
  if (params.isPathInCheckout != null && !params.isPathInCheckout(finding.file)) return undefined;
  if (params.readCheckoutFile == null) return undefined;
  const text = await params.readCheckoutFile(finding.file);
  if (text == null || text.length === 0) return undefined;
  const slice = text
    .split(/\r?\n/)
    .slice(finding.startLine - 1, finding.endLine)
    .join("\n")
    .trim();
  return slice ? slice.slice(0, BOUND_POLICY_SNIPPET_MAX_CHARS) : undefined;
}

export function buildBoundPolicyJudgePairs(
  numbered: readonly NumberedPolicyPair[],
  snippets: ReadonlyMap<string, string | undefined>,
): readonly BoundPolicyJudgePair[] {
  return numbered.map((pair) => ({
    id: pair.id,
    relativePath: pair.rule.relativePath,
    body: pair.rule.body,
    file: pair.finding.file,
    startLine: pair.finding.startLine,
    endLine: pair.finding.endLine,
    title: pair.finding.title,
    detail: pair.finding.detail,
    severity: pair.finding.severity,
    snippet: snippets.get(pair.id),
  }));
}

export function attachJudgedBoundPaths(params: {
  readonly pairs: readonly NumberedPolicyPair[];
  readonly yesIds: readonly string[];
}): ReadonlyMap<string, readonly string[]> {
  const asked = new Map(params.pairs.map((pair) => [pair.id, pair]));
  const yes = new Set(params.yesIds.filter((id) => asked.has(id)));
  const byFinding = new Map<string, string[]>();
  for (const pair of params.pairs) {
    if (!yes.has(pair.id)) continue;
    if (!ruleConsidersFile(pair.rule, pair.finding.file)) continue;
    const key = reviewFindingPlacementKey(pair.finding);
    const paths = byFinding.get(key) ?? [];
    if (!paths.includes(pair.rule.relativePath)) paths.push(pair.rule.relativePath);
    byFinding.set(key, paths);
  }
  return byFinding;
}

export type ResolvedBoundPolicyFooters = {
  readonly ok: boolean;
  readonly boundByKey: ReadonlyMap<string, readonly string[]>;
};

export async function resolveBoundPolicyFootersWithStatus(params: {
  readonly policy: RepoPolicyResult;
  readonly findings: readonly ReviewFinding[];
  readonly judge?: BoundPolicyJudge;
  readonly evidenceLedger?: EvidenceLedger;
  readonly isPathInCheckout?: (path: string) => boolean;
  readonly readCheckoutFile?: (path: string) => Promise<string | undefined>;
}): Promise<ResolvedBoundPolicyFooters> {
  const numbered = numberCandidatePairs(
    candidatePolicyPairs({ policy: params.policy, findings: params.findings }),
  );
  if (numbered.length === 0) return { ok: true, boundByKey: new Map() };
  if (params.judge == null) return { ok: false, boundByKey: new Map() };

  const snippetEntries = await Promise.all(
    numbered.map(async (pair) => {
      const snippet = await citedSnippetForFinding({
        finding: pair.finding,
        evidenceLedger: params.evidenceLedger,
        isPathInCheckout: params.isPathInCheckout,
        readCheckoutFile: params.readCheckoutFile,
      });
      return [pair.id, snippet] as const;
    }),
  );
  const judgePairs = buildBoundPolicyJudgePairs(numbered, new Map(snippetEntries));
  let yesIds: readonly string[] = [];
  try {
    yesIds = await params.judge(judgePairs);
  } catch (error) {
    logWarn("bound_policy_judge_failed", {
      ...errorLogFields(error),
      ...classifiedFailureLogFields(classifyFailure(error, { phase: "ci_summary" })),
    });
    return { ok: false, boundByKey: new Map() };
  }
  return { ok: true, boundByKey: attachJudgedBoundPaths({ pairs: numbered, yesIds }) };
}

export async function resolveBoundPolicyFooters(params: {
  readonly policy: RepoPolicyResult;
  readonly findings: readonly ReviewFinding[];
  readonly judge?: BoundPolicyJudge;
  readonly evidenceLedger?: EvidenceLedger;
  readonly isPathInCheckout?: (path: string) => boolean;
  readonly readCheckoutFile?: (path: string) => Promise<string | undefined>;
}): Promise<ReadonlyMap<string, readonly string[]>> {
  return (await resolveBoundPolicyFootersWithStatus(params)).boundByKey;
}

export function createBoundPolicyJudge(cfg: Config): BoundPolicyJudge {
  return async (pairs) => {
    if (pairs.length === 0) return [];
    const askedIds = new Set(pairs.map((pair) => pair.id));
    const session = await createFeaturePiSession({
      role: "ci_summary",
      traceRole: "judge",
      cfg,
      systemPrompt: BOUND_POLICY_JUDGE_SYSTEM_PROMPT,
      tools: [],
      executors: {},
    });
    try {
      const turn = await session.send(buildBoundPolicyJudgeUserMessage(pairs), {
        maxToolRounds: SUBMIT_ONLY_MAX_TOOL_ROUNDS,
        phase: "ci_summary",
        checkpointId: "bound_policy:judge",
        deadlineMs: BOUND_POLICY_JUDGE_TIMEOUT_MS,
        wallClockTimeoutMs: BOUND_POLICY_JUDGE_TIMEOUT_MS,
      });
      const parsed = tryParseBoundPolicyYesIds(turn.text, askedIds);
      if (parsed == null) {
        throw new Error("unparsable bound policy judge reply");
      }
      return parsed;
    } finally {
      await session.dispose();
    }
  };
}

function formatVerdictReason(event: GithubReviewEvent, blockingCount: number | undefined): string {
  if (event === "APPROVE") return "No blocking findings remain.";
  if (event === "COMMENT") return "Review coverage was incomplete, so PR Agent did not approve.";
  if (blockingCount == null || blockingCount < 1) return "Blocking findings still need attention.";
  return blockingCount === 1
    ? "1 blocking finding needs attention."
    : `${blockingCount} blocking findings need attention.`;
}

type SubmittedTerminalReview = {
  readonly event: GithubReviewEvent;
  readonly batch: PublishedBatch;
};

async function submitTerminalReview(params: {
  readonly prSurface: PrSurface;
  readonly event: GithubReviewEvent;
  readonly body: string;
  readonly headSha: string;
}): Promise<SubmittedTerminalReview> {
  try {
    const batch = await params.prSurface.publishThreadBatch({
      body: params.body,
      event: params.event,
      commitId: params.headSha,
    });
    return { event: params.event, batch };
  } catch (error) {
    if (
      (params.event === "APPROVE" || params.event === "REQUEST_CHANGES") &&
      isSelfPullRequestReviewEventRejection(error)
    ) {
      const batch = await params.prSurface.publishThreadBatch({
        body: params.body,
        event: "COMMENT",
        commitId: params.headSha,
      });
      return { event: "COMMENT", batch };
    }
    throw error;
  }
}

const STALE_APPROVE_DISMISS_MESSAGE =
  "Dismissed stale approval because the pull request head moved during review submission.";

async function verifyPostApproveHeadOrDismiss(params: {
  readonly prSurface: PrSurface;
  readonly expectedHeadSha: string;
  readonly reviewId: number;
}): Promise<void> {
  const liveHeadSha = await params.prSurface.getHeadSha();
  if (liveHeadSha === params.expectedHeadSha) return;
  let dismissError: unknown;
  try {
    await params.prSurface.dismissPullRequestReview({
      reviewId: params.reviewId,
      message: STALE_APPROVE_DISMISS_MESSAGE,
    });
  } catch (error) {
    dismissError = error;
  }
  throw new AppError({
    domain: "github",
    kind: "head_sha_mismatch",
    message: `Pull request head moved from ${params.expectedHeadSha} to ${liveHeadSha} during APPROVE submission; dismissed stale review ${params.reviewId}.`,
    context: {
      expectedHeadSha: params.expectedHeadSha,
      liveHeadSha,
      reviewId: params.reviewId,
    },
    ...(dismissError != null ? { cause: dismissError } : {}),
  });
}

async function dismissStandingVerdicts(
  prSurface: PrSurface,
  existingReviews?: readonly PrReview[],
  botUserId?: number,
) {
  const [botLogin, reviews] =
    existingReviews != null
      ? [botUserId != null ? "" : await prSurface.getBotLogin(), existingReviews]
      : await Promise.all([
          botUserId != null ? Promise.resolve("") : prSurface.getBotLogin(),
          prSurface.listPullRequestReviews(),
        ]);
  const targets = reviews.filter((review) => {
    if (review.state !== "CHANGES_REQUESTED" && review.state !== "APPROVED") return false;
    if (botUserId != null && botUserId > 0) return review.userId === botUserId;
    return review.authorLogin === botLogin;
  });
  if (targets.length === 0) return;
  const settled = await Promise.allSettled(
    targets.map((review) =>
      prSurface.dismissPullRequestReview({
        reviewId: review.id,
        message: TERMINAL_REVIEW_DISMISS_MESSAGE,
      }),
    ),
  );
  for (const outcome of settled) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
}

export async function publishCloseOutcomeReview(params: {
  readonly prSurface: PrSurface;
  readonly outcome: OwnVerdictOutcome;
  readonly headSha: string;
  readonly summaryCommentId?: number | null;
  readonly workItemId?: string;
  readonly pool?: Pool | PoolClient;
  readonly leaseEpoch?: number | null;
  readonly botUserId?: number;
}) {
  const event = githubReviewEventFromCloseOutcome(params.outcome);
  if (event == null) return;
  const { prSurface, outcome } = params;
  await publishReviewVerdictEvent({
    ...params,
    event,
    blockingCount: outcome.kind === "published" ? outcome.blockingCount : undefined,
    reason:
      outcome.kind === "published" && outcome.conclusion === "neutral"
        ? `${FINDING_INVENTORY_UNAVAILABLE_NOTE} PR Agent did not approve.`
        : undefined,
    summaryUrl: reviewCheckDetailsUrl(
      prSurface.owner,
      prSurface.repo,
      prSurface.prNumber,
      params.summaryCommentId,
    ),
  });
}

export async function publishReviewVerdictEvent(params: {
  readonly prSurface: PrSurface;
  readonly event: GithubReviewEvent;
  readonly headSha: string;
  readonly workItemId?: string;
  readonly pool?: Pool | PoolClient;
  readonly leaseEpoch?: number | null;
  readonly operationKey?: string;
  readonly blockingCount?: number;
  readonly reason?: string;
  readonly summaryUrl?: string;
  readonly botUserId?: number;
}) {
  const { event, summaryUrl } = params;
  const reason = params.reason ?? formatVerdictReason(event, params.blockingCount);
  const body = summaryUrl == null ? reason : `${reason} [View review summary](${summaryUrl})`;
  if (params.pool == null || params.workItemId == null) {
    const submitted = await submitTerminalReview({
      prSurface: params.prSurface,
      event,
      body,
      headSha: params.headSha,
    });
    if (submitted.event === "APPROVE") {
      await verifyPostApproveHeadOrDismiss({
        prSurface: params.prSurface,
        expectedHeadSha: params.headSha,
        reviewId: submitted.batch.reviewId,
      });
    }
    if (submitted.event === "COMMENT") {
      await dismissStandingVerdicts(params.prSurface, undefined, params.botUserId);
    }
    return;
  }
  const operationKey = params.operationKey ?? reviewVerdictReviewOperationKey(params.workItemId);
  const operationMarker = operationIntentMarker(operationKey, params.workItemId);
  const submittedRef: { event: GithubReviewEvent | null } = { event: null };
  const published = await publishOnce({
    decodeResult: decodePublishedBatch,
    fence: fenceForEpoch(params.leaseEpoch),
    client: params.pool,
    workItemId: params.workItemId,
    operationKey,
    mutationKind: "github.review_verdict",
    leaseEpoch: params.leaseEpoch,
    detail: { commitId: params.headSha, operationMarker },
    recover: async () => {
      const found = await findPublishedThreadBatch(
        params.prSurface,
        operationMarker,
        params.headSha,
      );
      return found == null
        ? { kind: "absent" as const }
        : { kind: "reconciled" as const, value: found };
    },
    isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
    mutate: async () => {
      const submitted = await submitTerminalReview({
        prSurface: params.prSurface,
        event,
        body: `${body}\n${operationMarker}`,
        headSha: params.headSha,
      });
      submittedRef.event = submitted.event;
      return submitted.batch;
    },
  });
  if (submittedRef.event === "APPROVE") {
    await verifyPostApproveHeadOrDismiss({
      prSurface: params.prSurface,
      expectedHeadSha: params.headSha,
      reviewId: published.reviewId,
    });
    return;
  }
  if (submittedRef.event != null) {
    if (submittedRef.event === "COMMENT") {
      await dismissStandingVerdicts(params.prSurface, undefined, params.botUserId);
    }
    return;
  }
  const reviews = await params.prSurface.listPullRequestReviews();
  if (event === "APPROVE") {
    const recoveredReview = reviews.find((review) => review.id === published.reviewId);
    if (recoveredReview == null || recoveredReview.state === "APPROVED") {
      await verifyPostApproveHeadOrDismiss({
        prSurface: params.prSurface,
        expectedHeadSha: params.headSha,
        reviewId: published.reviewId,
      });
    }
  }
  if (reviews.some((review) => review.id === published.reviewId && review.state === "COMMENTED")) {
    await dismissStandingVerdicts(params.prSurface, reviews, params.botUserId);
  }
}

export async function tryPublishCloseOutcomeReview(
  params: Omit<Parameters<typeof publishCloseOutcomeReview>[0], "pool"> & {
    readonly pool?: Pool;
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
  },
) {
  try {
    await threadMutationLock(
      params.pool,
      prResourceKey(params.owner, params.repo, params.prNumber),
    )(() => publishCloseOutcomeReview(params));
  } catch (error) {
    logWarn("review_verdict_review_failed", {
      owner: params.owner,
      repo: params.repo,
      pr: params.prNumber,
      message: errorMessage(error),
      ...(isAppError(error) ? { reason: error.code } : {}),
    });
  }
}

const findingIdSchema = v.custom<FindingId>(
  (value) => typeof value === "string" && isFindingId(value),
);

const publishedPlacementSchema = v.object({
  finding: v.object(reviewFindingEntries),
  inlineLine: v.nullable(v.number()),
  inlinePosted: v.boolean(),
  inlineCommentUrl: v.optional(v.string()),
  findingId: findingIdSchema,
  reopens: v.optional(findingIdSchema),
  relatedLinks: v.optional(v.array(v.string())),
});
const inlineResultSchema = v.object({
  review: v.optional(v.object({ id: v.number(), url: v.string() })),
  postedPlacements: v.array(publishedPlacementSchema),
  anchorDroppedPlacements: v.array(publishedPlacementSchema),
  lineResolutionFallback: v.boolean(),
});

type StoredInlineBatch = {
  readonly version: 3;
  readonly batchId: string;
  readonly workItemId: string;
  readonly specialist: FindingSource;
  readonly headSha: string;
  readonly reviewId: number;
  readonly reviewUrl: string;
  readonly event: "COMMENT";
  readonly findingIds: readonly FindingId[];
  readonly placements: readonly {
    readonly finding: ReviewFinding;
    readonly resolvedLine: number;
    readonly findingId: FindingId;
  }[];
  readonly counts: {
    readonly posted: number;
    readonly suppressed: number;
    readonly capDowngraded: number;
    readonly anchorDropped: number;
  };
};

export type FindingBatchResult =
  | { readonly kind: "published"; readonly delta: FindingLedgerDelta; readonly reviewId: number }
  | { readonly kind: "empty"; readonly delta: FindingLedgerDelta }
  | { readonly kind: "budget_exhausted"; readonly delta: FindingLedgerDelta }
  | { readonly kind: "stopped"; readonly reason: PublishStopReason };

export type PlanFindingBatchResult =
  | {
      readonly kind: "planned";
      readonly delta: FindingLedgerDelta;
      readonly batch: PlannedInlineBatch;
    }
  | { readonly kind: "empty"; readonly delta: FindingLedgerDelta }
  | { readonly kind: "budget_exhausted"; readonly delta: FindingLedgerDelta };

export type PublishPlannedBatchResult =
  | PublishedPlannedBatchOutcome
  | { readonly kind: "stopped"; readonly reason: PublishStopReason };

export type FindingBatchInput = {
  readonly source: FindingSource;
  readonly ledger: FindingLedger;
  readonly evidenceLedger?: EvidenceLedger;
  readonly checkoutCoverage?: CheckoutCoverage;
  readonly isPathInCheckout?: (path: string) => boolean;
  readonly repoPolicy?: RepoPolicyResult;
  readonly policyBaseSha?: string | null;
  readonly boundPolicyJudge?: BoundPolicyJudge;
  readonly precomputedBoundByKey?: {
    readonly judgedKeys: ReadonlySet<string>;
    readonly boundByKey: ReadonlyMap<string, readonly string[]>;
  };
  readonly readCheckoutFile?: (path: string) => Promise<string | undefined>;
  readonly reconciled?: ReconciledFindings;
  readonly judged?: boolean;
  readonly coverageGapCeiling?: (
    finding: Pick<ReviewFinding, "file" | "startLine" | "endLine" | "title">,
  ) => CoverageGapCeiling | undefined;
};

export type ReconciledFindings = {
  readonly inventory: FindingInventory;
  readonly outcomes: ReadonlyMap<string, ReconcileOutcome>;
};

export function reconciledFindingKey(finding: ReviewFinding): string {
  return JSON.stringify([reviewFindingPlacementKey(finding), finding.detail]);
}

export function findingIdScope(
  session: Pick<ReviewPublishSession, "operationIntent" | "workItemId" | "ctx">,
  source: FindingSource,
): readonly string[] | undefined {
  const workItemId = session.operationIntent?.workItemId ?? session.workItemId;
  return workItemId == null ? undefined : [workItemId, session.ctx.headSha, source];
}

type ReconciledBatch = {
  readonly postable: readonly InlinePlacement[];
  readonly identify: (placement: InlinePlacement) => PlacementIdentity | undefined;
  readonly held: readonly {
    readonly placement: IdentifiedInlinePlacement;
    readonly reason: SummaryOnlyReason;
  }[];
  readonly reaffirmed: readonly ReaffirmedFinding[];
  readonly suppressedDismissedCount: number;
};

function emptyDelta(overrides?: Partial<FindingLedgerDelta>): FindingLedgerDelta {
  return {
    accepted: [],
    reaffirmed: [],
    suppressedDismissedCount: 0,
    inlineReviewIds: [],
    postedInlineCount: 0,
    threadCallCount: 1,
    threadBudgetExhausted: false,
    ...overrides,
  };
}

function reaffirmedFinding(
  placement: InlinePlacement,
  outcome: Extract<ReconcileOutcome, { kind: "reaffirm" }>,
  source: FindingSource,
  inventory: FindingInventory,
  judged: boolean,
  coverageGapCeiling: CoverageGapCeiling | undefined,
): ReaffirmedFinding {
  const held = inventory.findings.get(outcome.id);
  const base = {
    id: outcome.id,
    source,
    severity: cappedReaffirmedSeverity({
      held: held?.severity,
      observed: outcome.severity,
      testsLens: source === "tests",
      anchorPath: placement.finding.file,
      ...(held == null ? {} : { heldPath: held.path }),
      judged,
      ...(coverageGapCeiling == null ? {} : { coverageGapCeiling }),
    }),
    ...(judged ? {} : { judged: false }),
    ...(coverageGapCeiling == null ? {} : { coverageGapCeiling }),
  };
  if (held?.source === "thread") {
    return {
      ...base,
      heldBy: "thread",
      placement: {
        finding: placement.finding,
        inlineLine: held.line,
        inlinePosted: true,
        ...(held.url.length > 0 ? { inlineCommentUrl: held.url } : {}),
      },
    };
  }
  return {
    ...base,
    heldBy: held == null ? "run" : "summary",
    placement: { finding: placement.finding, inlineLine: null, inlinePosted: false },
  };
}

function reconcileBatch(
  placements: readonly InlinePlacement[],
  source: FindingSource,
  reconciled: ReconciledFindings | undefined,
  judged: boolean,
  coverageGapCeiling: (finding: ReviewFinding) => CoverageGapCeiling | undefined,
): ReconciledBatch {
  const identities = new Map<string, PlacementIdentity>();
  const identify = (placement: InlinePlacement): PlacementIdentity | undefined =>
    identities.get(reconciledFindingKey(placement.finding));
  if (reconciled == null) {
    return {
      postable: placements,
      identify,
      held: [],
      reaffirmed: [],
      suppressedDismissedCount: 0,
    };
  }
  const postable: InlinePlacement[] = [];
  const held: { placement: IdentifiedInlinePlacement; reason: SummaryOnlyReason }[] = [];
  const reaffirmed: ReaffirmedFinding[] = [];
  let suppressedDismissedCount = 0;
  for (const placement of placements) {
    const key = reconciledFindingKey(placement.finding);
    const outcome = reconciled.outcomes.get(key);
    if (outcome == null) {
      postable.push(placement);
      continue;
    }
    switch (outcome.kind) {
      case "post_thread":
        identities.set(key, {
          findingId: outcome.id,
          ...(outcome.reopens != null ? { reopens: outcome.reopens } : {}),
          ...(outcome.relatedLinks.length > 0 ? { relatedLinks: outcome.relatedLinks } : {}),
        });
        postable.push(placement);
        break;
      case "promote":
        identities.set(key, { findingId: outcome.id });
        postable.push(placement);
        break;
      case "summary_only":
        held.push({ placement: { ...placement, findingId: outcome.id }, reason: outcome.reason });
        break;
      case "reaffirm":
        reaffirmed.push(
          reaffirmedFinding(
            placement,
            outcome,
            source,
            reconciled.inventory,
            judged,
            coverageGapCeiling(placement.finding),
          ),
        );
        break;
      case "suppressed_dismissed":
        suppressedDismissedCount += 1;
        break;
      default: {
        const exhaustive: never = outcome;
        return exhaustive;
      }
    }
  }
  return { postable, identify, held, reaffirmed, suppressedDismissedCount };
}

function ledgerPlacement({
  findingId: _findingId,
  reopens: _reopens,
  relatedLinks: _relatedLinks,
  ...placement
}: IdentifiedInlinePlacement) {
  return placement;
}

function summaryOnlyPlacement(
  placement: IdentifiedInlinePlacement,
  source: FindingSource,
  reason: SummaryOnlyReason,
): AcceptedPlacement {
  return {
    kind: "summary_only",
    source,
    placement: { ...ledgerPlacement(placement), inlinePosted: false },
    findingId: placement.findingId,
    reason,
    ...(placement.reopens != null ? { reopens: placement.reopens } : {}),
  };
}

function acceptedSummaryPlacements(params: {
  readonly targets: readonly IdentifiedInlinePlacement[];
  readonly planned: readonly IdentifiedInlinePlacement[];
  readonly batch: ReconciledBatch;
  readonly source: FindingSource;
  readonly budgetExhausted?: boolean;
}): AcceptedPlacement[] {
  const plannedByKey = new Map(
    params.planned.map((placement) => [reviewFindingPlacementKey(placement.finding), placement]),
  );
  const held = params.batch.held.map(({ placement, reason }) =>
    summaryOnlyPlacement(placement, params.source, reason),
  );
  const fromTargets = params.targets.flatMap((placement) => {
    if (placement.inlinePosted && !params.budgetExhausted) return [];
    const planned = plannedByKey.get(reviewFindingPlacementKey(placement.finding));
    const reason = params.budgetExhausted ? "budget" : planned?.inlinePosted ? "cap" : "anchor";
    return [summaryOnlyPlacement(placement, params.source, reason)];
  });
  return [...held, ...fromTargets];
}

function storedPlacement(
  placement: IdentifiedInlinePlacement,
): StoredInlineBatch["placements"][number] {
  if (placement.inlineLine == null) {
    throw new AppError({
      domain: "review",
      kind: "posted_placement_missing_line",
      message: "Posted inline placement is missing its resolved line",
    });
  }
  return {
    finding: placement.finding,
    resolvedLine: placement.inlineLine,
    findingId: placement.findingId,
  };
}

async function resolveBatchBoundPolicyFooters(params: {
  readonly inlineTargets: readonly IdentifiedInlinePlacement[];
  readonly input: FindingBatchInput;
}): Promise<ReadonlyMap<string, readonly string[]>> {
  const inlineFindings = params.inlineTargets.map((placement) => placement.finding);
  const precomputedBound = params.input.precomputedBoundByKey;
  const unjudgedInlineFindings = precomputedBound
    ? inlineFindings.filter(
        (finding) => !precomputedBound.judgedKeys.has(reviewFindingPlacementKey(finding)),
      )
    : inlineFindings;
  const resolvedBoundByKey =
    unjudgedInlineFindings.length > 0
      ? await resolveBoundPolicyFooters({
          policy: params.input.repoPolicy ?? { kind: "absent" },
          findings: unjudgedInlineFindings,
          judge: params.input.boundPolicyJudge,
          evidenceLedger: params.input.evidenceLedger,
          isPathInCheckout: params.input.isPathInCheckout,
          readCheckoutFile: params.input.readCheckoutFile,
        })
      : new Map<string, readonly string[]>();
  return precomputedBound == null
    ? resolvedBoundByKey
    : new Map<string, readonly string[]>([...precomputedBound.boundByKey, ...resolvedBoundByKey]);
}

function toPlannedInlinePlacement(
  placement: IdentifiedInlinePlacement,
  boundPolicyPaths: readonly string[] | undefined,
): PlannedInlinePlacement {
  if (placement.inlineLine == null) {
    throw new AppError({
      domain: "review",
      kind: "posted_placement_missing_line",
      message: "Planned inline placement is missing its resolved line",
    });
  }
  return {
    finding: placement.finding,
    inlineLine: placement.inlineLine,
    inlinePosted: true,
    findingId: placement.findingId,
    ...(placement.reopens != null ? { reopens: placement.reopens } : {}),
    ...(placement.relatedLinks != null && placement.relatedLinks.length > 0
      ? { relatedLinks: [...placement.relatedLinks] }
      : {}),
    ...(boundPolicyPaths != null && boundPolicyPaths.length > 0
      ? { boundPolicyPaths: [...boundPolicyPaths] }
      : {}),
  };
}

export async function planFindingBatch(
  batch: readonly ReviewFinding[],
  session: ReviewPublishSession,
  input: FindingBatchInput,
): Promise<PlanFindingBatchResult> {
  const prepared = prepareReviewPayloadForPublish({
    payload: reviewPayloadFromFindings(batch),
    cachedDiffIndex: session.cachedDiffIndex,
    enforceInlineAnchorValidation: false,
    evidenceLedger: input.evidenceLedger,
    headSha: session.ctx.headSha,
    checkoutCoverage: input.checkoutCoverage,
    isPathInCheckout: input.isPathInCheckout,
  });
  if (!prepared.ok) {
    throw new AppError({
      domain: "review",
      kind: "finding_batch_invalid",
      message: prepared.error,
    });
  }

  const remainingInline = Math.max(
    0,
    session.cfg.review.maxInlineComments - input.ledger.postedInlineCount,
  );
  const judged = input.judged !== false;
  const coverageGapCeiling = input.coverageGapCeiling ?? (() => undefined);
  const reconciledBatch = reconcileBatch(
    prepared.prepared.placements,
    input.source,
    input.reconciled,
    judged,
    coverageGapCeiling,
  );
  const intentWorkItemId = session.operationIntent?.workItemId ?? session.workItemId;
  const targets = prepareFindingsForPublish({
    payload: prepared.prepared.payload,
    cachedDiffIndex: session.cachedDiffIndex,
    inlinePlacements: reconciledBatch.postable,
    identify: reconciledBatch.identify,
    maxInlineComments: remainingInline,
    findingIdScope: findingIdScope(session, input.source),
  });
  const reconciledDelta = {
    reaffirmed: reconciledBatch.reaffirmed,
    suppressedDismissedCount: reconciledBatch.suppressedDismissedCount,
  };
  const suppressedCount =
    reconciledBatch.reaffirmed.length + reconciledBatch.suppressedDismissedCount;

  if (
    input.ledger.threadBudgetExhausted ||
    input.ledger.threadCallCount >= session.cfg.review.maxThreadPublishCalls
  ) {
    const accepted = acceptedSummaryPlacements({
      targets: targets.placements,
      planned: targets.planned,
      batch: reconciledBatch,
      source: input.source,
      budgetExhausted: true,
    });
    return {
      kind: "budget_exhausted",
      delta: emptyDelta({ accepted, ...reconciledDelta, threadBudgetExhausted: true }),
    };
  }

  const acceptedBeforePublish = acceptedSummaryPlacements({
    targets: targets.placements,
    planned: targets.planned,
    batch: reconciledBatch,
    source: input.source,
  });
  if (targets.inline.length === 0) {
    return {
      kind: "empty",
      delta: emptyDelta({ accepted: acceptedBeforePublish, ...reconciledDelta }),
    };
  }

  const batchId =
    intentWorkItemId != null
      ? deterministicInlineBatchId({
          workItemId: intentWorkItemId,
          headSha: session.ctx.headSha,
          findingIds: targets.inline.map((placement) => placement.findingId),
        })
      : crypto.randomUUID();
  const boundByKey = await resolveBatchBoundPolicyFooters({
    inlineTargets: targets.inline,
    input,
  });
  const plannedBatch: PlannedInlineBatch = {
    batchId,
    source: input.source,
    placements: targets.inline.map((placement) =>
      toPlannedInlinePlacement(
        placement,
        boundByKey.get(reviewFindingPlacementKey(placement.finding)),
      ),
    ),
    suppressedCount,
    capDowngraded: targets.dropped.inlineCommentCapExcluded,
  };
  const plannedAccepted: AcceptedPlacement[] = targets.inline.map((placement) => ({
    kind: "posted",
    source: input.source,
    placement: ledgerPlacement(placement),
    findingId: placement.findingId,
    reviewId: 0,
    ...(placement.reopens != null ? { reopens: placement.reopens } : {}),
  }));
  return {
    kind: "planned",
    batch: plannedBatch,
    delta: emptyDelta({
      accepted: [...acceptedBeforePublish, ...plannedAccepted],
      ...reconciledDelta,
      inlineReviewIds: [],
      postedInlineCount: targets.inline.length,
    }),
  };
}

export async function publishPlannedInlineBatch(
  batch: PlannedInlineBatch,
  session: ReviewPublishSession,
): Promise<PublishPlannedBatchResult> {
  if (batch.placements.length === 0) {
    return { kind: "empty", anchorDroppedFindingIds: new Set() };
  }
  if (session.recordPublishStep && session.workItemId == null) {
    throw new AppError({
      domain: "review",
      kind: "work_item_id_required",
      message: "workItemId is required when recording an inline review batch",
    });
  }
  const stopReason = await session.stopReason();
  if (stopReason != null) return { kind: "stopped", reason: stopReason };

  const progressCommentUrl = (await session.resolveProgressCommentUrl())?.trim();
  if (!progressCommentUrl) {
    throw new AppError({
      domain: "review",
      kind: "progress_comment_url_required",
      message:
        "Progress comment URL is required before publishing a specialist review batch; the progress stub must exist first",
    });
  }

  const intentWorkItemId = session.operationIntent?.workItemId ?? session.workItemId;
  const operationKey = reviewInlineBatchOperationKey(batch.batchId);
  const operationMarker =
    intentWorkItemId == null ? null : operationIntentMarker(operationKey, intentWorkItemId);
  const inlineTargets: IdentifiedInlinePlacement[] = batch.placements.map((placement) => ({
    finding: placement.finding,
    inlineLine: placement.inlineLine,
    inlinePosted: true,
    findingId: placement.findingId,
    ...(placement.reopens != null ? { reopens: placement.reopens } : {}),
    ...(placement.relatedLinks != null ? { relatedLinks: placement.relatedLinks } : {}),
  }));
  const boundByFindingId = new Map<FindingId, readonly string[]>(
    batch.placements.map((placement) => [placement.findingId, placement.boundPolicyPaths ?? []]),
  );

  const publishInline = () =>
    publishInlineReviewComments({
      prSurface: session.prSurface,
      renderReviewBody: () =>
        `${renderSpecialistReviewBody({
          specialist: batch.source,
          progressCommentUrl,
          lensMarker: renderReviewPointerLensMarker("review"),
        })}${operationMarker == null ? "" : `\n${operationMarker}`}`,
      event: "COMMENT",
      commitId: session.ctx.headSha,
      inlinePlacements: inlineTargets,
      renderCommentBody: (placement) =>
        renderInlineThreadBody(
          placement.finding,
          session.ctx,
          {
            id: placement.findingId,
            lens: batch.source,
            reopens: placement.reopens,
            relatedLinks: placement.relatedLinks,
          },
          boundByFindingId.get(placement.findingId) ?? [],
        ),
    });

  const recoverInline = async () => {
    if (operationMarker == null) return { kind: "absent" as const };
    const found = await findPublishedThreadBatch(
      session.prSurface,
      operationMarker,
      session.ctx.headSha,
    );
    if (found == null) return { kind: "absent" as const };
    const comments = await session.prSurface.listReviewComments();
    if (comments.truncated) {
      throw new AppError({
        domain: "operation_intent",
        kind: "recovery_failed",
        message: "Review recovery needs a complete exact batch comment observation",
      });
    }
    const observed = comments.comments.filter(
      (comment) => comment.pullRequestReviewId === found.reviewId && comment.inReplyToId == null,
    );
    if (observed.length === 0) return { kind: "absent" as const };
    const botUserId = session.botUserId ?? 0;
    const plannedIds = new Set(inlineTargets.map((placement) => placement.findingId));
    const postedIds = new Set<FindingId>();
    for (const comment of observed) {
      const marker = parseOwnedFindingMarker(
        {
          body: comment.body,
          authorLogin: comment.authorLogin,
          userId: comment.userId,
          authorType: comment.authorType,
          isRoot: true,
        },
        botUserId,
      );
      if (marker == null || !plannedIds.has(marker.id) || postedIds.has(marker.id))
        return { kind: "absent" as const };
      postedIds.add(marker.id);
    }
    const postedPlacements = inlineTargets.filter((placement) =>
      postedIds.has(placement.findingId),
    );
    const anchorDroppedPlacements = inlineTargets
      .filter((placement) => !postedIds.has(placement.findingId))
      .map((placement) => ({ ...placement, inlinePosted: false }));
    return {
      kind: "reconciled" as const,
      value: {
        review: { id: found.reviewId, url: found.reviewUrl },
        postedPlacements,
        anchorDroppedPlacements,
        lineResolutionFallback: anchorDroppedPlacements.length > 0,
      },
    };
  };

  const publishStartedAt = Date.now();
  const inlineResult = await (session.operationIntent == null
    ? publishInline()
    : publishOnce<
        Awaited<ReturnType<typeof publishInlineReviewComments<IdentifiedInlinePlacement>>>
      >({
        decodeResult: (value) => {
          v.assert(inlineResultSchema, value);
          return value;
        },
        fence: fenceForEpoch(session.operationIntent.leaseEpoch),
        client: session.operationIntent.client,
        workItemId: session.operationIntent.workItemId,
        operationKey,
        mutationKind: "github.inline_review",
        leaseEpoch: session.operationIntent.leaseEpoch,
        detail: {
          step: "inline_review",
          resourceKey: session.operationIntent.resourceKey,
          reviewLens: batch.source,
          batchId: batch.batchId,
          operationMarker,
        },
        recover: recoverInline,
        isKnownNoAcceptanceError: isDefinitelyNoAcceptanceReviewError,
        mutate: publishInline,
      }));
  const publishLatencyMs = Math.max(0, Date.now() - publishStartedAt);

  const posted = inlineResult.postedPlacements;
  const anchorDroppedFindingIds = new Set(
    inlineResult.anchorDroppedPlacements.map((placement) => placement.findingId),
  );
  const review = inlineResult.review;
  if (!review) {
    return { kind: "empty", anchorDroppedFindingIds };
  }

  const batchRecord: StoredInlineBatch | undefined = session.workItemId
    ? {
        version: 3,
        batchId: batch.batchId,
        workItemId: session.workItemId,
        specialist: batch.source,
        headSha: session.ctx.headSha,
        reviewId: review.id,
        reviewUrl: review.url,
        event: "COMMENT",
        findingIds: posted.map((placement) => placement.findingId),
        placements: posted.map(storedPlacement),
        counts: {
          posted: posted.length,
          suppressed: batch.suppressedCount,
          capDowngraded: batch.capDowngraded,
          anchorDropped: inlineResult.anchorDroppedPlacements.length,
        },
      }
    : undefined;
  if (session.recordPublishStep && batchRecord) {
    await session.recordPublishStep("inline_review", {
      githubId: review.id,
      meta: batchRecord,
    });
  }

  if (session.agentEvents) {
    safeEmitPublishEvent(session.agentEvents, session.cfg, {
      specialist: batch.source,
      batchId: batch.batchId,
      postedCount: posted.length,
      suppressedCount: batch.suppressedCount,
      capDowngraded: batch.capDowngraded,
      anchorDropped: inlineResult.anchorDroppedPlacements.length,
      latencyMs: publishLatencyMs,
    });
  }

  return {
    kind: "published",
    reviewId: review.id,
    postedFindingIds: new Set(posted.map((placement) => placement.findingId)),
    anchorDroppedFindingIds,
    inlineLineByFindingId: new Map(
      posted.map((placement) => [placement.findingId, placement.inlineLine]),
    ),
    inlineCommentUrlByFindingId: new Map(
      posted.map((placement) => [placement.findingId, placement.inlineCommentUrl]),
    ),
  };
}

export async function publishFindingBatch(
  batch: readonly ReviewFinding[],
  session: ReviewPublishSession,
  input: FindingBatchInput,
): Promise<FindingBatchResult> {
  const prepared = prepareReviewPayloadForPublish({
    payload: reviewPayloadFromFindings(batch),
    cachedDiffIndex: session.cachedDiffIndex,
    enforceInlineAnchorValidation: false,
    evidenceLedger: input.evidenceLedger,
    headSha: session.ctx.headSha,
    checkoutCoverage: input.checkoutCoverage,
    isPathInCheckout: input.isPathInCheckout,
  });
  if (!prepared.ok) {
    throw new AppError({
      domain: "review",
      kind: "finding_batch_invalid",
      message: prepared.error,
    });
  }

  const remainingInline = Math.max(
    0,
    session.cfg.review.maxInlineComments - input.ledger.postedInlineCount,
  );
  const judged = input.judged !== false;
  const coverageGapCeiling = input.coverageGapCeiling ?? (() => undefined);
  const reconciledBatch = reconcileBatch(
    prepared.prepared.placements,
    input.source,
    input.reconciled,
    judged,
    coverageGapCeiling,
  );
  const intentWorkItemId = session.operationIntent?.workItemId ?? session.workItemId;
  const targets = prepareFindingsForPublish({
    payload: prepared.prepared.payload,
    cachedDiffIndex: session.cachedDiffIndex,
    inlinePlacements: reconciledBatch.postable,
    identify: reconciledBatch.identify,
    maxInlineComments: remainingInline,
    findingIdScope: findingIdScope(session, input.source),
  });
  const reconciledDelta = {
    reaffirmed: reconciledBatch.reaffirmed,
    suppressedDismissedCount: reconciledBatch.suppressedDismissedCount,
  };
  const suppressedCount =
    reconciledBatch.reaffirmed.length + reconciledBatch.suppressedDismissedCount;

  if (
    input.ledger.threadBudgetExhausted ||
    input.ledger.threadCallCount >= session.cfg.review.maxThreadPublishCalls
  ) {
    const accepted = acceptedSummaryPlacements({
      targets: targets.placements,
      planned: targets.planned,
      batch: reconciledBatch,
      source: input.source,
      budgetExhausted: true,
    });
    return {
      kind: "budget_exhausted",
      delta: emptyDelta({ accepted, ...reconciledDelta, threadBudgetExhausted: true }),
    };
  }

  const acceptedBeforePublish = acceptedSummaryPlacements({
    targets: targets.placements,
    planned: targets.planned,
    batch: reconciledBatch,
    source: input.source,
  });
  if (targets.inline.length === 0) {
    return {
      kind: "empty",
      delta: emptyDelta({ accepted: acceptedBeforePublish, ...reconciledDelta }),
    };
  }

  if (session.recordPublishStep && session.workItemId == null) {
    throw new AppError({
      domain: "review",
      kind: "work_item_id_required",
      message: "workItemId is required when recording an inline review batch",
    });
  }

  const stopReason = await session.stopReason();
  if (stopReason != null) return { kind: "stopped", reason: stopReason };

  const progressCommentUrl = (await session.resolveProgressCommentUrl())?.trim();
  if (!progressCommentUrl) {
    throw new AppError({
      domain: "review",
      kind: "progress_comment_url_required",
      message:
        "Progress comment URL is required before publishing a specialist review batch; the progress stub must exist first",
    });
  }

  const batchId =
    intentWorkItemId != null
      ? deterministicInlineBatchId({
          workItemId: intentWorkItemId,
          headSha: session.ctx.headSha,
          findingIds: targets.inline.map((placement) => placement.findingId),
        })
      : crypto.randomUUID();
  const operationKey = reviewInlineBatchOperationKey(batchId);
  const operationMarker =
    intentWorkItemId == null ? null : operationIntentMarker(operationKey, intentWorkItemId);
  const inlineFindings = targets.inline.map((placement) => placement.finding);
  const precomputedBound = input.precomputedBoundByKey;
  const unjudgedInlineFindings = precomputedBound
    ? inlineFindings.filter(
        (finding) => !precomputedBound.judgedKeys.has(reviewFindingPlacementKey(finding)),
      )
    : inlineFindings;
  const resolvedBoundByKey =
    unjudgedInlineFindings.length > 0
      ? await resolveBoundPolicyFooters({
          policy: input.repoPolicy ?? { kind: "absent" },
          findings: unjudgedInlineFindings,
          judge: input.boundPolicyJudge,
          evidenceLedger: input.evidenceLedger,
          isPathInCheckout: input.isPathInCheckout,
          readCheckoutFile: input.readCheckoutFile,
        })
      : new Map<string, readonly string[]>();
  const boundByKey =
    precomputedBound == null
      ? resolvedBoundByKey
      : new Map<string, readonly string[]>([...precomputedBound.boundByKey, ...resolvedBoundByKey]);
  const publishInline = () =>
    publishInlineReviewComments({
      prSurface: session.prSurface,
      renderReviewBody: () =>
        `${renderSpecialistReviewBody({
          specialist: input.source,
          progressCommentUrl,
          lensMarker: renderReviewPointerLensMarker("review"),
        })}${operationMarker == null ? "" : `\n${operationMarker}`}`,
      event: "COMMENT",
      commitId: session.ctx.headSha,
      inlinePlacements: targets.inline,
      renderCommentBody: (placement) =>
        renderInlineThreadBody(
          placement.finding,
          session.ctx,
          {
            id: placement.findingId,
            lens: input.source,
            reopens: placement.reopens,
            relatedLinks: placement.relatedLinks,
          },
          boundByKey.get(reviewFindingPlacementKey(placement.finding)) ?? [],
        ),
    });
  const recoverInline = async () => {
    if (operationMarker == null) return { kind: "absent" as const };
    const found = await findPublishedThreadBatch(
      session.prSurface,
      operationMarker,
      session.ctx.headSha,
    );
    if (found == null) return { kind: "absent" as const };
    const comments = await session.prSurface.listReviewComments();
    if (comments.truncated) {
      throw new AppError({
        domain: "operation_intent",
        kind: "recovery_failed",
        message: "Review recovery needs a complete exact batch comment observation",
      });
    }
    const observed = comments.comments.filter(
      (comment) => comment.pullRequestReviewId === found.reviewId && comment.inReplyToId == null,
    );
    if (observed.length === 0) return { kind: "absent" as const };
    const botUserId = session.botUserId ?? 0;
    const plannedIds = new Set(targets.inline.map((placement) => placement.findingId));
    const postedIds = new Set<FindingId>();
    for (const comment of observed) {
      const marker = parseOwnedFindingMarker(
        {
          body: comment.body,
          authorLogin: comment.authorLogin,
          userId: comment.userId,
          authorType: comment.authorType,
          isRoot: true,
        },
        botUserId,
      );
      if (marker == null || !plannedIds.has(marker.id) || postedIds.has(marker.id))
        return { kind: "absent" as const };
      postedIds.add(marker.id);
    }
    const postedPlacements = targets.inline.filter((placement) =>
      postedIds.has(placement.findingId),
    );
    const anchorDroppedPlacements = targets.inline
      .filter((placement) => !postedIds.has(placement.findingId))
      .map((placement) => ({ ...placement, inlinePosted: false }));
    return {
      kind: "reconciled" as const,
      value: {
        review: { id: found.reviewId, url: found.reviewUrl },
        postedPlacements,
        anchorDroppedPlacements,
        lineResolutionFallback: anchorDroppedPlacements.length > 0,
      },
    };
  };
  const publishStartedAt = Date.now();
  const inlineResult = await (session.operationIntent == null
    ? publishInline()
    : publishOnce<
        Awaited<ReturnType<typeof publishInlineReviewComments<IdentifiedInlinePlacement>>>
      >({
        decodeResult: (value) => {
          v.assert(inlineResultSchema, value);
          return value;
        },
        fence: fenceForEpoch(session.operationIntent.leaseEpoch),
        client: session.operationIntent.client,
        workItemId: session.operationIntent.workItemId,
        operationKey,
        mutationKind: "github.inline_review",
        leaseEpoch: session.operationIntent.leaseEpoch,
        detail: {
          step: "inline_review",
          resourceKey: session.operationIntent.resourceKey,
          reviewLens: input.source,
          batchId,
          operationMarker,
        },
        recover: recoverInline,
        isKnownNoAcceptanceError: isDefinitelyNoAcceptanceReviewError,
        mutate: publishInline,
      }));
  const publishLatencyMs = Math.max(0, Date.now() - publishStartedAt);

  const posted = inlineResult.postedPlacements;
  const anchorDropped = inlineResult.anchorDroppedPlacements.map((placement) =>
    summaryOnlyPlacement(placement, input.source, "anchor"),
  );
  const acceptedWithoutPosted = [...acceptedBeforePublish, ...anchorDropped];
  const review = inlineResult.review;
  if (!review) {
    return {
      kind: "empty",
      delta: emptyDelta({ accepted: acceptedWithoutPosted, ...reconciledDelta }),
    };
  }

  const postedAccepted: AcceptedPlacement[] = posted.map((placement) => ({
    kind: "posted",
    source: input.source,
    placement: ledgerPlacement(placement),
    findingId: placement.findingId,
    reviewId: review.id,
    ...(placement.reopens != null ? { reopens: placement.reopens } : {}),
  }));
  const accepted = [...acceptedWithoutPosted, ...postedAccepted];
  const batchRecord: StoredInlineBatch | undefined = session.workItemId
    ? {
        version: 3,
        batchId,
        workItemId: session.workItemId,
        specialist: input.source,
        headSha: session.ctx.headSha,
        reviewId: review.id,
        reviewUrl: review.url,
        event: "COMMENT",
        findingIds: posted.map((placement) => placement.findingId),
        placements: posted.map(storedPlacement),
        counts: {
          posted: posted.length,
          suppressed: suppressedCount,
          capDowngraded: targets.dropped.inlineCommentCapExcluded,
          anchorDropped: inlineResult.anchorDroppedPlacements.length,
        },
      }
    : undefined;
  if (session.recordPublishStep && batchRecord) {
    await session.recordPublishStep("inline_review", {
      githubId: review.id,
      meta: batchRecord,
    });
  }

  if (session.agentEvents) {
    safeEmitPublishEvent(session.agentEvents, session.cfg, {
      specialist: input.source,
      batchId,
      postedCount: posted.length,
      suppressedCount,
      capDowngraded: targets.dropped.inlineCommentCapExcluded,
      anchorDropped: inlineResult.anchorDroppedPlacements.length,
      latencyMs: publishLatencyMs,
    });
  }

  return {
    kind: "published",
    reviewId: review.id,
    delta: emptyDelta({
      accepted,
      ...reconciledDelta,
      inlineReviewIds: [review.id],
      postedInlineCount: posted.length,
    }),
  };
}
