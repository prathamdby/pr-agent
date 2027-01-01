import * as postgresPublishStore from "./operationIntentRepository.ts";
export { postgresPublishStore };
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withEpochLeaseFence } from "../db/leaseFence.ts";
import { queryOne } from "../db/postgres.ts";
import { logInfo, logWarn } from "../evlog.ts";
import { fencedWrite, fenceForEpoch, type WriteFence } from "./writeFence.ts";
import type { DESCRIPTION_PUBLISH_LENS, VERIFICATION_PUBLISH_LENS } from "../settings/index.ts";
import { ASK_PUBLISH_LENS, type AnyReviewLens } from "../settings/index.ts";
import {
  AppError,
  errorLogFields,
  isAppError,
  throwIfAborted,
  toAppError,
} from "../errors/appError.ts";
import type { AppErrorCode } from "../errors/appError.ts";
import { sanitizeLogMessage } from "../security/redact.ts";
import { type OperationIntentRow } from "./operationIntentRepository.ts";
import { findCompletedPublishRecordId } from "./publishRecordRepository.ts";
export { findCompletedPublishRecordId };
import { assertPrActorLeaseHeld } from "./prActorLease.ts";
import { isKnownNoAcceptanceMutationError } from "../github/githubErrors.ts";
import { httpStatus } from "../github/githubErrors.ts";
import { errorMessage } from "../errors/appError.ts";

export type OperationIntentContext = {
  readonly client: Pool | PoolClient;
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly leaseEpoch?: number | null;
};

export type PublishIntentStore = Pick<
  typeof postgresPublishStore,
  | "persistOperationIntent"
  | "mergeOperationIntentDetail"
  | "reconcileOperationIntent"
  | "getOperationIntent"
  | "listPendingOperationIntents"
  | "findInFlightMutatingIntent"
  | "findRetainedDescriptionSurfaceIdentity"
  | "releaseUnsentInFlightIntent"
>;

export type PublishOnceParams<T> = {
  readonly store?: PublishIntentStore;
  readonly client: Pool | PoolClient;
  readonly workItemId: string;
  readonly operationKey: string;
  readonly mutationKind: string;
  readonly detail?: Record<string, unknown>;
  readonly mutationDetail?: Record<string, unknown>;
  readonly mutate: () => Promise<T>;
  readonly decodeResult?: (value: unknown) => T;
  readonly publishRecordId?: string | null;
  readonly reconcileDetail?: Record<string, unknown> | ((result: T) => Record<string, unknown>);
  readonly recover?: (
    intent: OperationIntentRow,
    publishRecordId: string | null,
  ) => Promise<OperationIntentRecovery<unknown>>;
  readonly allowsUndefinedResult?: boolean;
  readonly isKnownNoAcceptanceError?: (error: unknown) => boolean;
  readonly leaseEpoch?: number | null;
  readonly fence: WriteFence;
  readonly signal?: AbortSignal;
  readonly delegation?: { readonly resourceKey: string; readonly reviewLens: PublishLens };
};

const operationIntentFrame = new AsyncLocalStorage<{ readonly operationKey: string }>();

export function runInOperationIntentFrame<T>(operationKey: string, fn: () => T): T {
  return operationIntentFrame.run({ operationKey }, fn);
}

export function currentOperationIntentKey(): string | undefined {
  return operationIntentFrame.getStore()?.operationKey;
}

export type OperationIntentRecovery<T> =
  | {
      readonly kind: "reconciled";
      readonly value: T;
      readonly publishRecordId?: string | null;
      readonly detail?: Record<string, unknown>;
    }
  | { readonly kind: "absent" };

export const OPERATION_INTENT_MUTATING_KEY = "__mutating";
export const OPERATION_INTENT_SEND_STARTED_KEY = "__sendStarted";
export const OPERATION_INTENT_MUTATING_EPOCH_KEY = "__mutatingEpoch";
export const OPERATION_INTENT_RESULT_KEY = "__result";

function askOperationKey(
  kind: "reply" | "failure_reply",
  resourceKey: string,
  targetCommentId?: number,
): string {
  const base = `ask:${kind}:${resourceKey}`;
  return targetCommentId == null ? base : `${base}:${targetCommentId}`;
}

export function askReplyOperationKey(resourceKey: string, targetCommentId?: number) {
  return askOperationKey("reply", resourceKey, targetCommentId);
}

export function askFailureReplyOperationKey(resourceKey: string, targetCommentId?: number) {
  return askOperationKey("failure_reply", resourceKey, targetCommentId);
}

export function descriptionPrBodyOperationKey(resourceKey: string): string {
  return `description:pr_body:${resourceKey}`;
}

export function descriptionFailureReplyOperationKey(resourceKey: string): string {
  return `description:failure_reply:${resourceKey}`;
}

export function reviewInlineBatchOperationKey(batchId: string): string {
  return `review:inline:${batchId}`;
}

export function deterministicInlineBatchId(params: {
  readonly workItemId: string;
  readonly headSha: string;
  readonly findingIds: readonly string[];
}) {
  const material = [params.workItemId, params.headSha, ...params.findingIds.toSorted()].join("\0");
  const digest = crypto.createHash("sha256").update(material).digest("hex");
  return digest.slice(0, 32);
}

export function reviewDuplicateOperationKey(step: {
  readonly kind: "duplicate_reply" | "duplicate_resolve";
  readonly duplicateId: string;
  readonly canonicalId: string;
  readonly threadId: string;
}): string {
  return `review:${step.kind}:${step.duplicateId}:${step.canonicalId}:${step.threadId}`;
}

export function reviewSummaryOperationKey(resourceKey: string, reviewLens: string): string {
  return `review:summary:${reviewLens}:${resourceKey}`;
}

export function verificationThreadOperationKey(rootCommentId: number): string {
  return `verification:thread:${rootCommentId}`;
}

export function verificationFailureReplyOperationKey(resourceKey: string): string {
  return `verification:failure_reply:${resourceKey}`;
}

