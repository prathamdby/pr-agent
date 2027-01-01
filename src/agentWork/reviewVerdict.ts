import type { Pool, PoolClient } from "pg";
import { errorMessage, isAppError } from "../errors/appError.ts";
import { logInfo, logWarn } from "../evlog.ts";
import { isMissingActionsPermissionError } from "../github/ciStatus.ts";
import {
  isDuplicateCheckRunCreationError,
  isKnownNoAcceptanceMutationError,
} from "../github/githubErrors.ts";
import type { InstallationOperation } from "../github/installationCapabilities.ts";
import type { PrSurface } from "../github/prSurface.ts";
import { decodeCheckRef } from "../github/prSurfaceMutation.ts";
import type { ReviewCheckRunConclusion } from "../github/reviewPublish.ts";
import {
  loadFindingInventory,
  surfaceBotUserId,
  threadMutationLock,
  type FindingInventory,
} from "../review/findingMarker.ts";
import type { FindingCheck, FindingCheckConclusion } from "../review/findingLifecycle.ts";
import {
  PostgresFindingLedgerV2,
  reviewSeverityToLedgerSeverity,
} from "../review/findingLedger.ts";
import type { LedgerFindingRecord, TenantScope } from "../security/contracts.ts";
import type { ReviewCoverage } from "../review/orchestrator/orchestratorTypes.ts";
import { publishReviewVerdictEvent } from "../review/publish/reviewPublish.ts";
import { zeroTrustVerdictAuthority } from "../review/verdictAuthority.ts";
import { formatFindingCountClause } from "../review/run/reviewRender.ts";
import { isCheckFailingSeverity } from "../review/reviewSchema.ts";
import {
  checkRunFindingsSummary,
  FINDING_INVENTORY_UNAVAILABLE_NOTE,
} from "../review/reviewSchema.ts";
import {
  DEFERRED_HEAD_SHA,
  OWN_COMMIT_STATUS_CONTEXT,
  REVIEW_CHECK_RUN_RESERVATION_STALE_MS,
  REVIEW_SUMMARY_SENTINEL,
  REVIEW_CHECK_RUN_WAIT_FOR_ID_MS,
  REVIEW_CHECK_RUN_WAIT_POLL_MS,
  type AnyReviewLens,
  type Config,
} from "../settings/index.ts";
import { isRecord } from "../util/typeGuards.ts";
import { getOperationIntent, reconcileOperationIntent } from "./operationIntentRepository.ts";
import {
  createPublishContext,
  publishOnce,
  reviewCheckOperationKey,
  reviewCommitStatusOperationKey,
  throwIfExecutionAborted,
} from "./publishOnce.ts";
import {
  claimOwnVerdict,
  getDelegatedOwnVerdictFinish,
  getLatestReviewVerdictState,
  getOwnVerdictCloseRecord,
  getReviewCheckRunGithubId,
  getSummaryCommentGithubId,
  hasOwnVerdictSurfaceAcceptance,
  hasUnresolvedDelegatedOwnStatus,
  ownVerdictCloseOperationKey,
  ownVerdictStatusApplicable,
  recordOwnVerdictSurfaceApplied,
  recordOwnVerdictSurfaceState,
  recordReviewCheckRun,
  releaseUnstartedReviewCheckRunReservation,
  reserveReviewCheckRun,
  withOwnVerdictClose,
  type SelectedOwnVerdict,
} from "./publishRecordRepository.ts";
import type { WorkStatus } from "./types.ts";
import type { VerificationDegradationReason } from "./verificationThreadLedger.ts";
import { getActiveReviewWorkItem, getWorkItemCore } from "./workItemStateRepository.ts";
import { fenceForEpoch } from "./writeFence.ts";

export const REVIEW_CHECK_RUN_CANCELLED_SUMMARY = "Review was cancelled before completion.";

export type ReviewCommitStatusState = "pending" | "success" | "failure" | "error";
export type GithubReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
export type TerminalOwnCheckStatus = "completed" | "failed" | "cancelled" | "superseded";

export type OwnVerdictOutcome =
  | (FindingCheck & { readonly kind: "published"; readonly summary?: string })
  | { readonly kind: "partial"; readonly note: string }
  | { readonly kind: "cancelled"; readonly summary?: string }
  | { readonly kind: "superseded"; readonly summary?: string }
  | { readonly kind: "stale_head"; readonly summary?: string }
  | { readonly kind: "crashed"; readonly summary?: string }
  | { readonly kind: "not_published"; readonly summary?: string };

export type OwnVerdictSurfaces = {
  readonly checkRun: ReviewCheckRunConclusion;
  readonly commitStatus: Exclude<ReviewCommitStatusState, "pending">;
  readonly summary: string;
};

export type ReviewVerdictParams = {
  readonly pool: Pool;
  readonly prSurface: PrSurface;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly reviewLens: AnyReviewLens;
  readonly headSha: string;
  readonly commitStatusEnabled: boolean;
  readonly leaseEpoch?: number | null;
  readonly signal?: AbortSignal;
  readonly summaryCommentId?: string | number | null;
};

type IntentRef =
  | { readonly status: string; readonly detail: Record<string, unknown> }
  | null
  | undefined;
type GithubCheckRunRef = { id: number; url: string | null };

const DEFAULT_SUMMARIES = {
  cancelled: REVIEW_CHECK_RUN_CANCELLED_SUMMARY,
  superseded: "Review publish was skipped because the work was superseded or cancelled.",
  stale_head: "Review was rescheduled for a newer pull request head.",
  crashed: "PR Agent could not complete the review after retries.",
  not_published: "PR Agent could not publish a structured review.",
} as const;

const PUBLISHED_COMMIT_STATUS: Record<FindingCheckConclusion, OwnVerdictSurfaces["commitStatus"]> =
  {
    failure: "failure",
    neutral: "error",
    success: "success",
  };

const hasAccess = (surface: PrSurface, operation: InstallationOperation) =>
  surface.capabilities == null || surface.capabilities.access(operation) === "available";

const acceptedIntent = (intent: IntentRef) =>
  intent != null &&
  (Object.hasOwn(intent.detail, "__result") ||
    (intent.status === "reconciled" && intent.detail.reconciledFromPublishRecord !== true));

const leaseEpochOpt = (epoch: number | null | undefined) =>
  epoch == null ? {} : { leaseEpoch: epoch };