export function verificationObjectionAnswerOperationKey(
  rootCommentId: number,
  objectionCommentId: number,
  updatedAt: string,
): string {
  const digest = crypto.createHash("sha256").update(updatedAt).digest("hex");
  const revision = digest.slice(0, 16);
  return `verification:objection:${rootCommentId}:${objectionCommentId}:${revision}`;
}

export function reviewCheckOperationKey(workItemId: string): string {
  return `review:check_run:${workItemId}`;
}

export function reviewCommitStatusOperationKey(
  resourceKey: string,
  headSha: string,
  state: "pending" | "success" | "failure" | "error",
): string {
  return `review:commit_status:${resourceKey}:${headSha}:${state}`;
}

export function reviewLabelsOperationKey(resourceKey: string): string {
  return `review:labels:${resourceKey}`;
}

export function reviewVerdictReviewOperationKey(workItemId: string): string {
  return `review:verdict_review:${workItemId}`;
}

export function operationIntentMarker(operationKey: string, operationInstance: string): string {
  return `<!-- pr-agent:operation-intent ${crypto
    .createHash("sha256")
    .update(`${operationKey}\0${operationInstance}`)
    .digest("hex")
    .slice(0, 24)} -->`;
}

function resolveReconcileDetail<T>(
  params: PublishOnceParams<T>,
  result?: { readonly value: unknown },
): Record<string, unknown> {
  if (typeof params.reconcileDetail !== "function") return params.reconcileDetail ?? {};
  if (result === undefined) return {};
  if (params.decodeResult === undefined)
    throw new Error("A result-dependent reconciliation requires a result decoder");
  return params.reconcileDetail(
    decodePublishResult({ ...params, decodeResult: params.decodeResult }, result.value),
  );
}

function decodePublishResult<T>(
  params: PublishOnceParams<T> & { readonly decodeResult: (value: unknown) => T },
  value: unknown,
): T;
function decodePublishResult<T>(params: PublishOnceParams<T>, value: unknown): unknown;
function decodePublishResult<T>(params: PublishOnceParams<T>, value: unknown): unknown {
  if (params.decodeResult === undefined) return value;
  try {
    return params.decodeResult(value);
  } catch (error) {
    throw unknownOutcomeError(
      params,
      "Mutation result failed validation; remutate forbidden",
      true,
      error,
    );
  }
}

function isRemoteMutationError(error: unknown): boolean {
  if (httpStatus(error) != null) return true;
  if (typeof error !== "object" || error == null) return false;
  return "response" in error && typeof error.response === "object" && error.response != null;
}

function hasStashedResult(detail: Record<string, unknown>): boolean {
  return Object.hasOwn(detail, OPERATION_INTENT_RESULT_KEY);
}

function stashedResultValue(detail: Record<string, unknown>): unknown {
  const value = detail[OPERATION_INTENT_RESULT_KEY];
  return value === null ? undefined : value;
}

function leaseEpochDetail<T>(
  params: PublishOnceParams<T>,
): { readonly leaseEpoch: number } | Record<string, never> {
  return params.leaseEpoch == null ? {} : { leaseEpoch: params.leaseEpoch };
}

function inFlightReconcileTarget<T>(params: PublishOnceParams<T>, intent: OperationIntentRow) {
  return {
    workItemId: intent.workItemId,
    operationKey: intent.operationKey,
    leaseHolderWorkItemId: params.workItemId,
    ...leaseEpochDetail(params),
  };
}

function allowsUndefinedSuccess<T>(params: PublishOnceParams<T>): boolean {
  return params.allowsUndefinedResult === true || params.recover == null;
}

async function runIntentWrite<T, R>(
  params: Pick<
    PublishOnceParams<T>,
    "store" | "client" | "workItemId" | "leaseEpoch" | "signal" | "operationKey"
  >,
  fn: (tx: Pool | PoolClient) => Promise<R>,
): Promise<R> {
  throwIfExecutionAborted(params.signal, {
    workItemId: params.workItemId,
    operationKey: params.operationKey,
  });
  if (params.store != null || typeof params.client.query !== "function") {
    if (params.leaseEpoch != null) {
      await assertPrActorLeaseHeld(params.client, params.workItemId, params.leaseEpoch);
    }
    return fn(params.client);
  }
  return withEpochLeaseFence(params.client, params.workItemId, params.leaseEpoch, fn);
}

async function finishWithStashedResult<T>(
  params: PublishOnceParams<T>,
  intent: OperationIntentRow,
): Promise<unknown> {
  const value = decodePublishResult(params, stashedResultValue(intent.detail));
  if (intent.status !== "reconciled") {
    await runIntentWrite(params, (tx) =>
      (params.store ?? postgresPublishStore).reconcileOperationIntent(tx, {
        ...inFlightReconcileTarget(params, intent),
        status: "reconciled",
        publishRecordId: params.publishRecordId,
        detail: {
          ...resolveReconcileDetail(params),
          [OPERATION_INTENT_RESULT_KEY]: intent.detail[OPERATION_INTENT_RESULT_KEY],
        },
      }),
    );
  }
  return value;
}

type RecoveryAttempt =
  | { readonly found: true; readonly value: unknown }
  | { readonly found: false };

async function recoverByExactEvidence<T>(
  params: PublishOnceParams<T>,
  intent: OperationIntentRow,
  publishRecordId: string | null,
): Promise<RecoveryAttempt> {
  if (params.recover == null)
    return {
      found: false,
    };
  let recovery: OperationIntentRecovery<unknown>;
  try {
    recovery = await params.recover(intent, publishRecordId);
  } catch (error) {
    await assertMutationReady(params);
    throw new AppError({
      domain: "operation_intent",
      kind: "recovery_failed",
      message: "Failed to reconcile an outcome-unknown GitHub mutation",
      cause: error,
      context: {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        mutationKind: params.mutationKind,
      },
    });
  }
  await assertMutationReady(params);
  if (recovery.kind !== "reconciled")
    return {
      found: false,
    };
  const value = decodePublishResult(params, recovery.value);

  const resultDetail = {
    ...resolveReconcileDetail(params, { value }),
    ...recovery.detail,
    [OPERATION_INTENT_RESULT_KEY]: recovery.value === undefined ? null : recovery.value,
  };
  await runIntentWrite(params, (tx) =>
    (params.store ?? postgresPublishStore).reconcileOperationIntent(tx, {
      ...inFlightReconcileTarget(params, intent),
      status: "reconciled",
      publishRecordId: recovery.publishRecordId ?? publishRecordId,
      detail: resultDetail,
    }),
  );
  return {
    found: true,
    value,
  };
}

async function finishVoidSuccess<T>(
  params: PublishOnceParams<T>,
  intent: OperationIntentRow,
  extraDetail: Record<string, unknown>,
  publishRecordId?: string | null,
): Promise<unknown> {
  const value = decodePublishResult(params, undefined);
  await runIntentWrite(params, (tx) =>
    (params.store ?? postgresPublishStore).reconcileOperationIntent(tx, {
      ...inFlightReconcileTarget(params, intent),
      status: "reconciled",
      publishRecordId: publishRecordId ?? params.publishRecordId,
      detail: {
        ...resolveReconcileDetail(params),
        ...extraDetail,
        [OPERATION_INTENT_RESULT_KEY]: null,
      },
    }),
  );
  return value;
}

const UNKNOWN_MUTATION_MESSAGE =
  "Mutation outcome unknown after crash between mutate() and __result; remutate forbidden";
const RECONCILED_REMUTATE_MESSAGE =
  "Reconciled mutation has no stashed result and recover cannot rebuild it; remutate forbidden";

function unknownOutcomeError<T>(
  params: PublishOnceParams<T>,
  message: string,
  terminal: boolean,
  cause?: unknown,
): AppError {
  return new AppError({
    domain: "operation_intent",
    kind: "mutation_outcome_unknown",
    message,
    cause,
    context: {
      workItemId: params.workItemId,
      operationKey: params.operationKey,
      mutationKind: params.mutationKind,
      ...(terminal ? { unknownResolution: "terminal" } : {}),
    },
  });
}

async function recoverAfterMutatingWithoutResult<T>(
  params: PublishOnceParams<T>,
  intent: OperationIntentRow,
): Promise<unknown> {
  const isForeignIntent = intent.workItemId !== params.workItemId;
  if (isForeignIntent && intent.mutationKind !== params.mutationKind) {
    throw new AppError({
      domain: "operation_intent",
      kind: "foreign_in_flight_mutation_blocked",
      message:
        "Another work item has an unrelated in-flight mutation on this resource; refusing to overwrite or skip the current operation",
      context: {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        mutationKind: params.mutationKind,
        foreignWorkItemId: intent.workItemId,
        foreignOperationKey: intent.operationKey,
        foreignMutationKind: intent.mutationKind,
      },
    });
  }
  let publishRecordId: string | null;
  try {
    publishRecordId = await findCompletedPublishRecordId(params.client, intent.workItemId, intent);
  } catch (error) {
    throw new AppError({
      domain: "operation_intent",
      kind: "publish_record_lookup_failed",
      message: "Failed to look up publish_records while recovering after __mutating",
      cause: error,
      context: {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        mutationKind: params.mutationKind,
      },
    });
  }
  let recovered: RecoveryAttempt = { found: false };
  let observationError: AppError | undefined;
  try {
    recovered = await recoverByExactEvidence(params, intent, publishRecordId);
  } catch (error) {
    if (publishRecordId == null) throw error;
    if (!isAppError(error) || error.code !== "operation_intent.recovery_failed") throw error;
    observationError = error;
  }
  if (recovered.found) return recovered.value;

  if (!isForeignIntent && publishRecordId != null && allowsUndefinedSuccess(params)) {
    return finishVoidSuccess(
      params,
      intent,
      {
        reconciledFromPublishRecord: true,
        recoveredAfterMutating: true,
      },
      publishRecordId,
    );
  }
  const resolved = await runIntentWrite(params, (tx) =>
    (params.store ?? postgresPublishStore).reconcileOperationIntent(tx, {
      ...inFlightReconcileTarget(params, intent),
      status: "outcome_unknown",
      detail: {
        ...resolveReconcileDetail(params),
        [OPERATION_INTENT_MUTATING_KEY]: false,
        ...(observationError == null ? { unknownResolution: "terminal" } : {}),
        errorCode: "operation_intent.mutation_outcome_unknown" satisfies AppErrorCode,
        errorMessage: UNKNOWN_MUTATION_MESSAGE,
      },
    }),
  );
  if (resolved === null) {
    await assertMutationReady(params);
    throw new AppError({
      domain: "operation_intent",
      kind: "reconcile_no_row",
      message: "Unknown mutation resolution returned no row",
      context: { workItemId: intent.workItemId, operationKey: intent.operationKey },
    });
  }
  throw unknownOutcomeError(
    params,
    UNKNOWN_MUTATION_MESSAGE,
    observationError == null,
    observationError,
  );
}

export function throwIfExecutionAborted(
  signal: AbortSignal | undefined,
  context: Record<string, unknown>,
) {
  throwIfAborted(signal, {
    message: "PR-surface mutation was aborted before completion",
    context,
  });
}

async function assertMutationReady<T>(params: PublishOnceParams<T>) {
  throwIfExecutionAborted(params.signal, {
    workItemId: params.workItemId,
    operationKey: params.operationKey,
  });
  if (params.leaseEpoch != null) {
    await assertPrActorLeaseHeld(params.client, params.workItemId, params.leaseEpoch);
  }
}

async function withRetainedDescriptionIdentity<T>(
  params: PublishOnceParams<T>,
): Promise<PublishOnceParams<T>> {
  if (
    params.mutationKind !== "github.pr_surface.publishDescription" ||
    params.detail?.surfaceMethod !== "publishDescription"
  )
    return params;
  await assertMutationReady(params);
  const retained = await (
    params.store ?? postgresPublishStore
  ).findRetainedDescriptionSurfaceIdentity(params.client, {
    workItemId: params.workItemId,
    operationKey: params.operationKey,
    parentOperationKey:
      typeof params.detail.parentOperationKey === "string"
        ? params.detail.parentOperationKey
        : undefined,
    operationMarker:
      typeof params.detail.operationMarker === "string" ? params.detail.operationMarker : undefined,
  });
  if (retained == null) return params;
  return {
    ...params,
    operationKey: retained.operationKey,
    detail: { ...params.detail, inputHash: retained.inputHash },
  };
}