function logCheckRunWarning(
  event: string,
  error: unknown,
  fields: Record<string, string | number | undefined>,
) {
  if (
    isMissingActionsPermissionError(error) ||
    (error instanceof Error && isMissingActionsPermissionError(error.cause))
  ) {
    return;
  }
  logWarn(event, { ...fields, message: errorMessage(error) });
}

export function reviewCheckRunName(): string {
  return "PR Agent Review";
}

export function reviewCheckDetailsUrl(
  owner: string,
  repo: string,
  prNumber: number,
  summaryCommentId?: string | number | null,
): string | undefined {
  return summaryCommentId == null
    ? undefined
    : `https://github.com/${owner}/${repo}/pull/${prNumber}#issuecomment-${summaryCommentId}`;
}

export async function waitForReviewCheckRunGithubId(
  pool: Pool,
  workItemId: string,
  reviewLens: AnyReviewLens,
  options?: { timeoutMs?: number; pollMs?: number },
): Promise<number | null> {
  const deadline = Date.now() + (options?.timeoutMs ?? REVIEW_CHECK_RUN_WAIT_FOR_ID_MS);
  const pollMs = options?.pollMs ?? REVIEW_CHECK_RUN_WAIT_POLL_MS;
  while (Date.now() < deadline) {
    const id = await getReviewCheckRunGithubId(pool, workItemId, reviewLens);
    if (id != null) return id;
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
  return getReviewCheckRunGithubId(pool, workItemId, reviewLens);
}

export function ownVerdictSurfaces(outcome: OwnVerdictOutcome): OwnVerdictSurfaces {
  switch (outcome.kind) {
    case "published":
      return {
        checkRun: outcome.conclusion,
        commitStatus: PUBLISHED_COMMIT_STATUS[outcome.conclusion],
        summary:
          outcome.summary ??
          (outcome.conclusion === "neutral"
            ? FINDING_INVENTORY_UNAVAILABLE_NOTE
            : checkRunFindingsSummary(outcome.blockingCount)),
      };
    case "partial":
      return { checkRun: "neutral", commitStatus: "error", summary: outcome.note };
    case "cancelled":
    case "superseded":
    case "stale_head":
      return {
        checkRun: "cancelled",
        commitStatus: "error",
        summary: outcome.summary ?? DEFAULT_SUMMARIES[outcome.kind],
      };
    case "crashed":
    case "not_published":
      return {
        checkRun: "action_required",
        commitStatus: "error",
        summary: outcome.summary ?? DEFAULT_SUMMARIES[outcome.kind],
      };
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

export function ownCheckCloseIsTerminal(intent: IntentRef): boolean {
  return intent?.status === "outcome_unknown" && intent.detail.unknownResolution === "terminal";
}

export async function ownCheckCloseIntents(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly resourceKey: string;
    readonly reviewLens: AnyReviewLens;
  },
): Promise<readonly IntentRef[]> {
  return [
    await getOperationIntent(client, params.workItemId, ownVerdictCloseOperationKey(params)),
    await getDelegatedOwnVerdictFinish(client, params),
  ];
}

export function isOwnCheckOpen(
  detail: Record<string, unknown> | null,
  closeIntents?: readonly IntentRef[],
): boolean {
  if (closeIntents?.some(ownCheckCloseIsTerminal)) return false;
  if (!detail) return true;
  if (isRecord(detail.selectedOwnVerdict)) {
    const status = detail.selectedOwnVerdict.status;
    const statusApplicable =
      isRecord(status) &&
      status.enabled === true &&
      typeof status.headSha === "string" &&
      status.headSha.length > 0 &&
      status.headSha !== DEFERRED_HEAD_SHA;
    const checkResolved =
      detail.ownCheckApplied === true || detail.ownCheckState === "skipped-for-this-run";
    const statusResolved =
      !statusApplicable ||
      detail.ownStatusApplied === true ||
      detail.ownStatusState === "skipped-for-this-run";
    return !checkResolved || !statusResolved;
  }
  return (
    detail.status === "in_progress" ||
    typeof detail.conclusion !== "string" ||
    detail.conclusion.length === 0
  );
}

export function asTerminalOwnCheckStatus(status: string): TerminalOwnCheckStatus | null {
  return status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "superseded"
    ? status
    : null;
}

export function summaryCommentVerdictMeta(params: {
  readonly kind: "published" | "partial";
  readonly note?: string;
  readonly conclusion: FindingCheckConclusion;
  readonly partialReason?: "unjudged" | "specialists" | "unread";
  readonly blockingCount?: number;
  readonly checkFailSeverity: "P0" | "P1" | "P2" | "P3";
}) {
  return {
    ownVerdictKind: params.kind,
    ownCheckConclusion: params.conclusion,
    ...(params.kind === "partial" && params.note ? { ownVerdictNote: params.note } : {}),
    ...(params.partialReason != null ? { ownPartialReason: params.partialReason } : {}),
    ownCheckFailing: params.conclusion === "failure",
    ...(params.conclusion === "neutral" ? { ownCheckIncomplete: true as const } : {}),
    ...(params.blockingCount != null &&
    Number.isSafeInteger(params.blockingCount) &&
    params.blockingCount >= 0
      ? { ownBlockingCount: params.blockingCount }
      : {}),
    ownCheckFailSeverity: params.checkFailSeverity,
  };
}

export function githubReviewEventFromCloseOutcome(
  outcome: OwnVerdictOutcome,
): GithubReviewEvent | undefined {
  if (outcome.kind === "partial") return "COMMENT";
  if (outcome.kind !== "published") return undefined;
  return outcome.conclusion === "failure"
    ? "REQUEST_CHANGES"
    : outcome.conclusion === "success"
      ? "APPROVE"
      : "COMMENT";
}

export function closeOutcomeForCoverage(
  coverage: ReviewCoverage | undefined,
  check: FindingCheck | undefined,
): OwnVerdictOutcome {
  if (coverage == null || coverage.kind === "none") {
    return check?.conclusion === "failure"
      ? { kind: "published", conclusion: "failure", blockingCount: check.blockingCount }
      : { kind: "not_published" };
  }
  if (coverage.kind === "partial") {
    return check?.conclusion === "failure"
      ? { kind: "published", conclusion: "failure", blockingCount: check.blockingCount }
      : { kind: "partial", note: coverage.note };
  }
  return check ? { kind: "published", ...check } : { kind: "not_published" };
}

export function ownVerdictFromSummaryDetail(
  detail: Record<string, unknown> | null,
): OwnVerdictOutcome {
  if (!detail) return { kind: "not_published" };
  const blockingCount =
    typeof detail.ownBlockingCount === "number" &&
    Number.isSafeInteger(detail.ownBlockingCount) &&
    detail.ownBlockingCount >= 0
      ? detail.ownBlockingCount
      : 1;
  if (
    detail.ownCheckFailing === true &&
    (detail.ownPartialReason === "unjudged" ||
      detail.ownPartialReason === "unread" ||
      detail.ownPartialReason === "specialists")
  ) {
    return { kind: "published", conclusion: "failure", blockingCount };
  }
  if (detail.ownVerdictKind === "partial") {
    const note =
      typeof detail.ownVerdictNote === "string" && detail.ownVerdictNote.length > 0
        ? detail.ownVerdictNote
        : "Partial specialist coverage.";
    return { kind: "partial", note };
  }
  if (detail.ownCheckFailing === true) {
    return { kind: "published", conclusion: "failure", blockingCount };
  }
  if (detail.ownCheckIncomplete === true || detail.lightweightCompletion === true) {
    return { kind: "published", conclusion: "neutral", blockingCount: 0 };
  }
  const explicitSuccess =
    detail.ownVerdictKind === "published" &&
    detail.ownCheckFailing === false &&
    (detail.ownCheckConclusion === "success" || detail.ownBlockingCount === 0);
  if (explicitSuccess) {
    return { kind: "published", conclusion: "success", blockingCount: 0 };
  }
  return { kind: "not_published" };
}

async function ensureReviewCheckRunStarted(
  pool: Pool,
  params: ReviewVerdictParams,
): Promise<number | null> {
  const existing = await getReviewCheckRunGithubId(pool, params.workItemId, params.reviewLens);
  if (existing != null) return existing;
  if ((await getOwnVerdictCloseRecord(pool, params))?.checkState === "skipped-for-this-run")
    return null;
  if (!hasAccess(params.prSurface, "checksWrite") || !hasAccess(params.prSurface, "checksRead"))
    return null;

  const name = reviewCheckRunName();
  const slotParams = {
    workItemId: params.workItemId,
    resourceKey: params.resourceKey,
    reviewLens: params.reviewLens,
    ...leaseEpochOpt(params.leaseEpoch),
  };
  let reserved = await reserveReviewCheckRun(pool, {
    ...slotParams,
    detail: { status: "starting", headSha: params.headSha, name, externalId: params.workItemId },
  });
  if (!reserved) {
    const after = await getReviewCheckRunGithubId(pool, params.workItemId, params.reviewLens);
    if (after != null) return after;
    const released = await releaseUnstartedReviewCheckRunReservation(pool, {
      ...slotParams,
      staleBefore: new Date(Date.now() - REVIEW_CHECK_RUN_RESERVATION_STALE_MS),
    });
    if (!released) {
      return waitForReviewCheckRunGithubId(pool, params.workItemId, params.reviewLens);
    }
    reserved = await reserveReviewCheckRun(pool, {
      ...slotParams,
      detail: {
        status: "starting",
        headSha: params.headSha,
        name,
        externalId: params.workItemId,
        recoveredStaleReservation: true,
      },
    });
    if (!reserved) return getReviewCheckRunGithubId(pool, params.workItemId, params.reviewLens);
  }

  let check: GithubCheckRunRef;
  const operationKey = reviewCheckOperationKey(params.workItemId);
  try {
    throwIfExecutionAborted(params.signal, { workItemId: params.workItemId, operationKey });
    check = await publishOnce<GithubCheckRunRef>({
      decodeResult: decodeCheckRef,
      fence: fenceForEpoch(params.leaseEpoch),
      client: pool,
      workItemId: params.workItemId,
      operationKey,
      mutationKind: "github.review_check_run",
      ...leaseEpochOpt(params.leaseEpoch),
      detail: {
        step: "check_run",
        resourceKey: params.resourceKey,
        reviewLens: params.reviewLens,
        headSha: params.headSha,
        externalId: params.workItemId,
        name,
      },
      recover: async () => {
        if (!hasAccess(params.prSurface, "checksRead")) {
          throw new Error("Check acceptance cannot be read with current installation access");
        }
        const found = await params.prSurface.findReviewCheck(params.headSha, params.workItemId);
        return found ? { kind: "reconciled", value: found } : { kind: "absent" };
      },
      isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
      mutate: () =>
        params.prSurface.startReviewCheck(
          params.headSha,
          params.workItemId,
          "PR Agent review is in progress.",
        ),
    });
  } catch (createError) {
    await releaseUnstartedReviewCheckRunReservation(pool, slotParams);
    if (params.signal?.aborted) throw createError;
    logCheckRunWarning(
      isDuplicateCheckRunCreationError(createError)
        ? "review_check_run_start_duplicate_unresolved"
        : "review_check_run_start_failed",
      createError,
      {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        reviewLens: params.reviewLens,
        ...leaseEpochOpt(params.leaseEpoch),
      },
    );
    return null;
  }

  try {
    await recordReviewCheckRun(pool, {
      ...slotParams,
      githubId: check.id,
      detail: {
        status: "in_progress",
        headSha: params.headSha,
        name,
        externalId: params.workItemId,
        htmlUrl: check.url,
      },
    });
    return check.id;
  } catch (recordError) {
    try {
      await params.prSurface.finishReviewCheck({
        checkRunId: check.id,
        conclusion: "cancelled",
        summary: "PR Agent could not persist this check run.",
        name,
      });
    } catch (cancelError) {
      logCheckRunWarning("review_check_run_orphan_cancel_failed", cancelError, {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        reviewLens: params.reviewLens,
        checkRunId: check.id,
      });
    }
    logWarn("review_check_run_record_failed", {
      owner: params.owner,
      repo: params.repo,
      pr: params.prNumber,
      reviewLens: params.reviewLens,
      checkRunId: check.id,
      message: errorMessage(recordError),
    });
    await releaseUnstartedReviewCheckRunReservation(pool, slotParams);
    return null;
  }
}

async function completeSelectedCheck(
  client: Pool | PoolClient,
  params: ReviewVerdictParams,
): Promise<boolean> {
  const record = await getOwnVerdictCloseRecord(client, params);
  if (record?.legacyClosed || record?.checkApplied) return true;
  if (!record?.selected || record.checkState === "skipped-for-this-run") return false;
  const selected = record.selected;
  const operationKey = ownVerdictCloseOperationKey(params);
  const [parent, child] = await ownCheckCloseIntents(client, params);
  if (acceptedIntent(parent) || acceptedIntent(child)) {
    if (parent) {
      await reconcileOperationIntent(client, {
        workItemId: params.workItemId,
        operationKey,
        leaseEpoch: params.leaseEpoch,
        status: "reconciled",
        detail: { __result: null },
      });
    }
    await recordOwnVerdictSurfaceApplied(client, { ...params, selected }, "check");
    return true;
  }
  if (ownCheckCloseIsTerminal(parent) || ownCheckCloseIsTerminal(child)) return false;

  let id =
    record.githubId ??
    (await getReviewCheckRunGithubId(client, params.workItemId, params.reviewLens));
  const applicable = id != null || (await hasOwnVerdictSurfaceAcceptance(client, params, "check"));
  if (id == null && applicable) {
    const start = await getOperationIntent(
      client,
      params.workItemId,
      reviewCheckOperationKey(params.workItemId),
    );
    const res = start?.detail.__result;
    let recovered: GithubCheckRunRef | null =
      isRecord(res) && typeof res.id === "number" && Number.isSafeInteger(res.id) && res.id > 0
        ? { id: res.id, url: typeof res.url === "string" ? res.url : null }
        : null;
    if (!recovered && hasAccess(params.prSurface, "checksRead")) {
      try {
        recovered = await params.prSurface.findReviewCheck(params.headSha, params.workItemId);
      } catch (error) {
        logCheckRunWarning("review_check_run_recovery_failed", error, {
          owner: params.owner,
          repo: params.repo,
          pr: params.prNumber,
        });
      }
    }
    if (recovered) {
      await recordReviewCheckRun(client, {
        ...params,
        githubId: recovered.id,
        detail: {
          status: "in_progress",
          headSha: params.headSha,
          externalId: params.workItemId,
          name: reviewCheckRunName(),
          htmlUrl: recovered.url,
        },
      });
      id = recovered.id;
    }
  }

  const available = hasAccess(params.prSurface, "checksWrite");
  if (!available || id == null) {
    await recordOwnVerdictSurfaceState(
      client,
      { ...params, selected },
      "check",
      applicable ? (available ? "unresolved" : "blocked") : "skipped-for-this-run",
    );
    return false;
  }

  let delegated = false;
  let provenNoAcceptance = false;
  try {
    await publishOnce<void>({
      fence: fenceForEpoch(params.leaseEpoch),
      client,
      workItemId: params.workItemId,
      operationKey,
      mutationKind: "github.review_check_run_close",
      delegation: { resourceKey: params.resourceKey, reviewLens: params.reviewLens },
      leaseEpoch: params.leaseEpoch,
      allowsUndefinedResult: true,
      recover: async () =>
        acceptedIntent(await getDelegatedOwnVerdictFinish(client, params))
          ? { kind: "reconciled", value: undefined }
          : { kind: "absent" },
      isKnownNoAcceptanceError: (error) =>
        !delegated || provenNoAcceptance || isKnownNoAcceptanceMutationError(error),
      mutate: async () => {
        delegated = true;
        try {
          await params.prSurface.finishReviewCheck({
            checkRunId: id,
            conclusion: selected.conclusion,
            summary: selected.summary,
            detailsUrl: selected.detailsUrl,
            name: reviewCheckRunName(),
          });
        } catch (error) {
          const latestChild = await getDelegatedOwnVerdictFinish(client, params);
          provenNoAcceptance =
            latestChild?.status === "failed" && !Object.hasOwn(latestChild.detail, "__result");
          throw error;
        }
      },
    });
  } catch (e) {
    logCheckRunWarning("review_check_run_complete_failed", e, {
      owner: params.owner,
      repo: params.repo,
      pr: params.prNumber,
      reviewLens: params.reviewLens,
      checkRunId: id,
      conclusion: selected.conclusion,
    });
    await recordOwnVerdictSurfaceState(client, { ...params, selected }, "check", "unresolved");
    return false;
  }

  await recordOwnVerdictSurfaceApplied(client, { ...params, selected }, "check").catch(
    (e: unknown) => {
      logWarn("review_check_run_complete_record_failed", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        reviewLens: params.reviewLens,
        checkRunId: id,
        conclusion: selected.conclusion,
        message: errorMessage(e),
      });
    },
  );
  return true;
}

async function writeOwnCommitStatus(params: {
  readonly pool: Pool | PoolClient;
  readonly prSurface: PrSurface;
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly state: ReviewCommitStatusState;
  readonly description: string;
  readonly targetUrl?: string;
  readonly leaseEpoch?: number | null;
}): Promise<boolean> {
  if (!params.headSha || params.headSha === DEFERRED_HEAD_SHA) return false;
  const operationKey = reviewCommitStatusOperationKey(
    params.resourceKey,
    params.headSha,
    params.state,
  );
  const retained = await getOperationIntent(params.pool, params.workItemId, operationKey);
  if (
    !acceptedIntent(retained) &&
    (!hasAccess(params.prSurface, "statusesWrite") ||
      (await hasUnresolvedDelegatedOwnStatus(params.pool, params.workItemId, operationKey)))
  ) {
    return false;
  }
  const status = {
    state: params.state,
    description: params.description,
    targetUrl: params.targetUrl,
  };
  try {
    await publishOnce<void>({
      fence: fenceForEpoch(params.leaseEpoch),
      client: params.pool,
      workItemId: params.workItemId,
      operationKey,
      mutationKind: "github.review_commit_status",
      leaseEpoch: params.leaseEpoch,
      allowsUndefinedResult: true,
      detail: {
        step: "commit_status",
        resourceKey: params.resourceKey,
        headSha: params.headSha,
        context: OWN_COMMIT_STATUS_CONTEXT,
        ...status,
      },
      recover: async () => {
        if (acceptedIntent(retained)) return { kind: "reconciled", value: undefined };
        if (!hasAccess(params.prSurface, "statusesRead")) {
          throw new Error(
            "Commit status acceptance cannot be read with current installation access",
          );
        }
        if (
          params.prSurface.getReviewCommitStatuses == null &&
          params.prSurface.capabilities != null
        ) {
          throw new Error("Statuses-only acceptance recovery is unavailable on this surface");
        }
        const statuses =
          params.prSurface.getReviewCommitStatuses != null
            ? await params.prSurface.getReviewCommitStatuses(params.headSha)
            : (await params.prSurface.getCiStatus(params.headSha)).legacyStatuses;
        const found = statuses.some(
          (legacy) =>
            legacy.context === OWN_COMMIT_STATUS_CONTEXT &&
            legacy.state === status.state &&
            legacy.description === status.description &&
            legacy.targetUrl === (status.targetUrl ?? null),
        );
        return found ? { kind: "reconciled", value: undefined } : { kind: "absent" };
      },
      isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
      mutate: () => params.prSurface.setReviewCommitStatus(params.headSha, status),
    });
    return true;
  } catch (error) {
    logWarn("review_commit_status_failed", {
      owner: params.owner,
      repo: params.repo,
      pr: params.prNumber,
      headSha: params.headSha,
      state: params.state,
      message: errorMessage(error),
    });
    return false;
  }
}

function isTerminalWorkStatus(status: WorkStatus): boolean {
  return status !== "queued" && status !== "running";
}

export type CloseOwnVerdictResult = {
  readonly applied: boolean;
  readonly claimed?: boolean;
  readonly reason?: string;
};

async function closeReviewVerdict(
  params: ReviewVerdictParams & {
    readonly outcome: OwnVerdictOutcome;
    readonly detailsUrl?: string;
  },
): Promise<CloseOwnVerdictResult> {
  const leaseEpoch = params.leaseEpoch ?? null;
  if (leaseEpoch === null) {
    const core = await getWorkItemCore(params.pool, params.workItemId);
    if (!core || !isTerminalWorkStatus(core.status)) {
      return { applied: false, reason: "non_terminal_without_lease" };
    }
  }
  const surfaces = ownVerdictSurfaces(params.outcome);
  const lockedResult = await withOwnVerdictClose(
    params.pool,
    { ...params, leaseEpoch },
    async (): Promise<CloseOwnVerdictResult> => {
      const statusEnabled =
        params.commitStatusEnabled ||
        (await hasOwnVerdictSurfaceAcceptance(params.pool, params, "status"));
      const record = await claimOwnVerdict(params.pool, {
        ...params,
        leaseEpoch,
        selected: {
          conclusion: surfaces.checkRun,
          summary: surfaces.summary,
          ...(params.detailsUrl == null ? {} : { detailsUrl: params.detailsUrl }),
          status: { headSha: params.headSha, enabled: statusEnabled, state: surfaces.commitStatus },
        },
      });
      const selected: SelectedOwnVerdict | null | undefined = record?.selected;
      if (!record || !selected) {
        return { applied: false, reason: "claim_not_acquired" };
      }
      if (!record.checkApplied) await completeSelectedCheck(params.pool, { ...params, leaseEpoch });
      if (
        ownVerdictStatusApplicable(selected) &&
        !record.statusApplied &&
        record.statusState !== "skipped-for-this-run" &&
        selected.status
      ) {
        const applied = await writeOwnCommitStatus({
          pool: params.pool,
          prSurface: params.prSurface,
          workItemId: params.workItemId,
          resourceKey: params.resourceKey,
          owner: params.owner,
          repo: params.repo,
          prNumber: params.prNumber,
          headSha: selected.status.headSha,
          state: selected.status.state,
          description: selected.summary,
          targetUrl: selected.detailsUrl,
          leaseEpoch,
        });
        if (applied) {
          await recordOwnVerdictSurfaceApplied(
            params.pool,
            { ...params, leaseEpoch, selected },
            "status",
          );
        } else {
          const available = hasAccess(params.prSurface, "statusesWrite");
          const applicable = await hasOwnVerdictSurfaceAcceptance(params.pool, params, "status");
          await recordOwnVerdictSurfaceState(
            params.pool,
            { ...params, leaseEpoch, selected },
            "status",
            available ? "unresolved" : applicable ? "blocked" : "skipped-for-this-run",
          );
        }
      }
      const finalRecord = await getOwnVerdictCloseRecord(params.pool, params);
      const checkResolved =
        finalRecord?.checkApplied === true || finalRecord?.checkState === "skipped-for-this-run";
      const statusResolved =
        !ownVerdictStatusApplicable(selected) ||
        finalRecord?.statusApplied === true ||
        finalRecord?.statusState === "skipped-for-this-run";
      if (checkResolved && statusResolved) {
        return { applied: true };
      }
      return {
        applied: false,
        claimed: true,
        reason: !checkResolved
          ? `check_${finalRecord?.checkState ?? "unresolved"}`
          : `status_${finalRecord.statusState}`,
      };
    },
  );
  return lockedResult ?? { applied: false, reason: "own_verdict_lock_contended" };
}

export async function closeReviewVerdictsForWorkItems(
  pool: Pool,
  params: {
    readonly prSurface: PrSurface;
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
    readonly workItemIds: readonly string[];
    readonly commitStatusEnabled: boolean;
    readonly outcome: OwnVerdictOutcome;
  },
) {
  await Promise.all(
    params.workItemIds.map(async (workItemId) => {
      try {
        const core = await getWorkItemCore(pool, workItemId);
        if (!core || core.type !== "review") return;
        await reviewVerdict({
          pool,
          prSurface: params.prSurface,
          owner: params.owner,
          repo: params.repo,
          prNumber: params.prNumber,
          workItemId,
          resourceKey: core.resourceKey,
          reviewLens: core.reviewLens,
          headSha: core.headSha,
          commitStatusEnabled: params.commitStatusEnabled,
          leaseEpoch: null,
        }).close(params.outcome);
      } catch (error) {
        logWarn("review_check_run_cancel_item_failed", {
          owner: params.owner,
          repo: params.repo,
          pr: params.prNumber,
          workItemId,
          message: errorMessage(error),
        });
      }
    }),
  );
}

export async function closeOwnVerdictWithResult(
  params: ReviewVerdictParams & { readonly outcome: OwnVerdictOutcome },
): Promise<CloseOwnVerdictResult> {
  const summaryCommentId =
    params.summaryCommentId === undefined
      ? await getSummaryCommentGithubId(params.pool, params.resourceKey, params.reviewLens)
      : params.summaryCommentId;
  return closeReviewVerdict({
    ...params,
    detailsUrl: reviewCheckDetailsUrl(params.owner, params.repo, params.prNumber, summaryCommentId),
  });
}

export function reviewVerdict(params: ReviewVerdictParams) {
  const detailsUrl = async () =>
    reviewCheckDetailsUrl(
      params.owner,
      params.repo,
      params.prNumber,
      params.summaryCommentId === undefined
        ? await getSummaryCommentGithubId(params.pool, params.resourceKey, params.reviewLens)
        : params.summaryCommentId,
    );
  const close = async (outcome: OwnVerdictOutcome): Promise<void> => {
    await closeReviewVerdict({ ...params, outcome, detailsUrl: await detailsUrl() });
  };
  return {
    async pending(): Promise<number | null> {
      throwIfExecutionAborted(params.signal, {
        workItemId: params.workItemId,
        resourceKey: params.resourceKey,
      });
      if (params.leaseEpoch == null && typeof params.pool.query === "function") {
        const core = await getWorkItemCore(params.pool, params.workItemId);
        if (core != null && (isTerminalWorkStatus(core.status) || core.cancelRequestedAt != null)) {
          return null;
        }
      }
      const checkId = await ensureReviewCheckRunStarted(params.pool, params);
      if (params.commitStatusEnabled) {
        await writeOwnCommitStatus({
          ...params,
          state: "pending",
          description: "PR Agent review is in progress.",
          targetUrl: await detailsUrl(),
        });
      }
      return checkId;
    },
    close,
    async repairIfOpen() {
      const record = await getOwnVerdictCloseRecord(params.pool, params);
      if (record?.legacyClosed) return;
      if (record?.selected) {
        const checkResolved = record.checkApplied || record.checkState === "skipped-for-this-run";
        const statusResolved =
          !ownVerdictStatusApplicable(record.selected) ||
          record.statusApplied ||
          record.statusState === "skipped-for-this-run";
        if (checkResolved && statusResolved) return;
      }
      const detail = await createPublishContext(params.pool, {
        workItemId: params.workItemId,
        resourceKey: params.resourceKey,
        reviewLens: params.reviewLens,
      }).completed("check_run");
      if (
        !record?.selected &&
        !isOwnCheckOpen(detail, await ownCheckCloseIntents(params.pool, params))
      ) {
        return;
      }
      const core = await getWorkItemCore(params.pool, params.workItemId);
      const status = core ? asTerminalOwnCheckStatus(core.status) : null;
      if (!status) return;
      const outcome: OwnVerdictOutcome =
        status === "failed"
          ? { kind: "crashed" }
          : status === "cancelled"
            ? { kind: "cancelled" }
            : status === "superseded"
              ? { kind: "superseded" }
              : ownVerdictFromSummaryDetail(
                  await createPublishContext(params.pool, {
                    workItemId: params.workItemId,
                    resourceKey: params.resourceKey,
                    reviewLens: params.reviewLens,
                  }).completed("summary_comment"),
                );
      await close(outcome);
    },
  };
}

export function verificationReviewEvent(
  check: FindingCheck,
  standing: "APPROVED" | "CHANGES_REQUESTED" | undefined,
): GithubReviewEvent | undefined {
  if (check.conclusion === "success" && standing === "CHANGES_REQUESTED") return "APPROVE";
  if (check.conclusion === "failure" && standing === "APPROVED") return "REQUEST_CHANGES";
  return undefined;
}

function isTrustedResolvedThread(
  finding: {
    readonly source: "thread" | "summary";
    readonly state: "open" | "resolved";
    readonly rootCommentId?: number;
    readonly hasOwnResolutionReceipt?: boolean;
  },
  resolutionDeniedRootCommentIds: ReadonlySet<number>,
): boolean {
  if (finding.source !== "thread") return finding.state === "resolved";
  if (finding.state === "resolved") {
    return finding.hasOwnResolutionReceipt !== false;
  }
  return (
    finding.hasOwnResolutionReceipt === true &&
    finding.rootCommentId != null &&
    resolutionDeniedRootCommentIds.has(finding.rootCommentId)
  );
}

export function receiptBackedVerificationCheck(
  inventory: FindingInventory,
  checkFailSeverity: Config["review"]["checkFailSeverity"],
  resolutionDeniedRootCommentIds: ReadonlySet<number> = new Set(),
): FindingCheck {
  let blockingCount = 0;
  for (const finding of [...inventory.findings.values(), ...inventory.sameIdCopies]) {
    if (finding.severity === "unknown") continue;
    if (!isCheckFailingSeverity(finding.severity, checkFailSeverity)) continue;
    if (!isTrustedResolvedThread(finding, resolutionDeniedRootCommentIds)) {
      blockingCount += 1;
    }
  }
  if (blockingCount === 0 && inventory.completeness !== "complete") {
    return { conclusion: "neutral", blockingCount: 0 };
  }
  return {
    conclusion: blockingCount > 0 ? "failure" : "success",
    blockingCount,
  };
}

const SUMMARY_ACTION_CLAUSE_RE =
  /^(> )(?:No findings, ready to merge|\d+ open findings?, none blocks? merge|\d+ of \d+ open findings block merge|\d+ findings? blocks? merge|No blocking findings remain)(?=[.,!?\s]|$)/m;

function countOpenInventoryFindings(
  inventory: FindingInventory,
  resolutionDeniedRootCommentIds: ReadonlySet<number>,
): number {
  let openCount = 0;
  for (const finding of [...inventory.findings.values(), ...inventory.sameIdCopies]) {
    if (!isTrustedResolvedThread(finding, resolutionDeniedRootCommentIds)) {
      openCount += 1;
    }
  }
  return openCount;
}

const SUMMARY_SUPPRESS_READY_RE = /\b(?:with partial coverage|except [a-z]+|skipped|unread)\b/i;

export function refreshSummaryCommentVerdictBanner(
  body: string,
  openCount: number,
  blockingCount: number,
): string | null {
  if (!SUMMARY_ACTION_CLAUSE_RE.test(body)) return null;
  const replacement =
    openCount === 0 && SUMMARY_SUPPRESS_READY_RE.test(body)
      ? "No findings"
      : formatFindingCountClause(openCount, blockingCount);
  const updated = body.replace(SUMMARY_ACTION_CLAUSE_RE, `$1${replacement}`);
  return updated !== body ? updated : null;
}

function isPositiveTenantId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function resolveVerificationTenantScope(params: {
  readonly prSurface: PrSurface;
  readonly installationId?: number;
  readonly repoId?: number;
}): TenantScope | null {
  const surfaceIds: Record<string, unknown> = { ...params.prSurface };
  const installationId = isPositiveTenantId(params.installationId)
    ? params.installationId
    : isPositiveTenantId(surfaceIds.installationId)
      ? surfaceIds.installationId
      : undefined;
  const repoId = isPositiveTenantId(params.repoId)
    ? params.repoId
    : isPositiveTenantId(surfaceIds.repoId)
      ? surfaceIds.repoId
      : undefined;
  if (installationId == null || repoId == null) return null;
  return {
    installationId,
    repoId,
    owner: params.prSurface.owner,
    repo: params.prSurface.repo,
    prNumber: params.prSurface.prNumber,
  };
}

export type VerificationVerdictRefreshOutcome =
  | { readonly kind: "applied" }
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "failed"; readonly message: string };