function assertFenceAgrees<T>(params: PublishOnceParams<T>) {
  const fenceEpoch = params.fence.kind === "lease" ? params.fence.epoch : null;
  if (fenceEpoch !== (params.leaseEpoch ?? null)) {
    throw new Error("publish fence does not match leaseEpoch");
  }
}

export function publishOnce<T>(
  requested: PublishOnceParams<T> & { readonly decodeResult: (value: unknown) => T },
): Promise<T>;
export function publishOnce<T>(requested: PublishOnceParams<T>): Promise<unknown>;
export async function publishOnce<T>(requested: PublishOnceParams<T>): Promise<unknown> {
  assertFenceAgrees(requested);
  const params = await withRetainedDescriptionIdentity(requested);
  if (params.delegation == null)
    return runInOperationIntentFrame(params.operationKey, () => publishOnceBody(params));
  const parent = await runIntentWrite(params, (tx) =>
    (params.store ?? postgresPublishStore).persistOperationIntent(tx, {
      workItemId: params.workItemId,
      operationKey: params.operationKey,
      mutationKind: params.mutationKind,
      leaseEpoch: params.leaseEpoch,
      detail: { ...params.delegation, delegationEntered: false },
    }),
  );
  if (parent.status === "failed")
    await runIntentWrite(params, (tx) =>
      (params.store ?? postgresPublishStore).mergeOperationIntentDetail(tx, {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        leaseEpoch: params.leaseEpoch,
        detail: { delegationEntered: false, __mutating: false },
      }),
    );
  if (
    parent.status === "pending" &&
    parent.detail.__mutating === true &&
    parent.detail.delegationEntered === false &&
    !Object.hasOwn(parent.detail, "__result")
  ) {
    await runIntentWrite(params, (tx) =>
      (params.store ?? postgresPublishStore).reconcileOperationIntent(tx, {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        leaseEpoch: params.leaseEpoch,
        status: "failed",
        detail: { __mutating: false },
      }),
    );
  }
  return runInOperationIntentFrame(params.operationKey, () =>
    publishOnceBody({
      ...params,
      mutate: async () => {
        const marked = await runIntentWrite(params, (tx) =>
          (params.store ?? postgresPublishStore).mergeOperationIntentDetail(tx, {
            workItemId: params.workItemId,
            operationKey: params.operationKey,
            leaseEpoch: params.leaseEpoch,
            detail: { delegationEntered: true },
          }),
        );
        if (marked == null)
          throw new AppError({
            domain: "operation_intent",
            kind: "reconcile_no_row",
            message: "Own verdict delegation marker returned no row",
            context: { workItemId: params.workItemId },
          });
        return params.mutate();
      },
    }),
  );
}

async function publishOnceBody<T>(params: PublishOnceParams<T>): Promise<unknown> {
  await assertMutationReady(params);
  const intent = await runIntentWrite(params, (tx) =>
    (params.store ?? postgresPublishStore).persistOperationIntent(tx, {
      workItemId: params.workItemId,
      operationKey: params.operationKey,
      mutationKind: params.mutationKind,
      ...leaseEpochDetail(params),
      detail: params.detail,
    }),
  );
  await assertMutationReady(params);

  if (hasStashedResult(intent.detail)) {
    return finishWithStashedResult(params, intent);
  }

  if (intent.status === "outcome_unknown" && intent.detail.unknownResolution === "terminal") {
    throw unknownOutcomeError(params, UNKNOWN_MUTATION_MESSAGE, true);
  }

  if (intent.status === "reconciled") {
    const recovered = await recoverByExactEvidence(params, intent, null);
    if (recovered.found) return recovered.value;
    if (allowsUndefinedSuccess(params)) {
      return finishVoidSuccess(params, intent, {}, intent.publishRecordId);
    }
    throw unknownOutcomeError(params, RECONCILED_REMUTATE_MESSAGE, true);
  }

  if (intent.status === "outcome_unknown") {
    return recoverAfterMutatingWithoutResult(params, intent);
  }

  const inFlight = await (params.store ?? postgresPublishStore).findInFlightMutatingIntent(
    params.client,
    { workItemId: params.workItemId, operationKey: params.operationKey },
  );
  if (inFlight != null) {
    return recoverAfterMutatingWithoutResult(params, inFlight);
  }

  const claimedMutating = await runIntentWrite(params, (tx) =>
    (params.store ?? postgresPublishStore).mergeOperationIntentDetail(tx, {
      workItemId: params.workItemId,
      operationKey: params.operationKey,
      ...leaseEpochDetail(params),
      requireUnclaimedMutating: true,
      detail: {
        ...params.mutationDetail,
        [OPERATION_INTENT_MUTATING_KEY]: true,
        [OPERATION_INTENT_SEND_STARTED_KEY]: false,
        ...(params.leaseEpoch != null
          ? { [OPERATION_INTENT_MUTATING_EPOCH_KEY]: params.leaseEpoch }
          : {}),
      },
    }),
  );
  if (claimedMutating == null) {
    const raced = await (params.store ?? postgresPublishStore).findInFlightMutatingIntent(
      params.client,
      { workItemId: params.workItemId, operationKey: params.operationKey },
    );
    if (raced != null) {
      return recoverAfterMutatingWithoutResult(params, raced);
    }
    await assertMutationReady(params);
    throw unknownOutcomeError(params, UNKNOWN_MUTATION_MESSAGE, true);
  }

  let mutateSucceeded = false;
  let sendStarted = false;
  try {
    await assertMutationReady(params);
    const marked = await runIntentWrite(params, (tx) =>
      (params.store ?? postgresPublishStore).mergeOperationIntentDetail(tx, {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        ...leaseEpochDetail(params),
        detail: { [OPERATION_INTENT_SEND_STARTED_KEY]: true },
      }),
    );
    if (marked == null) {
      if (params.leaseEpoch != null) {
        throw new AppError({
          domain: "agent_work",
          kind: "pr_actor_lease_lost",
          message: "PR actor lease is no longer held by this execution",
          context: { workItemId: params.workItemId, leaseEpoch: params.leaseEpoch },
        });
      }
      throw unknownOutcomeError(params, UNKNOWN_MUTATION_MESSAGE, true);
    }
    sendStarted = true;
    const result = await params.mutate();
    mutateSucceeded = true;
    decodePublishResult(params, result);
    await assertMutationReady(params);
    const resultDetail = {
      ...resolveReconcileDetail(params, { value: result }),
      [OPERATION_INTENT_RESULT_KEY]: result === undefined ? null : result,
    };
    await runIntentWrite(params, async (tx) => {
      await (params.store ?? postgresPublishStore).mergeOperationIntentDetail(tx, {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        ...leaseEpochDetail(params),
        detail: resultDetail,
      });
      await (params.store ?? postgresPublishStore).reconcileOperationIntent(tx, {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        status: "reconciled",
        publishRecordId: params.publishRecordId,
        ...leaseEpochDetail(params),
        detail: resultDetail,
      });
    });
    return result;
  } catch (error) {
    const knownNoAcceptance =
      params.isKnownNoAcceptanceError?.(error) ?? isKnownNoAcceptanceMutationError(error);
    if (
      (!sendStarted || knownNoAcceptance) &&
      !mutateSucceeded &&
      ((params.leaseEpoch == null && !sendStarted) ||
        (params.leaseEpoch != null &&
          isAppError(error) &&
          error.code === "agent_work.pr_actor_lease_lost"))
    ) {
      try {
        await (params.store ?? postgresPublishStore).releaseUnsentInFlightIntent(params.client, {
          workItemId: params.workItemId,
          operationKey: params.operationKey,
          leaseEpoch: params.leaseEpoch ?? null,
          ...(knownNoAcceptance ? { allowAfterSendStart: true } : {}),
        });
      } catch (releaseError) {
        logWarn("operation_intent_unsent_release_failed", {
          workItemId: params.workItemId,
          operationKey: params.operationKey,
          message: errorMessage(releaseError),
        });
      }
      if (isAppError(error) && error.code === "agent_work.pr_actor_lease_lost") {
        throw error;
      }
    }
    if (!mutateSucceeded) {
      if (!knownNoAcceptance && (params.recover != null || isRemoteMutationError(error))) {
        const intentForRecovery = await runIntentWrite(params, (tx) =>
          (params.store ?? postgresPublishStore).persistOperationIntent(tx, {
            workItemId: params.workItemId,
            operationKey: params.operationKey,
            mutationKind: params.mutationKind,
            ...leaseEpochDetail(params),
            detail: params.detail,
          }),
        );
        const recovered = await recoverByExactEvidence(params, intentForRecovery, null);
        if (recovered.found) return recovered.value;
      }
      await runIntentWrite(params, (tx) =>
        (params.store ?? postgresPublishStore).reconcileOperationIntent(tx, {
          workItemId: params.workItemId,
          operationKey: params.operationKey,
          status: knownNoAcceptance ? "failed" : "outcome_unknown",
          ...leaseEpochDetail(params),
          detail: {
            ...resolveReconcileDetail(params),
            [OPERATION_INTENT_MUTATING_KEY]: false,
            ...(knownNoAcceptance ? { [OPERATION_INTENT_SEND_STARTED_KEY]: false } : {}),
            errorCode: knownNoAcceptance
              ? ("operation_intent.mutation_failed" satisfies AppErrorCode)
              : ("operation_intent.mutation_outcome_unknown" satisfies AppErrorCode),
            errorMessage: sanitizeLogMessage(errorMessage(error)),
          },
        }),
      );
    }
    if (isAppError(error)) throw error;
    throw toAppError(error, {
      domain: "operation_intent",
      kind: !mutateSucceeded && knownNoAcceptance ? "mutation_failed" : "mutation_outcome_unknown",
      context: {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
        mutationKind: params.mutationKind,
      },
    });
  }
}

export type PublishLens =
  | AnyReviewLens
  | typeof DESCRIPTION_PUBLISH_LENS
  | typeof ASK_PUBLISH_LENS
  | typeof VERIFICATION_PUBLISH_LENS;
type SharedPublishLens = Exclude<PublishLens, typeof ASK_PUBLISH_LENS>;
export type PublishStep = keyof typeof publishStepSpecs;
type SharedPublishStep = Exclude<PublishStep, "ask_reply" | "check_run">;
type AskPublishStep = Extract<PublishStep, "ask_reply">;

async function getLatestCompletedPublishStepDetail(
  pool: Pool | PoolClient,
  resourceKey: string,
  reviewLens: PublishLens,
  step: PublishStep,
): Promise<Record<string, unknown> | null> {
  const row = await queryOne<{ detail: Record<string, unknown> | null }>(
    pool,
    `SELECT detail
		   FROM publish_records
		  WHERE resource_key = $1
		    AND review_lens = $2
		    AND step = $3
		    AND status = 'completed'
		  ORDER BY updated_at DESC
		  LIMIT 1`,
    [resourceKey, reviewLens, step],
  );
  return row?.detail ?? null;
}

async function getCompletedPublishStepDetail(
  pool: Pool | PoolClient,
  workItemId: string,
  resourceKey: string,
  reviewLens: PublishLens,
  step: PublishStep,
): Promise<Record<string, unknown> | null> {
  const row = await queryOne<{ detail: Record<string, unknown> | null }>(
    pool,
    `SELECT detail
		   FROM publish_records
		  WHERE work_item_id = $1
		    AND resource_key = $2
		    AND review_lens = $3
		    AND step = $4
		    AND status = 'completed'
		  LIMIT 1`,
    [workItemId, resourceKey, reviewLens, step],
  );
  return row?.detail ?? null;
}