export async function refreshReviewVerdictAfterVerification(params: {
  readonly cfg: {
    readonly features: Pick<Config["features"], "review" | "reviewCadence" | "commitStatus">;
    readonly review: Pick<Config["review"], "checkFailSeverity">;
  };
  readonly pool: Pool;
  readonly prSurface: PrSurface;
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly headSha: string;
  readonly leaseEpoch: number | null;
  readonly canPublish: () => Promise<boolean>;
  readonly degradation: readonly VerificationDegradationReason[];
  readonly resolutionDeniedRootCommentIds?: readonly number[];
  readonly holdingThreadMutationLock?: boolean;
  readonly botUserId?: number;
  readonly installationId?: number;
  readonly repoId?: number;
}): Promise<VerificationVerdictRefreshOutcome> {
  const { prSurface, pool, resourceKey, workItemId } = params;
  const tenantScope = resolveVerificationTenantScope(params);
  let outcome: VerificationVerdictRefreshOutcome = { kind: "applied" };
  const skip = (reason: string) => {
    outcome = { kind: "skipped", reason };
    logInfo("verification_review_verdict_skipped", { workItemId, resourceKey, reason });
  };
  const runLocked = params.holdingThreadMutationLock
    ? <T>(fn: () => Promise<T>) => fn()
    : threadMutationLock(pool, resourceKey);
  try {
    await runLocked(async () => {
      if (!(await params.canPublish())) {
        outcome = { kind: "skipped", reason: "cannot_publish" };
        return;
      }
      if (await getActiveReviewWorkItem(pool, resourceKey)) {
        skip("active_review");
        return;
      }
      const resolvedBotUserId = params.botUserId ?? surfaceBotUserId(prSurface);
      const inventory = await loadFindingInventory(prSurface, {
        renames: new Map(),
        deletedPaths: new Set(),
        ...(resolvedBotUserId != null ? { botUserId: resolvedBotUserId } : {}),
      });
      const deniedRootIds = new Set(params.resolutionDeniedRootCommentIds ?? []);
      const check = receiptBackedVerificationCheck(
        inventory,
        params.cfg.review.checkFailSeverity,
        deniedRootIds,
      );
      const conclusion = check.conclusion;
      if (conclusion === "neutral") {
        skip(`inventory_${inventory.completeness}`);
        return;
      }
      const [botLogin, reviews] = await Promise.all([
        resolvedBotUserId != null ? Promise.resolve("") : prSurface.getBotLogin(),
        prSurface.listPullRequestReviews(),
      ]);
      const standing = reviews.findLast((r) => {
        if (r.state !== "APPROVED" && r.state !== "CHANGES_REQUESTED") return false;
        if (resolvedBotUserId != null && resolvedBotUserId > 0) {
          return r.userId === resolvedBotUserId;
        }
        return r.authorLogin === botLogin;
      })?.state;
      const event = verificationReviewEvent(
        { conclusion, blockingCount: check.blockingCount },
        standing === "APPROVED" || standing === "CHANGES_REQUESTED" ? standing : undefined,
      );
      const targetEvent = event ?? (conclusion === "success" ? "APPROVE" : "REQUEST_CHANGES");
      const degradedRequestChanges =
        targetEvent === "REQUEST_CHANGES" &&
        params.degradation.every(
          (r) => r === "thread_resolution_degraded" || r === "thread_resolution_denied",
        );
      if (params.degradation.length > 0 && !degradedRequestChanges) {
        outcome = { kind: "skipped", reason: "verification_degraded" };
        logInfo("verification_review_verdict_skipped", {
          workItemId,
          resourceKey,
          reason: "verification_degraded",
          degradation: params.degradation,
        });
        return;
      }
      if (!(await params.canPublish())) {
        outcome = { kind: "skipped", reason: "cannot_publish" };
        return;
      }
      if (await getActiveReviewWorkItem(pool, resourceKey)) {
        skip("active_review");
        return;
      }
      const latestReview = await getLatestReviewVerdictState(pool, resourceKey, params.headSha);
      const decisionScope: TenantScope = tenantScope ?? {
        installationId: params.installationId ?? 0,
        repoId: params.repoId ?? 0,
        owner: prSurface.owner,
        repo: prSurface.repo,
        prNumber: prSurface.prNumber,
      };
      const ledgerFindings = [...inventory.findings.values(), ...inventory.sameIdCopies].flatMap(
        (finding) => {
          if (finding.severity === "unknown") return [];
          const resolved = isTrustedResolvedThread(finding, deniedRootIds);
          return [
            {
              id: finding.id,
              scope: decisionScope,
              fingerprint: `${finding.path}:${finding.line ?? 0}:${finding.id}`,
              path: finding.path,
              line: finding.line ?? 0,
              severity: reviewSeverityToLedgerSeverity(finding.severity),
              title: finding.title,
              status: resolved ? ("fixed" as const) : ("open" as const),
              headSha: params.headSha,
              workItemId,
              ...(finding.threadId != null ? { threadId: finding.threadId } : {}),
              updatedAt: finding.createdAt,
            },
          ];
        },
      );
      let decisionFindings: readonly LedgerFindingRecord[] = ledgerFindings;
      if (tenantScope != null) {
        const ledger = new PostgresFindingLedgerV2(pool);
        if (params.leaseEpoch != null && ledgerFindings.length > 0) {
          await ledger.upsertFindings(
            decisionScope,
            ledgerFindings,
            {
              workItemId,
              leaseEpoch: params.leaseEpoch,
            },
            { leaseWorkType: "verification" },
          );
          decisionFindings = await ledger.listFindings(decisionScope);
        } else {
          const stored = await ledger.listFindings(decisionScope);
          decisionFindings = stored.length > 0 ? stored : ledgerFindings;
        }
      }
      const authorityDecision = zeroTrustVerdictAuthority.decideStrict({
        scope: decisionScope,
        headSha: params.headSha,
        reviewedHeadSha: latestReview.outcome === "complete_published" ? params.headSha : null,
        findings: decisionFindings,
        coverage: latestReview.outcome === "complete_published" ? "full" : "partial",
        degraded: params.degradation.length > 0,
        degradationReasons: params.degradation,
        inventoryComplete: inventory.completeness === "complete",
        checkFailSeverity: params.cfg.review.checkFailSeverity,
      });
      if (conclusion === "success" && authorityDecision.verdict !== "approve") {
        skip(latestReview.outcome === "incomplete" ? "incomplete_review" : "no_review_for_head");
        return;
      }
      if (event) {
        await publishReviewVerdictEvent({
          prSurface,
          event,
          blockingCount: check.blockingCount,
          summaryUrl: inventory.summaryUrl,
          headSha: params.headSha,
          workItemId,
          pool,
          leaseEpoch: params.leaseEpoch,
          operationKey: `verification:verdict_review:${workItemId}:${params.headSha}:${event}`,
          ...(resolvedBotUserId != null ? { botUserId: resolvedBotUserId } : {}),
        });
      }
      const surfaceFailures: string[] = [];
      const canRefreshCheckAndStatus =
        conclusion === "failure" || latestReview.outcome === "complete_published";
      const checkSummary = checkRunFindingsSummary(check.blockingCount);
      if (
        canRefreshCheckAndStatus &&
        params.headSha &&
        params.headSha !== DEFERRED_HEAD_SHA &&
        hasAccess(prSurface, "checksWrite")
      ) {
        try {
          let checkRunId: number | null = latestReview.checkRunIdForHead;
          if (checkRunId == null) {
            const startedCheck =
              typeof pool.query === "function"
                ? await publishOnce<{ readonly id: number }>({
                    client: pool,
                    workItemId,
                    operationKey: `verification:check_run:${workItemId}:${params.headSha}`,
                    mutationKind: "verification_check_run_start",
                    leaseEpoch: params.leaseEpoch,
                    fence: fenceForEpoch(params.leaseEpoch),
                    detail: { headSha: params.headSha },
                    mutate: () =>
                      prSurface.startReviewCheck(params.headSha, workItemId, checkSummary),
                    decodeResult: (value) => {
                      if (
                        typeof value === "object" &&
                        value !== null &&
                        "id" in value &&
                        typeof value.id === "number"
                      ) {
                        return { id: value.id };
                      }
                      throw new Error("Invalid check run id");
                    },
                    recover: async () => {
                      const found = await prSurface.findReviewCheck(params.headSha, workItemId);
                      return found != null
                        ? { kind: "reconciled", value: { id: found.id } }
                        : { kind: "absent" };
                    },
                  })
                : await prSurface.startReviewCheck(params.headSha, workItemId, checkSummary);
            const startedId = startedCheck.id;
            checkRunId = startedId;
            if (typeof pool.query === "function") {
              try {
                await recordReviewCheckRun(pool, {
                  workItemId,
                  resourceKey,
                  reviewLens: "review",
                  githubId: startedId,
                  leaseEpoch: params.leaseEpoch,
                  detail: {
                    status: "completed",
                    headSha: params.headSha,
                    name: reviewCheckRunName(),
                    externalId: workItemId,
                    selectedOwnVerdict: {
                      conclusion,
                      summary: checkSummary,
                    },
                  },
                });
              } catch (recordError) {
                surfaceFailures.push(`check_run_record: ${errorMessage(recordError)}`);
                logCheckRunWarning("verification_check_run_record_failed", recordError, {
                  owner: prSurface.owner,
                  repo: prSurface.repo,
                  pr: prSurface.prNumber,
                });
                await prSurface.finishReviewCheck({
                  checkRunId: startedId,
                  conclusion: "cancelled",
                  summary: "Verification check superseded before recording.",
                  detailsUrl: inventory.summaryUrl,
                  name: reviewCheckRunName(),
                });
                checkRunId = null;
              }
            }
          }
          if (checkRunId != null) {
            await prSurface.finishReviewCheck({
              checkRunId,
              conclusion,
              summary: checkSummary,
              detailsUrl: inventory.summaryUrl,
              name: reviewCheckRunName(),
            });
          }
        } catch (checkError) {
          surfaceFailures.push(`check_run: ${errorMessage(checkError)}`);
          logCheckRunWarning("verification_check_run_refresh_failed", checkError, {
            owner: prSurface.owner,
            repo: prSurface.repo,
            pr: prSurface.prNumber,
          });
        }
      }
      if (
        canRefreshCheckAndStatus &&
        params.cfg.features.commitStatus &&
        params.headSha &&
        params.headSha !== DEFERRED_HEAD_SHA &&
        hasAccess(prSurface, "statusesWrite")
      ) {
        try {
          await prSurface.setReviewCommitStatus(params.headSha, {
            state: conclusion === "success" ? "success" : "failure",
            description: checkSummary,
            targetUrl: inventory.summaryUrl,
          });
        } catch (statusError) {
          surfaceFailures.push(`commit_status: ${errorMessage(statusError)}`);
          logWarn("verification_commit_status_refresh_failed", {
            workItemId,
            resourceKey,
            message: errorMessage(statusError),
          });
        }
      }
      try {
        const summaryComment = await prSurface.findProgressComment(REVIEW_SUMMARY_SENTINEL);
        if (summaryComment?.body != null) {
          const openCount = countOpenInventoryFindings(inventory, deniedRootIds);
          const updated = refreshSummaryCommentVerdictBanner(
            summaryComment.body,
            openCount,
            check.blockingCount,
          );
          if (updated != null && updated !== summaryComment.body) {
            await prSurface.editComment(summaryComment.id, updated);
          }
        }
      } catch (summaryError) {
        surfaceFailures.push(`summary_comment: ${errorMessage(summaryError)}`);
        logWarn("verification_summary_refresh_failed", {
          workItemId,
          resourceKey,
          message: errorMessage(summaryError),
        });
      }
      if (surfaceFailures.length > 0) {
        outcome = { kind: "failed", message: surfaceFailures.join("; ") };
      }
    });
  } catch (error) {
    if (isAppError(error) && error.code === "agent_work.thread_mutation_lock_timeout") {
      skip(error.code);
      return outcome;
    }
    const message = errorMessage(error);
    logWarn("verification_review_verdict_failed", {
      workItemId,
      resourceKey,
      message,
    });
    return { kind: "failed", message };
  }
  return outcome;
}