async function getCompletedPublishStepDetailWithoutNewerStep(
  pool: Pool | PoolClient,
  resourceKey: string,
  reviewLens: PublishLens,
  step: PublishStep,
  newerStep: PublishStep,
): Promise<Record<string, unknown> | null> {
  const row = await queryOne<{ detail: Record<string, unknown> | null }>(
    pool,
    `SELECT current_step.detail
       FROM publish_records current_step
      WHERE current_step.resource_key = $1
        AND current_step.review_lens = $2
        AND current_step.step = $3
        AND current_step.status = 'completed'
        AND NOT EXISTS (
          SELECT 1
            FROM publish_records newer_step
           WHERE newer_step.resource_key = current_step.resource_key
             AND newer_step.review_lens = current_step.review_lens
             AND newer_step.step = $4
             AND newer_step.status = 'completed'
             AND newer_step.updated_at >= current_step.updated_at
        )
      ORDER BY current_step.updated_at DESC
      LIMIT 1`,
    [resourceKey, reviewLens, step, newerStep],
  );
  return row?.detail ?? null;
}

async function recordPublishStep(
  pool: Pool | PoolClient,
  params: {
    workItemId: string;
    resourceKey: string;
    reviewLens: SharedPublishLens;
    step: SharedPublishStep;
    githubId?: string | number;
    detail?: Record<string, unknown>;
    leaseEpoch: number | null;
  },
) {
  const detail =
    publishStepSpecs[params.step].merge === "batches" && typeof params.detail?.batchId === "string"
      ? { batches: [params.detail] }
      : (params.detail ?? {});
  const result = await withEpochLeaseFence(pool, params.workItemId, params.leaseEpoch, (tx) =>
    fencedWrite(
      tx,
      params.workItemId,
      params.leaseEpoch,
      { before: false, rejected: (written) => (written.rowCount ?? 0) === 0 },
      () =>
        tx.query(
          `INSERT INTO publish_records (
             id, work_item_id, resource_key, review_lens, step, github_id,
             status, lease_epoch, detail, installation_id, repo_id
           )
         SELECT $1, $2, $3, $4, $5, $6, 'completed', $7, $8::jsonb,
                awi.installation_id, awi.repo_id
           FROM (SELECT 1) AS _seed
           LEFT JOIN agent_work_items AS awi ON awi.id = $2
          WHERE $7::bigint IS NULL OR EXISTS (
            SELECT 1 FROM pr_actor_leases
             WHERE work_item_id = $2 AND lease_epoch = $7
               AND expires_at > now()
          )
					 ON CONFLICT (resource_key, review_lens, step) WHERE review_lens <> 'ask' AND step <> 'check_run'
				 DO UPDATE SET work_item_id = EXCLUDED.work_item_id,
				               github_id = EXCLUDED.github_id,
				               status = 'completed',
				               lease_epoch = COALESCE(EXCLUDED.lease_epoch, publish_records.lease_epoch),
				               installation_id = COALESCE(EXCLUDED.installation_id, publish_records.installation_id),
				               repo_id = COALESCE(EXCLUDED.repo_id, publish_records.repo_id),
			               detail = CASE
			                 WHEN EXCLUDED.step = 'inline_review'
                         AND jsonb_typeof(EXCLUDED.detail->'batches') = 'array'
                    THEN jsonb_set(
                      COALESCE(publish_records.detail, '{}'::jsonb),
                      '{batches}',
                      CASE
                        WHEN COALESCE(publish_records.detail->'batches', '[]'::jsonb) @>
                             jsonb_build_array(jsonb_build_object(
                               'batchId', EXCLUDED.detail #>> '{batches,0,batchId}'
                             ))
                        THEN COALESCE(publish_records.detail->'batches', '[]'::jsonb)
                        ELSE COALESCE(publish_records.detail->'batches', '[]'::jsonb) ||
                             (EXCLUDED.detail->'batches')
                      END,
                      true
                    )
                    WHEN EXCLUDED.step = 'progress_comment'
                    THEN COALESCE(publish_records.detail, '{}'::jsonb) || EXCLUDED.detail
                    ELSE EXCLUDED.detail
                  END,
                   updated_at = now()
             WHERE (publish_records.step <> 'progress_comment'
                OR publish_records.work_item_id = EXCLUDED.work_item_id)
               AND (EXCLUDED.lease_epoch IS NULL OR EXISTS (
                 SELECT 1 FROM pr_actor_leases
                  WHERE work_item_id = EXCLUDED.work_item_id
                    AND lease_epoch = EXCLUDED.lease_epoch
                    AND expires_at > now()
               ))`,
          [
            crypto.randomUUID(),
            params.workItemId,
            params.resourceKey,
            params.reviewLens,
            params.step,
            params.githubId == null ? null : String(params.githubId),
            params.leaseEpoch,
            JSON.stringify(detail),
          ],
        ),
    ),
  );
  if ((result.rowCount ?? 0) === 0 && params.step === "progress_comment") {
    const error = new AppError({
      domain: "agent_work",
      kind: "progress_comment_ownership_conflict",
      message: "Progress comment publish record was rejected by its ownership gate",
      context: {
        workItemId: params.workItemId,
        resourceKey: params.resourceKey,
        reviewLens: params.reviewLens,
        leaseEpoch: params.leaseEpoch,
        rowCount: result.rowCount ?? 0,
        ...(params.githubId != null ? { githubId: params.githubId } : {}),
      },
    });
    logWarn("review_progress_publish_record_conflict", errorLogFields(error));
    throw error;
  }
}

async function recordAskPublishStep(
  pool: Pool | PoolClient,
  params: {
    workItemId: string;
    resourceKey: string;
    step: AskPublishStep;
    githubId?: string | number;
    detail?: Record<string, unknown>;
    leaseEpoch: number | null;
  },
) {
  await withEpochLeaseFence(pool, params.workItemId, params.leaseEpoch, (tx) =>
    fencedWrite(
      tx,
      params.workItemId,
      params.leaseEpoch,
      { before: false, rejected: (written) => (written.rowCount ?? 0) === 0 },
      () =>
        tx.query(
          `INSERT INTO publish_records (
             id, work_item_id, resource_key, review_lens, step, github_id,
             status, lease_epoch, detail, installation_id, repo_id
           )
         SELECT $1, $2, $3, $4, $5, $6, 'completed', $7, $8::jsonb,
                awi.installation_id, awi.repo_id
           FROM (SELECT 1) AS _seed
           LEFT JOIN agent_work_items AS awi ON awi.id = $2
          WHERE $7::bigint IS NULL OR EXISTS (
            SELECT 1 FROM pr_actor_leases
             WHERE work_item_id = $2 AND lease_epoch = $7
               AND expires_at > now()
          )
				 ON CONFLICT (work_item_id, review_lens, step) WHERE review_lens = 'ask'
				 DO UPDATE SET resource_key = EXCLUDED.resource_key,
				               github_id = EXCLUDED.github_id,
				               status = 'completed',
				               lease_epoch = COALESCE(EXCLUDED.lease_epoch, publish_records.lease_epoch),
				               installation_id = COALESCE(EXCLUDED.installation_id, publish_records.installation_id),
				               repo_id = COALESCE(EXCLUDED.repo_id, publish_records.repo_id),
				               detail = EXCLUDED.detail,
			               updated_at = now()`,
          [
            crypto.randomUUID(),
            params.workItemId,
            params.resourceKey,
            ASK_PUBLISH_LENS,
            params.step,
            params.githubId == null ? null : String(params.githubId),
            params.leaseEpoch,
            JSON.stringify(params.detail ?? {}),
          ],
        ),
    ),
  );
}

export const publishStepSpecs = {
  progress_comment: { scope: "resource", merge: "progress" },
  inline_review: { scope: "resource", merge: "batches" },
  summary_comment: { scope: "resource", merge: "replace" },
  summary_comment_claim: { scope: "resource", merge: "replace" },
  check_run: { scope: "work", merge: "replace" },
  labels: { scope: "resource", merge: "replace" },
  pr_body: { scope: "resource", merge: "replace" },
  ask_reply: { scope: "work", merge: "replace" },
  triage_push: { scope: "resource", merge: "replace" },
  triage_thread_actions: { scope: "resource", merge: "replace" },
  triage_report: { scope: "resource", merge: "replace" },
  triage_preview: { scope: "resource", merge: "replace" },
  verification_thread_actions: { scope: "resource", merge: "replace" },
  ci_cell: { scope: "resource", merge: "replace" },
  commit_status: { scope: "resource", merge: "replace" },
  verification_failure: { scope: "resource", merge: "replace" },
} as const satisfies Record<string, PublishStepSpec>;

export type PublishStepSpec = {
  readonly scope: "resource" | "work";
  readonly merge: "progress" | "batches" | "replace";
};

export type CompletionRecord = {
  readonly step: Exclude<PublishStep, "check_run">;
  readonly githubId?: string | number;
  readonly detail?: Record<string, unknown>;
};
export type PublicationIdentity = {
  readonly workItemId?: string;
  readonly resourceKey: string;
  readonly reviewLens: PublishLens;
  readonly leaseEpoch?: number | null;
  readonly store?: PublishIntentStore;
} & Partial<CompletionRecord>;

export type PublishRecordStore = {
  readonly completed: typeof getCompletedPublishStepDetail;
  readonly latest: typeof getLatestCompletedPublishStepDetail;
  readonly withoutNewer: typeof getCompletedPublishStepDetailWithoutNewerStep;
  readonly write: (
    client: Pool | PoolClient,
    identity: PublicationIdentity &
      CompletionRecord & { readonly workItemId: string; readonly leaseEpoch: number | null },
  ) => Promise<void>;
};

export const postgresPublishRecords: PublishRecordStore = {
  completed: getCompletedPublishStepDetail,
  latest: getLatestCompletedPublishStepDetail,
  withoutNewer: getCompletedPublishStepDetailWithoutNewerStep,
  write: async (client, identity) => {
    if (identity.step === "ask_reply") {
      if (identity.reviewLens !== ASK_PUBLISH_LENS)
        throw new AppError({
          domain: "agent_work",
          kind: "publish_lens_mismatch",
          message: "Ask completion requires the ask lens",
        });
      await recordAskPublishStep(client, { ...identity, step: identity.step });
    } else {
      if (identity.reviewLens === ASK_PUBLISH_LENS)
        throw new AppError({
          domain: "agent_work",
          kind: "publish_lens_mismatch",
          message: "Shared completion cannot use the ask lens",
        });
      await recordPublishStep(client, {
        ...identity,
        step: identity.step,
        reviewLens: identity.reviewLens,
      });
    }
  },
};

export function createPublishContext(
  client: Pool | PoolClient,
  identity: PublicationIdentity,
  records: PublishRecordStore = postgresPublishRecords,
) {
  const workItemId = () => {
    if (identity.workItemId == null)
      throw new AppError({
        domain: "agent_work",
        kind: "publish_owner_missing",
        message: "Publication requires a work-item owner",
      });
    return identity.workItemId;
  };
  const completed = (step: PublishStep) =>
    records.completed(client, workItemId(), identity.resourceKey, identity.reviewLens, step);
  const record = async (input?: CompletionRecord) => {
    const value = input ?? identity;
    if (value.step == null)
      throw new AppError({
        domain: "agent_work",
        kind: "publish_owner_missing",
        message: "Publication requires a step",
      });
    if (identity.leaseEpoch === undefined)
      throw new AppError({
        domain: "agent_work",
        kind: "publish_owner_missing",
        message: "Publication requires a step and explicit lease epoch",
      });
    await records.write(client, {
      ...identity,
      ...value,
      step: value.step,
      workItemId: workItemId(),
      leaseEpoch: identity.leaseEpoch,
    });
  };
  return {
    completed,
    intent: (operationKey: string) =>
      (identity.store ?? postgresPublishStore).getOperationIntent(
        client,
        workItemId(),
        operationKey,
      ),
    once: <T>(
      params: Omit<
        PublishOnceParams<T>,
        "client" | "workItemId" | "leaseEpoch" | "fence" | "store"
      >,
    ) =>
      publishOnce({
        ...params,
        client,
        workItemId: workItemId(),
        leaseEpoch: identity.leaseEpoch,
        fence: fenceForEpoch(identity.leaseEpoch),
        store: identity.store,
      }),
    failClosed: async (intent: OperationIntentRow) => {
      const params = {
        client,
        workItemId: workItemId(),
        operationKey: intent.operationKey,
        mutationKind: intent.mutationKind,
        leaseEpoch: identity.leaseEpoch,
        fence: fenceForEpoch(identity.leaseEpoch),
        store: identity.store,
        mutate: async () => undefined,
      };
      await assertMutationReady(params);
      if (intent.detail.unknownResolution === "terminal")
        throw unknownOutcomeError(params, UNKNOWN_MUTATION_MESSAGE, true);
      const resolved = await runIntentWrite(params, (tx) =>
        (identity.store ?? postgresPublishStore).reconcileOperationIntent(tx, {
          workItemId: workItemId(),
          operationKey: intent.operationKey,
          leaseEpoch: identity.leaseEpoch,
          status: "outcome_unknown",
          detail: {
            __mutating: false,
            unknownResolution: "terminal",
            errorCode: "operation_intent.mutation_outcome_unknown" satisfies AppErrorCode,
            errorMessage: UNKNOWN_MUTATION_MESSAGE,
          },
        }),
      );
      if (resolved == null) {
        await assertMutationReady(params);
        throw new AppError({
          domain: "operation_intent",
          kind: "reconcile_no_row",
          message: "Unknown mutation resolution returned no row",
          context: { workItemId: workItemId(), operationKey: intent.operationKey },
        });
      }
      throw unknownOutcomeError(
        params,
        resolved.status === "reconciled" ? RECONCILED_REMUTATE_MESSAGE : UNKNOWN_MUTATION_MESSAGE,
        true,
      );
    },
    adopt: async (params: {
      readonly operationKey: string;
      readonly mutationKind: string;
      readonly result: unknown;
      readonly detail: Record<string, unknown>;
      readonly hasUsableResult: (detail: Record<string, unknown>) => boolean;
    }) => {
      const ownerWorkItemId = workItemId();
      const adoptParams = {
        store: identity.store,
        client,
        workItemId: ownerWorkItemId,
        operationKey: params.operationKey,
        leaseEpoch: identity.leaseEpoch,
      };
      const intent = await (identity.store ?? postgresPublishStore).getOperationIntent(
        client,
        ownerWorkItemId,
        params.operationKey,
      );
      if (intent == null) {
        await runIntentWrite(adoptParams, (tx) =>
          (identity.store ?? postgresPublishStore).persistOperationIntent(tx, {
            workItemId: ownerWorkItemId,
            operationKey: params.operationKey,
            mutationKind: params.mutationKind,
            ...(identity.leaseEpoch != null ? { leaseEpoch: identity.leaseEpoch } : {}),
            detail: {
              step: identity.step,
              resourceKey: identity.resourceKey,
              reviewLens: identity.reviewLens,
              ...params.detail,
              __result: params.result,
            },
          }),
        );
        return;
      }
      if (params.hasUsableResult(intent.detail)) return;
      if (intent.status === "outcome_unknown") {
        await runIntentWrite(adoptParams, (tx) =>
          (identity.store ?? postgresPublishStore).reconcileOperationIntent(tx, {
            workItemId: ownerWorkItemId,
            operationKey: params.operationKey,
            ...(identity.leaseEpoch != null ? { leaseEpoch: identity.leaseEpoch } : {}),
            status: "reconciled",
            detail: { __result: params.result, ...params.detail, recoveredAfterMutating: true },
          }),
        );
        return;
      }
      if (intent.status === "pending")
        await runIntentWrite(adoptParams, (tx) =>
          (identity.store ?? postgresPublishStore).mergeOperationIntentDetail(tx, {
            workItemId: ownerWorkItemId,
            operationKey: params.operationKey,
            ...(identity.leaseEpoch != null ? { leaseEpoch: identity.leaseEpoch } : {}),
            detail: { __result: params.result, ...params.detail },
          }),
        );
    },
    latest: (step: PublishStep) =>
      records.latest(client, identity.resourceKey, identity.reviewLens, step),
    withoutNewer: (step: PublishStep, newerStep: PublishStep) =>
      records.withoutNewer(client, identity.resourceKey, identity.reviewLens, step, newerStep),
    record,
    actedThreads: async (step: "triage_thread_actions" | "verification_thread_actions") => {
      const detail = await completed(step);
      const ids = detail?.actedThreadIds;
      return Array.isArray(ids) ? ids.filter((id): id is number => Number.isInteger(id)) : [];
    },
    recordActedThreads: (
      step: "triage_thread_actions" | "verification_thread_actions",
      actedThreadIds: readonly number[],
    ) => record({ step, detail: { actedThreadIds } }),
  };
}

type ReconcilePendingIntentsResult = {
  readonly reconciled: number;
  readonly stillPending: number;
};

export async function reconcilePendingIntents(
  client: Pool | PoolClient,
  workItemId: string,
  leaseEpoch?: number | null,
): Promise<ReconcilePendingIntentsResult> {
  const pending = await postgresPublishStore.listPendingOperationIntents(client, workItemId);
  let reconciled = 0;

  for (const intent of pending) {
    const publishRecordId = await findCompletedPublishRecordId(client, workItemId, intent);
    if (publishRecordId == null) continue;

    const row = await withEpochLeaseFence(client, workItemId, leaseEpoch, (tx) =>
      postgresPublishStore.reconcileOperationIntent(tx, {
        workItemId,
        operationKey: intent.operationKey,
        status: "reconciled",
        publishRecordId,
        leaseEpoch,
        detail: { reconciledFromPublishRecord: true },
      }),
    );
    if (row != null) reconciled += 1;
  }

  const stillPending = pending.length - reconciled;
  if (reconciled > 0) {
    logInfo("operation_intents_reconciled", {
      workItemId,
      reconciled,
      stillPending,
    });
  }

  return { reconciled, stillPending };
}
