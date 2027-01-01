import type { PgBoss } from "pg-boss";
import { errorMessage } from "../../errors/appError.ts";
import { logWarn } from "../../evlog.ts";
import type { PrConversationComment } from "../../github/prSurface.ts";
import { parseVerificationFailureReason, type VerificationFailureReason } from "../../review/ci.ts";
import { parseReviewMetaFromCommentBody } from "../../review/run/reviewRender.ts";
import {
  LEGACY_REVIEW_SUMMARY_SENTINELS,
  REVIEW_SUMMARY_SENTINEL,
  VERIFICATION_FAILURE_END,
  VERIFICATION_FAILURE_START,
} from "../../settings/index.ts";
import {
  advancePrHeadCiRevisionForVerificationSignal,
  isEffectiveVerificationSignalTransition,
  requestHeadCiProjection,
  type VerificationSignalPrior,
} from "../../agentWork/prHeadCiState.ts";
import {
  clearVerificationFailureSignalFromLedger,
  upsertVerificationFailureSignal,
  type VerificationFailureSignal,
} from "../../agentWork/verificationThreadLedger.ts";
import { createPublishContext } from "../../agentWork/publishOnce.ts";
import * as v from "valibot";
import type { Pool } from "pg";
import { withTransaction } from "../../db/postgres.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import { findCommentIdByMarker } from "../../github/prSurface.ts";
import { isKnownNoAcceptanceMutationError } from "../../github/githubErrors.ts";
import type {
  ReviewThreadResolution,
  ReviewThreadSnapshot,
} from "../../github/reviewThreadResolution.ts";
import { logInfo } from "../../evlog.ts";
import { redactReviewText } from "../../review/findingPipeline.ts";
import {
  renderPolicySuggestionForDismissed,
  type RepoPolicyResult,
} from "../../review/repoPolicy.ts";
import {
  appendRootResolutionReceipt,
  unpostedResolutionReceipt,
} from "../../review/findingMarker.ts";
import { threadMutationLock } from "../../review/findingMarker.ts";
import type { BotFindingThread, FindingObjection } from "../../review/run/reviewPriorFeedback.ts";
import {
  commentCarriesObjectionAnswer,
  isBotAuthor,
  renderObjectionAnswerMarker,
  withoutObjectionAnswerMarkers,
} from "../../review/findingMarker.ts";
import type {
  VerificationObjectionDecision,
  VerificationPayload,
  VerificationVerdict,
} from "../../review/verificationSchema.ts";
import { VERIFICATION_STUB_MARKER, VERIFICATION_PUBLISH_LENS } from "../../settings/index.ts";
import {
  loadVerificationThreadLedger,
  saveVerificationThreadLedger,
  upsertVerificationThreadState,
  matchesVerificationThreadCompletion,
  parseVerificationThreadLedger,
  type VerificationObjectionJournalEntry,
  type VerificationThreadLedger,
  type VerificationThreadState,
  type VerificationThreadCompletion,
} from "../../agentWork/verificationThreadLedger.ts";
import {
  operationIntentMarker,
  verificationObjectionAnswerOperationKey,
  verificationThreadOperationKey,
  publishOnce,
  type OperationIntentRecovery,
} from "../../agentWork/publishOnce.ts";
import {
  getOperationIntent,
  type OperationIntentRow,
} from "../../agentWork/operationIntentRepository.ts";
import { AppError, isAppError } from "../../errors/appError.ts";
import { isRecord } from "../../util/typeGuards.ts";
import type { VerificationDegradationReason } from "../../agentWork/verificationThreadLedger.ts";
import type { DurableExecutionResult } from "../../agentWork/durableJob.ts";
import { fenceForEpoch } from "../../agentWork/writeFence.ts";

type PublishVerificationParams = {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly installationId: number;
  readonly prSurface: PrSurface;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly inventory: readonly BotFindingThread[];
  readonly resolutionByRootCommentId: ReadonlyMap<number, ReviewThreadResolution>;
  readonly payload: VerificationPayload;
  readonly changedFilePaths: readonly string[];
  readonly changedFilePathsTruncated?: boolean;
  readonly changedMembershipComplete?: boolean;
  readonly policyResult: RepoPolicyResult;
  readonly leaseEpoch: number | null;
  readonly botUserId?: number;
};

function withStubMarker(body: string, operationMarker?: string): string {
  const marked = body.includes(VERIFICATION_STUB_MARKER)
    ? body
    : `${VERIFICATION_STUB_MARKER}\n${body}`;
  return operationMarker == null || marked.includes(operationMarker)
    ? marked
    : `${marked}\n${operationMarker}`;
}

function terminalSuccessStubBody(
  _verdict: Extract<VerificationVerdict, { verdict: "fixed" }>,
  operationMarker?: string,
): string {
  return withStubMarker(redactReviewText("**Verification**: Fixed"), operationMarker);
}

function dismissedReplyBody(
  verdict: Extract<VerificationVerdict, { verdict: "dismissed" }>,
  thread: BotFindingThread,
  policyResult: RepoPolicyResult,
  operationMarker?: string,
): string {
  const evidence = redactReviewText(`**Verification**: Dismissed - ${verdict.evidence}`);
  const suggestion = renderPolicySuggestionForDismissed({
    filePath: thread.path,
    dismissalEvidence: verdict.evidence,
    policyResult,
  });
  return withStubMarker(`${evidence}\n\nSuggested policy entry:\n\n${suggestion}`, operationMarker);
}

async function recoverVerificationMutation(params: {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly headSha: string;
  readonly verdict: VerificationVerdict["verdict"];
  readonly intent: OperationIntentRow;
  readonly publishRecordId: string | null;
  readonly prSurface: PrSurface;
  readonly marker: string;
  readonly rootCommentId: number;
  readonly requiresResolved: boolean;
  readonly requiresUnresolved?: boolean;
  readonly requiresStub: boolean;
  readonly stubCommentId?: number;
  readonly threadNodeId?: string;
  readonly expectedBody: string;
  readonly botUserId: number;
}): Promise<OperationIntentRecovery<number | undefined>> {
  if (params.publishRecordId != null) {
    const { rows } = await params.pool.query<{ detail: unknown }>(
      `SELECT detail FROM publish_records WHERE id = $1 AND work_item_id = $2
        AND review_lens = $3 AND step = 'verification_thread_actions' AND status = 'completed'`,
      [params.publishRecordId, params.workItemId, VERIFICATION_PUBLISH_LENS],
    );
    const receipt = parseVerificationThreadLedger(rows[0]?.detail).threads[
      String(params.rootCommentId)
    ]?.completion;
    if (
      matchesVerificationThreadCompletion(receipt, {
        workItemId: params.workItemId,
        operationKey: params.intent.operationKey,
        headSha: params.headSha,
        verdict: params.verdict,
        requiresStub: params.requiresStub,
      })
    ) {
      return { kind: "reconciled", value: receipt?.stubCommentId };
    }
  }
  const childEvidenceMatches =
    params.intent.detail.headSha === params.headSha &&
    params.intent.detail.verdict === params.verdict &&
    typeof params.intent.detail.requiresStub === "boolean";
  const { rows } = childEvidenceMatches
    ? await params.pool.query<{
        operation_key: string;
        mutation_kind: string;
        detail: Record<string, unknown>;
      }>(
        `SELECT operation_key, mutation_kind, detail FROM operation_intents
      WHERE work_item_id = $1 AND detail->>'parentOperationKey' = $2
        AND detail ? '__result'
      LIMIT 16`,
        [params.workItemId, params.intent.operationKey],
      )
    : { rows: [] };
  let stubCommentId: number | undefined;
  let stubProven = !params.requiresStub;
  let resolved = !params.requiresResolved;
  let unresolved = !params.requiresUnresolved;
  for (const child of rows) {
    const detail = child.detail;
    if (!isRecord(detail)) continue;
    const method = detail.surfaceMethod;
    if (
      typeof method !== "string" ||
      typeof detail.inputHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(detail.inputHash) ||
      detail.parentOperationKey !== params.intent.operationKey ||
      child.operation_key !==
        `${params.intent.operationKey}:surface:${method}:${detail.inputHash}` ||
      child.mutation_kind !== `github.pr_surface.${method}`
    )
      continue;
    if (
      method === "resolveInlineReviewThread" &&
      detail.threadId === params.threadNodeId &&
      detail.__result === null
    )
      resolved = true;
    if (
      method === "unresolveInlineReviewThread" &&
      detail.threadId === params.threadNodeId &&
      detail.__result === null
    )
      unresolved = true;
    if (detail.operationMarker !== params.marker) continue;
    if (method === "editReviewComment" && detail.commentId === params.stubCommentId) {
      if (detail.__result === true) {
        stubProven = true;
        stubCommentId = params.stubCommentId;
      } else if (detail.__result === false && params.verdict === "fixed") {
        stubProven = true;
      }
    }
    if (
      method === "replyAt" &&
      detail.replyTargetKind === "inlineReviewThread" &&
      detail.inReplyToId === params.rootCommentId &&
      isRecord(detail.__result) &&
      typeof detail.__result.commentId === "number" &&
      Number.isSafeInteger(detail.__result.commentId) &&
      detail.__result.commentId > 0
    ) {
      stubProven = true;
      stubCommentId = detail.__result.commentId;
    }
  }
  if (!stubProven) {
    const { comments, truncated } = await params.prSurface.listReviewComments();
    stubCommentId =
      findCommentIdByMarker(
        comments,
        params.marker,
        (comment) =>
          isBotAuthor(comment, params.botUserId) &&
          comment.inReplyToId === params.rootCommentId &&
          comment.body === params.expectedBody,
      ) ?? undefined;
    stubProven = stubCommentId != null;
    if (!stubProven && truncated)
      throw new Error("Verification stub recovery listing is truncated");
  }
  if (!resolved) {
    const threads = await params.prSurface.listInlineReviewThreads();
    const thread = threads.byRootCommentId.get(params.rootCommentId);
    resolved = thread?.isResolved === true && thread.threadNodeId === params.threadNodeId;
    if (!resolved && (threads.status !== "ok" || threads.truncated)) {
      throw new Error("Verification resolution recovery is unavailable or incomplete");
    }
  }
  if (!unresolved) {
    const threads = await params.prSurface.listInlineReviewThreads();
    const thread = threads.byRootCommentId.get(params.rootCommentId);
    unresolved = thread?.isResolved === false && thread.threadNodeId === params.threadNodeId;
    if (!unresolved && (threads.status !== "ok" || threads.truncated)) {
      throw new Error("Verification unresolve recovery is unavailable or incomplete");
    }
  }
  if ((!stubProven || !resolved || !unresolved) && rows.length >= 16) {
    throw new Error("Verification child receipt recovery is capped");
  }
  return stubProven && resolved && unresolved
    ? { kind: "reconciled", value: stubCommentId }
    : { kind: "absent" };
}

function resolveStubCommentId(
  thread: BotFindingThread,
  state: VerificationThreadState | undefined,
): number | undefined {
  return state?.stubCommentId ?? thread.verificationStubCommentId;
}

async function createStubReply(params: {
  readonly prSurface: PrSurface;
  readonly prNumber: number;
  readonly thread: BotFindingThread;
  readonly body: string;
}): Promise<number> {
  const posted = await params.prSurface.replyAt(
    {
      kind: "inlineReviewThread",
      prNumber: params.prNumber,
      inReplyToCommentId: params.thread.rootCommentId,
    },
    params.body,
  );
  return posted.commentId;
}

async function updateStubReply(params: {
  readonly prSurface: PrSurface;
  readonly stubCommentId: number;
  readonly body: string;
}): Promise<boolean> {
  return params.prSurface.editReviewComment(params.stubCommentId, params.body);
}

async function upsertStubComment(params: {
  readonly prSurface: PrSurface;
  readonly prNumber: number;
  readonly thread: BotFindingThread;
  readonly stubCommentId: number | undefined;
  readonly body: string;
}): Promise<number> {
  if (params.stubCommentId != null) {
    const updated = await updateStubReply({
      prSurface: params.prSurface,
      stubCommentId: params.stubCommentId,
      body: params.body,
    });
    if (updated) return params.stubCommentId;
  }
  return createStubReply(params);
}

async function persistThreadState(params: {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly ledger: VerificationThreadLedger;
  readonly rootCommentId: number;
  readonly state: VerificationThreadState;
  readonly leaseEpoch: number | null;
}): Promise<VerificationThreadLedger> {
  const next = upsertVerificationThreadState(params.ledger, params.rootCommentId, params.state);
  await saveVerificationThreadLedger(params.pool, {
    workItemId: params.workItemId,
    resourceKey: params.resourceKey,
    ledger: next,
    leaseEpoch: params.leaseEpoch,
  });
  return next;
}

function terminalThreadState(
  prior: VerificationThreadState | undefined,
  lastVerdict: VerificationThreadState["lastVerdict"],
  lastHeadSha: string,
  stubCommentId?: number,
): VerificationThreadState {
  const resolvedStubId = stubCommentId ?? prior?.stubCommentId;
  return {
    ...(resolvedStubId != null ? { stubCommentId: resolvedStubId } : {}),
    lastVerdict,
    lastHeadSha,
    terminal: true,
  };
}

function verificationIntentDetail(
  params: PublishVerificationParams,
  threadRootCommentId: number,
  verdict: string,
  operationMarker: string,
): Record<string, unknown> {
  return {
    step: "verification_thread_actions",
    resourceKey: params.resourceKey,
    reviewLens: VERIFICATION_PUBLISH_LENS,
    threadRootCommentId,
    verdict,
    operationMarker,
    headSha: params.headSha,
  };
}

async function withVerificationThreadOperation(
  params: PublishVerificationParams,
  verdict: VerificationVerdict,
  requiresResolved: boolean,
  requirements: {
    readonly requiresStub: boolean;
    readonly requiresUnresolved?: boolean;
    readonly stubCommentId?: number;
    readonly threadNodeId?: string;
    readonly body: (marker: string) => string;
  },
  mutate: (operationMarker: string, accepted: () => void) => Promise<number | undefined>,
): Promise<
  Awaited<
    | { readonly stubCommentId?: number; readonly completion: VerificationThreadCompletion }
    | Promise<{
        readonly stubCommentId?: number;
        readonly completion: VerificationThreadCompletion;
      }>
  >
> {
  const operationKey = verificationThreadOperationKey(verdict.threadRootCommentId);
  const operationMarker = operationIntentMarker(operationKey, params.workItemId);
  const retained = await getOperationIntent(params.pool, params.workItemId, operationKey);
  if (
    retained != null &&
    ((typeof retained.detail.headSha === "string" && retained.detail.headSha !== params.headSha) ||
      (typeof retained.detail.verdict === "string" && retained.detail.verdict !== verdict.verdict))
  ) {
    throw new AppError({
      domain: "operation_intent",
      kind: "mutation_outcome_unknown",
      message: "Verification operation identity no longer matches its retained head and verdict",
      context: { workItemId: params.workItemId, operationKey, unknownResolution: "terminal" },
    });
  }
  const requiresStub =
    typeof retained?.detail.requiresStub === "boolean"
      ? retained.detail.requiresStub
      : retained != null &&
          (retained.status === "outcome_unknown" ||
            retained.status === "reconciled" ||
            retained.detail.__mutating === true)
        ? true
        : requirements.requiresStub;
  const expectedStubId =
    typeof retained?.detail.stubCommentId === "number"
      ? retained.detail.stubCommentId
      : requirements.stubCommentId;
  let childAccepted = false;
  let resolutionDenied = false;
  const stubCommentId = await publishOnce<number | undefined>({
    decodeResult: (value) => {
      v.assert(v.optional(v.number()), value);
      return value;
    },
    fence: fenceForEpoch(params.leaseEpoch),
    client: params.pool,
    workItemId: params.workItemId,
    leaseEpoch: params.leaseEpoch,
    operationKey,
    mutationKind: "github.verification_thread",
    allowsUndefinedResult: false,
    detail: {
      ...verificationIntentDetail(
        params,
        verdict.threadRootCommentId,
        verdict.verdict,
        operationMarker,
      ),
      requiresStub,
      ...(expectedStubId != null ? { stubCommentId: expectedStubId } : {}),
      ...(requirements.threadNodeId != null ? { threadNodeId: requirements.threadNodeId } : {}),
    },
    recover: async (intent, publishRecordId) => {
      if (resolutionDenied) return { kind: "absent" };
      return recoverVerificationMutation({
        pool: params.pool,
        workItemId: params.workItemId,
        headSha: params.headSha,
        verdict: verdict.verdict,
        intent,
        publishRecordId: publishRecordId ?? intent.publishRecordId,
        prSurface: params.prSurface,
        marker: operationMarker,
        rootCommentId: verdict.threadRootCommentId,
        requiresResolved,
        ...(requirements.requiresUnresolved === true ? { requiresUnresolved: true } : {}),
        requiresStub,
        stubCommentId: expectedStubId,
        threadNodeId: requirements.threadNodeId,
        expectedBody: requirements.body(operationMarker),
        botUserId: params.botUserId ?? 0,
      });
    },
    isKnownNoAcceptanceError: (error) => {
      resolutionDenied =
        isAppError(error) && error.code === "github.review_thread_resolution_denied";
      return !childAccepted && isKnownNoAcceptanceMutationError(error);
    },
    mutate: () =>
      mutate(operationMarker, () => {
        childAccepted = true;
      }),
  });
  return {
    ...(stubCommentId != null ? { stubCommentId } : {}),
    completion: {
      workItemId: params.workItemId,
      operationKey,
      headSha: params.headSha,
      verdict: verdict.verdict,
      stubOutcome: !requiresStub ? "not_required" : stubCommentId != null ? "written" : "missing",
      ...(stubCommentId != null ? { stubCommentId } : {}),
      resolutionOutcome: requiresResolved ? "resolved" : "not_required",
    },
  };
}

const VERIFICATION_REPLY_PREFIX = "**Verification reply**:";
const UNAUTHORIZED_CONCEDE_SENTENCE = "A maintainer can dismiss this finding.";

export type VerificationPublishResult = {
  readonly degradation: readonly VerificationDegradationReason[];
  readonly resolutionDeniedRootCommentIds?: readonly number[];
  readonly objectionsAnswered?: number;
  readonly objectionsNotObjection?: number;
  readonly objectionsSkippedIncomplete?: number;
};

type ObjectionPublishCounts = {
  answered: number;
  notObjection: number;
  skippedIncomplete: number;
};

type ObjectionPostResult = {
  readonly journal: readonly VerificationObjectionJournalEntry[];
  readonly revisionMoved: boolean;
  readonly pageIncomplete: boolean;
  readonly answered: number;
  readonly notObjection: number;
  readonly skippedIncomplete: number;
};

function objectionDecisionsFor(
  thread: BotFindingThread,
  payload: VerificationPayload,
): readonly VerificationObjectionDecision[] {
  const ids = new Set((thread.objections ?? []).map((objection) => objection.commentId));
  return (payload.objectionDecisions ?? []).filter((decision) => ids.has(decision.commentId));
}

function notObjectionEntries(
  decisions: readonly VerificationObjectionDecision[],
): readonly VerificationObjectionJournalEntry[] {
  return decisions.flatMap((decision) =>
    decision.decision === "not_objection"
      ? [
          {
            commentId: decision.commentId,
            updatedAt: decision.updatedAt,
            decision: decision.decision,
          },
        ]
      : [],
  );
}

function mergeObjectionJournal(
  prior: readonly VerificationObjectionJournalEntry[] | undefined,
  journal: readonly VerificationObjectionJournalEntry[],
): readonly VerificationObjectionJournalEntry[] {
  const byKey = new Map<string, VerificationObjectionJournalEntry>();
  for (const entry of prior ?? []) byKey.set(`${entry.commentId}:${entry.updatedAt}`, entry);
  for (const entry of journal) byKey.set(`${entry.commentId}:${entry.updatedAt}`, entry);
  return [...byKey.values()];
}

function withObjectionJournal(
  state: VerificationThreadState,
  prior: VerificationThreadState | undefined,
  journal: readonly VerificationObjectionJournalEntry[],
): VerificationThreadState {
  const objections = mergeObjectionJournal(prior?.objections, journal);
  return objections.length > 0 ? { ...state, objections } : state;
}

function journalOnlyState(
  prior: VerificationThreadState | undefined,
  verdict: VerificationThreadState["lastVerdict"],
  journal: readonly VerificationObjectionJournalEntry[],
): VerificationThreadState {
  const objections = mergeObjectionJournal(prior?.objections, journal);
  const base = prior ?? { lastVerdict: verdict };
  return objections.length > 0 ? { ...base, objections } : base;
}

function objectionAnswerProse(
  decision: Extract<VerificationObjectionDecision, { decision: "concede" | "hold" }>,
  verdict: VerificationVerdict,
  objection: FindingObjection,
): string {
  const prose = decision.body.startsWith(VERIFICATION_REPLY_PREFIX)
    ? decision.body
    : `${VERIFICATION_REPLY_PREFIX}\n${decision.body}`;
  const withFix =
    verdict.verdict === "fixed" && !prose.includes(verdict.commitSha)
      ? `${prose}\n\nFixed in ${verdict.commitSha}.`
      : prose;
  if (
    decision.decision === "concede" &&
    !objection.authorized &&
    !withFix.includes(UNAUTHORIZED_CONCEDE_SENTENCE)
  ) {
    return `${withFix}\n\n${UNAUTHORIZED_CONCEDE_SENTENCE}`;
  }
  return withFix;
}

function objectionAnswerBody(
  decision: Extract<VerificationObjectionDecision, { decision: "concede" | "hold" }>,
  verdict: VerificationVerdict,
  objection: FindingObjection,
  operationMarker: string,
): string {
  const redacted = withoutObjectionAnswerMarkers(
    redactReviewText(objectionAnswerProse(decision, verdict, objection)),
  ).trimEnd();
  const answerMarker = renderObjectionAnswerMarker(decision.commentId, decision.updatedAt);
  const withAnswer = `${redacted}\n${answerMarker}`;
  return withAnswer.includes(operationMarker) ? withAnswer : `${withAnswer}\n${operationMarker}`;
}

function existingAnswerCommentId(
  snapshot: ReviewThreadSnapshot,
  botUserId: number,
  commentId: number,
  updatedAt: string,
): number | undefined {
  const match = snapshot.comments.find(
    (comment) =>
      isBotAuthor(comment, botUserId) &&
      commentCarriesObjectionAnswer(comment.body, commentId, updatedAt),
  );
  return match?.databaseId;
}

function noteObjectionCounts(counts: ObjectionPublishCounts, posted: ObjectionPostResult) {
  counts.answered += posted.answered;
  counts.notObjection += posted.notObjection;
  counts.skippedIncomplete += posted.skippedIncomplete;
}

async function recoverObjectionAnswer(params: {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly intent: OperationIntentRow;
  readonly publishRecordId: string | null;
  readonly prSurface: PrSurface;
  readonly operationMarker: string;
  readonly rootCommentId: number;
  readonly objectionCommentId: number;
  readonly updatedAt: string;
  readonly botUserId: number;
}): Promise<OperationIntentRecovery<number>> {
  if (params.publishRecordId != null) {
    const { rows } = await params.pool.query<{ detail: unknown }>(
      `SELECT detail FROM publish_records WHERE id = $1 AND work_item_id = $2
        AND review_lens = $3 AND step = 'verification_thread_actions' AND status = 'completed'`,
      [params.publishRecordId, params.workItemId, VERIFICATION_PUBLISH_LENS],
    );
    const entry = parseVerificationThreadLedger(rows[0]?.detail).threads[
      String(params.rootCommentId)
    ]?.objections?.find(
      (objection) =>
        objection.commentId === params.objectionCommentId &&
        objection.updatedAt === params.updatedAt &&
        objection.answerCommentId != null,
    );
    if (entry?.answerCommentId != null) return { kind: "reconciled", value: entry.answerCommentId };
  }
  const { rows } = await params.pool.query<{
    operation_key: string;
    mutation_kind: string;
    detail: Record<string, unknown>;
  }>(
    `SELECT operation_key, mutation_kind, detail FROM operation_intents
      WHERE work_item_id = $1 AND detail->>'parentOperationKey' = $2
        AND detail ? '__result'
      LIMIT 16`,
    [params.workItemId, params.intent.operationKey],
  );
  for (const child of rows) {
    const detail = child.detail;
    if (!isRecord(detail)) continue;
    const method = detail.surfaceMethod;
    if (
      method !== "replyAt" ||
      typeof detail.inputHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(detail.inputHash) ||
      detail.parentOperationKey !== params.intent.operationKey ||
      child.operation_key !==
        `${params.intent.operationKey}:surface:${method}:${detail.inputHash}` ||
      child.mutation_kind !== `github.pr_surface.${method}` ||
      detail.operationMarker !== params.operationMarker ||
      detail.replyTargetKind !== "inlineReviewThread" ||
      detail.inReplyToId !== params.rootCommentId ||
      !isRecord(detail.__result) ||
      typeof detail.__result.commentId !== "number" ||
      !Number.isSafeInteger(detail.__result.commentId) ||
      detail.__result.commentId <= 0
    ) {
      continue;
    }
    return { kind: "reconciled", value: detail.__result.commentId };
  }
  const listed = await params.prSurface.listReviewComments();
  if (listed.truncated) {
    throw new Error("Verification objection answer recovery listing is truncated");
  }
  const commentId = findCommentIdByMarker(
    listed.comments,
    renderObjectionAnswerMarker(params.objectionCommentId, params.updatedAt),
    (comment) => isBotAuthor(comment, params.botUserId),
  );
  if (commentId != null) return { kind: "reconciled", value: commentId };
  if (rows.length >= 16)
    throw new Error("Verification objection answer child receipt recovery is capped");
  return { kind: "absent" };
}

async function publishObjectionAnswer(params: {
  readonly publish: PublishVerificationParams;
  readonly thread: BotFindingThread;
  readonly verdict: VerificationVerdict;
  readonly decision: Extract<VerificationObjectionDecision, { decision: "concede" | "hold" }>;
  readonly objection: FindingObjection;
}): Promise<number> {
  const operationKey = verificationObjectionAnswerOperationKey(
    params.thread.rootCommentId,
    params.decision.commentId,
    params.decision.updatedAt,
  );
  const operationMarker = operationIntentMarker(operationKey, params.publish.workItemId);
  const retained = await getOperationIntent(
    params.publish.pool,
    params.publish.workItemId,
    operationKey,
  );
  if (
    retained != null &&
    typeof retained.detail.headSha === "string" &&
    retained.detail.headSha !== params.publish.headSha
  ) {
    throw new AppError({
      domain: "operation_intent",
      kind: "mutation_outcome_unknown",
      message: "Verification objection answer identity no longer matches its retained head",
      context: {
        workItemId: params.publish.workItemId,
        operationKey,
        unknownResolution: "terminal",
      },
    });
  }
  const commentId = await publishOnce<number>({
    decodeResult: (value) => {
      v.assert(v.pipe(v.number(), v.integer(), v.gtValue(0)), value);
      return value;
    },
    fence: fenceForEpoch(params.publish.leaseEpoch),
    client: params.publish.pool,
    workItemId: params.publish.workItemId,
    leaseEpoch: params.publish.leaseEpoch,
    operationKey,
    mutationKind: "github.verification_objection_answer",
    allowsUndefinedResult: false,
    detail: {
      rootCommentId: params.thread.rootCommentId,
      objectionCommentId: params.decision.commentId,
      updatedAt: params.decision.updatedAt,
      headSha: params.publish.headSha,
      resourceKey: params.publish.resourceKey,
      reviewLens: VERIFICATION_PUBLISH_LENS,
      operationMarker,
    },
    recover: (intent, publishRecordId) =>
      recoverObjectionAnswer({
        pool: params.publish.pool,
        workItemId: params.publish.workItemId,
        intent,
        publishRecordId,
        prSurface: params.publish.prSurface,
        operationMarker,
        rootCommentId: params.thread.rootCommentId,
        objectionCommentId: params.decision.commentId,
        updatedAt: params.decision.updatedAt,
        botUserId: params.publish.botUserId ?? 0,
      }),
    mutate: () =>
      params.publish.prSurface
        .replyAt(
          {
            kind: "inlineReviewThread",
            prNumber: params.publish.prNumber,
            inReplyToCommentId: params.thread.rootCommentId,
          },
          objectionAnswerBody(params.decision, params.verdict, params.objection, operationMarker),
        )
        .then((posted) => posted.commentId),
  });
  logInfo("verification_objection_answered", {
    workItemId: params.publish.workItemId,
    resourceKey: params.publish.resourceKey,
    rootCommentId: params.thread.rootCommentId,
    objectionCommentId: params.decision.commentId,
    answerCommentId: commentId,
  });
  return commentId;
}

async function postObjectionAnswers(params: {
  readonly publish: PublishVerificationParams;
  readonly thread: BotFindingThread;
  readonly verdict: VerificationVerdict;
  readonly decisions: readonly VerificationObjectionDecision[];
}): Promise<ObjectionPostResult> {
  const quiet = notObjectionEntries(params.decisions);
  const answers = params.decisions.flatMap((decision) =>
    decision.decision === "not_objection" ? [] : [decision],
  );
  if (answers.length === 0) {
    return {
      journal: quiet,
      revisionMoved: false,
      pageIncomplete: false,
      answered: 0,
      notObjection: quiet.length,
      skippedIncomplete: 0,
    };
  }
  const resolution = params.publish.resolutionByRootCommentId.get(params.thread.rootCommentId);
  if (resolution == null) {
    return {
      journal: quiet,
      revisionMoved: false,
      pageIncomplete: false,
      answered: 0,
      notObjection: quiet.length,
      skippedIncomplete: 0,
    };
  }
  const snapshot = await params.publish.prSurface.getReviewThread(resolution.threadNodeId);
  if (snapshot == null) {
    return {
      journal: [],
      revisionMoved: false,
      pageIncomplete: false,
      answered: 0,
      notObjection: 0,
      skippedIncomplete: 0,
    };
  }
  const confirmedQuiet = quiet.filter((entry) => {
    const live = snapshot.comments.find((comment) => comment.databaseId === entry.commentId);
    return live != null && live.updatedAt === entry.updatedAt;
  });
  if (!snapshot.commentsComplete) {
    return {
      journal: confirmedQuiet,
      revisionMoved: false,
      pageIncomplete: true,
      answered: 0,
      notObjection: confirmedQuiet.length,
      skippedIncomplete: answers.length,
    };
  }
  if (snapshot.isResolved) {
    return {
      journal: confirmedQuiet,
      revisionMoved: false,
      pageIncomplete: false,
      answered: 0,
      notObjection: confirmedQuiet.length,
      skippedIncomplete: 0,
    };
  }
  const objections = new Map(
    (params.thread.objections ?? []).map((objection) => [objection.commentId, objection]),
  );
  for (const decision of answers) {
    const live = snapshot.comments.find((comment) => comment.databaseId === decision.commentId);
    if (live != null && live.updatedAt !== decision.updatedAt) {
      return {
        journal: [],
        revisionMoved: true,
        pageIncomplete: false,
        answered: 0,
        notObjection: 0,
        skippedIncomplete: 0,
      };
    }
  }
  const botUserId = params.publish.botUserId ?? 0;
  const journal: VerificationObjectionJournalEntry[] = [...confirmedQuiet];
  let answered = 0;
  for (const decision of answers) {
    const objection = objections.get(decision.commentId);
    const live = snapshot.comments.find((comment) => comment.databaseId === decision.commentId);
    if (objection == null || live == null) continue;
    const existing = existingAnswerCommentId(
      snapshot,
      botUserId,
      decision.commentId,
      decision.updatedAt,
    );
    if (existing != null) {
      journal.push({
        commentId: decision.commentId,
        updatedAt: decision.updatedAt,
        decision: decision.decision,
        answerCommentId: existing,
      });
      continue;
    }
    const answerCommentId = await publishObjectionAnswer({
      publish: params.publish,
      thread: params.thread,
      verdict: params.verdict,
      decision,
      objection,
    });
    answered += 1;
    journal.push({
      commentId: decision.commentId,
      updatedAt: decision.updatedAt,
      decision: decision.decision,
      answerCommentId,
    });
  }
  return {
    journal,
    revisionMoved: false,
    pageIncomplete: false,
    answered,
    notObjection: confirmedQuiet.length,
    skippedIncomplete: 0,
  };
}

type ThreadMutationDenialState = {
  denied: boolean;
  message?: string;
};

async function resolveThreadOrDegrade(params: {
  readonly prSurface: PrSurface;
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly rootCommentId: number;
  readonly threadNodeId: string;
  readonly jobDenial: ThreadMutationDenialState;
}): Promise<boolean> {
  if (params.jobDenial.denied) {
    logWarn("verification_thread_resolution_denied_degraded", {
      workItemId: params.workItemId,
      resourceKey: params.resourceKey,
      rootCommentId: params.rootCommentId,
      threadNodeId: params.threadNodeId,
      action: params.jobDenial.message,
      skippedAfterDenial: true,
    });
    return true;
  }
  try {
    await params.prSurface.resolveInlineReviewThread(params.threadNodeId);
    return false;
  } catch (error) {
    if (isAppError(error) && error.code === "github.review_thread_resolution_denied") {
      params.jobDenial.denied = true;
      params.jobDenial.message = error.message;
      logWarn("verification_thread_resolution_denied_degraded", {
        workItemId: params.workItemId,
        resourceKey: params.resourceKey,
        rootCommentId: params.rootCommentId,
        threadNodeId: params.threadNodeId,
        action: error.message,
      });
      return true;
    }
    throw error;
  }
}

export async function publishVerification(
  params: PublishVerificationParams,
): Promise<VerificationPublishResult> {
  const degradation = new Set<VerificationDegradationReason>();
  const resolutionDeniedRootCommentIds = new Set<number>();
  const resolveJobDenial: ThreadMutationDenialState = { denied: false };
  const unresolveJobDenial: ThreadMutationDenialState = { denied: false };
  let deferredRetryError: unknown = undefined;
  if (params.changedFilePathsTruncated === true) degradation.add("compare_files_truncated");
  let ledger = await loadVerificationThreadLedger(params.pool, {
    resourceKey: params.resourceKey,
  });
  const threadById = new Map(params.inventory.map((thread) => [thread.rootCommentId, thread]));
  const changedFiles = new Set(params.changedFilePaths);
  const changedMembershipComplete =
    params.changedMembershipComplete ?? params.changedFilePathsTruncated !== true;
  const withThreadLock = threadMutationLock(params.pool, params.resourceKey);
  const objectionCounts: ObjectionPublishCounts = {
    answered: 0,
    notObjection: 0,
    skippedIncomplete: 0,
  };

  for (const verdict of params.payload.verdicts) {
    const thread = threadById.get(verdict.threadRootCommentId);
    if (!thread) {
      degradation.add("verdict_mapping_incomplete");
      continue;
    }

    const prior = ledger.threads[String(verdict.threadRootCommentId)];

    switch (verdict.verdict) {
      case "already-resolved": {
        break;
      }
      case "fixed": {
        const resolution = params.resolutionByRootCommentId.get(verdict.threadRootCommentId);
        const findingId = thread.findingId;
        if (!resolution || findingId == null) {
          degradation.add("verdict_mapping_incomplete");
          break;
        }
        const priorStubId = resolveStubCommentId(thread, prior);
        const decisions = objectionDecisionsFor(thread, params.payload);
        const resolutionState = { denied: false };
        const publishFixedResolution = async (
          receipt: string,
          operationMarker: string | undefined,
          accepted: () => void,
        ) => {
          let nextStubCommentId: number | undefined = priorStubId;
          if (priorStubId != null) {
            const updated = await updateStubReply({
              prSurface: params.prSurface,
              stubCommentId: priorStubId,
              body: `${terminalSuccessStubBody(verdict, operationMarker)}${receipt}`,
            });
            if (!updated) nextStubCommentId = undefined;
            else accepted();
          }
          if (
            nextStubCommentId == null &&
            (await appendRootResolutionReceipt(params.prSurface, {
              threadNodeId: resolution.threadNodeId,
              findingId,
              kind: "fixed",
              botUserId: params.botUserId ?? 0,
            }))
          ) {
            accepted();
          }
          if (
            !resolution.isResolved &&
            (await resolveThreadOrDegrade({
              prSurface: params.prSurface,
              workItemId: params.workItemId,
              resourceKey: params.resourceKey,
              rootCommentId: verdict.threadRootCommentId,
              threadNodeId: resolution.threadNodeId,
              jobDenial: resolveJobDenial,
            }))
          ) {
            resolutionState.denied = true;
          }
          return nextStubCommentId;
        };

        const locked = await withThreadLock(async () => {
          const posted =
            decisions.length === 0
              ? null
              : await postObjectionAnswers({
                  publish: params,
                  thread,
                  verdict,
                  decisions,
                });
          if (posted?.revisionMoved) return { revisionMoved: true as const, posted };
          const receipt =
            priorStubId == null
              ? ""
              : ((await unpostedResolutionReceipt(params.prSurface, {
                  threadNodeId: resolution.threadNodeId,
                  findingId,
                  kind: "fixed",
                  botUserId: params.botUserId ?? 0,
                  ownCommentId: priorStubId,
                })) ?? "");
          const operation = await withVerificationThreadOperation(
            params,
            verdict,
            true,
            {
              requiresStub: priorStubId != null,
              stubCommentId: priorStubId,
              threadNodeId: resolution.threadNodeId,
              body: (marker) => `${terminalSuccessStubBody(verdict, marker)}${receipt}`,
            },
            (operationMarker, accepted) =>
              publishFixedResolution(receipt, operationMarker, accepted),
          );
          return { revisionMoved: false as const, posted, operation };
        });
        if (locked.revisionMoved) break;
        if (resolutionState.denied) {
          degradation.add("thread_resolution_denied");
          resolutionDeniedRootCommentIds.add(verdict.threadRootCommentId);
        }
        if (locked.posted != null) {
          noteObjectionCounts(objectionCounts, locked.posted);
          if (locked.posted.pageIncomplete) degradation.add("objection_detection_incomplete");
        }
        ledger = await persistThreadState({
          pool: params.pool,
          workItemId: params.workItemId,
          leaseEpoch: params.leaseEpoch,
          resourceKey: params.resourceKey,
          ledger,
          rootCommentId: verdict.threadRootCommentId,
          state: withObjectionJournal(
            {
              ...terminalThreadState(
                prior,
                verdict.verdict,
                params.headSha,
                locked.operation.stubCommentId,
              ),
              completion: locked.operation.completion,
            },
            prior,
            locked.posted?.journal ?? [],
          ),
        });
        break;
      }
      case "skipped": {
        const resolution = params.resolutionByRootCommentId.get(verdict.threadRootCommentId);
        const externallyResolved = resolution?.isResolved === true;
        const unresolveState = { denied: false };
        const decisions = objectionDecisionsFor(thread, params.payload);
        const hasAnswer = decisions.some((decision) => decision.decision !== "not_objection");
        const writesStub =
          externallyResolved || !(changedMembershipComplete && !changedFiles.has(thread.path));
        if (!hasAnswer && !writesStub) {
          const journal = notObjectionEntries(decisions);
          if (journal.length > 0) {
            objectionCounts.notObjection += journal.length;
            ledger = await persistThreadState({
              pool: params.pool,
              workItemId: params.workItemId,
              leaseEpoch: params.leaseEpoch,
              resourceKey: params.resourceKey,
              ledger,
              rootCommentId: verdict.threadRootCommentId,
              state: journalOnlyState(prior, "skipped", journal),
            });
          }
          break;
        }
        const locked = await withThreadLock(async () => {
          const posted =
            decisions.length === 0
              ? null
              : await postObjectionAnswers({
                  publish: params,
                  thread,
                  verdict,
                  decisions,
                });
          if (posted?.revisionMoved || !writesStub) return { posted, operation: undefined };
          const operation = await withVerificationThreadOperation(
            params,
            verdict,
            false,
            {
              requiresStub: true,
              stubCommentId: resolveStubCommentId(thread, prior),
              body: (marker) =>
                withStubMarker(
                  redactReviewText(`**Verification**: Still open - ${verdict.reason}`),
                  marker,
                ),
            },
            async (operationMarker) =>
              upsertStubComment({
                prSurface: params.prSurface,
                prNumber: params.prNumber,
                thread,
                stubCommentId: resolveStubCommentId(thread, prior),
                body: withStubMarker(
                  redactReviewText(`**Verification**: Still open - ${verdict.reason}`),
                  operationMarker,
                ),
              }),
          );
          let unresolveError: unknown = undefined;
          if (externallyResolved) {
            if (unresolveJobDenial.denied) {
              unresolveState.denied = true;
              logWarn("verification_thread_unresolve_denied_degraded", {
                workItemId: params.workItemId,
                resourceKey: params.resourceKey,
                rootCommentId: verdict.threadRootCommentId,
                threadNodeId: resolution.threadNodeId,
                action: unresolveJobDenial.message,
                skippedAfterDenial: true,
              });
            } else {
              try {
                await params.prSurface.unresolveInlineReviewThread(resolution.threadNodeId);
              } catch (error) {
                if (isAppError(error) && error.code === "github.review_thread_resolution_denied") {
                  unresolveState.denied = true;
                  unresolveJobDenial.denied = true;
                  unresolveJobDenial.message = error.message;
                  logWarn("verification_thread_unresolve_denied_degraded", {
                    workItemId: params.workItemId,
                    resourceKey: params.resourceKey,
                    rootCommentId: verdict.threadRootCommentId,
                    threadNodeId: resolution.threadNodeId,
                    action: error.message,
                  });
                } else {
                  unresolveError = error;
                }
              }
            }
          }
          return { posted, operation, unresolveError };
        });
        if (locked.posted?.revisionMoved) break;
        if (unresolveState.denied) {
          degradation.add("thread_resolution_denied");
          resolutionDeniedRootCommentIds.add(verdict.threadRootCommentId);
        }
        if (locked.unresolveError !== undefined) {
          deferredRetryError ??= locked.unresolveError;
        }
        if (locked.posted != null) {
          noteObjectionCounts(objectionCounts, locked.posted);
          if (locked.posted.pageIncomplete) degradation.add("objection_detection_incomplete");
        }
        if (locked.operation == null) {
          const journal = locked.posted?.journal ?? [];
          if (journal.length > 0) {
            ledger = await persistThreadState({
              pool: params.pool,
              workItemId: params.workItemId,
              leaseEpoch: params.leaseEpoch,
              resourceKey: params.resourceKey,
              ledger,
              rootCommentId: verdict.threadRootCommentId,
              state: journalOnlyState(prior, "skipped", journal),
            });
          }
          break;
        }
        ledger = await persistThreadState({
          pool: params.pool,
          workItemId: params.workItemId,
          leaseEpoch: params.leaseEpoch,
          resourceKey: params.resourceKey,
          ledger,
          rootCommentId: verdict.threadRootCommentId,
          state: withObjectionJournal(
            {
              stubCommentId: locked.operation.stubCommentId,
              lastVerdict: "skipped",
              lastHeadSha: params.headSha,
              completion: locked.operation.completion,
            },
            prior,
            locked.posted?.journal ?? [],
          ),
        });
        break;
      }
      case "dismissed": {
        const resolution = params.resolutionByRootCommentId.get(verdict.threadRootCommentId);
        const findingId = thread.findingId;
        if (!resolution || findingId == null) {
          degradation.add("verdict_mapping_incomplete");
          break;
        }
        const dismissedResolutionState = { denied: false };
        const priorStubId = resolveStubCommentId(thread, prior);
        const decisions = objectionDecisionsFor(thread, params.payload);
        const locked = await withThreadLock(async () => {
          const posted =
            decisions.length === 0
              ? null
              : await postObjectionAnswers({
                  publish: params,
                  thread,
                  verdict,
                  decisions,
                });
          if (posted?.revisionMoved) return { revisionMoved: true as const, posted };
          const receipt =
            (await unpostedResolutionReceipt(params.prSurface, {
              threadNodeId: resolution.threadNodeId,
              findingId,
              kind: "dismissed",
              botUserId: params.botUserId ?? 0,
              ownCommentId: priorStubId,
            })) ?? "";
          const operation = await withVerificationThreadOperation(
            params,
            verdict,
            true,
            {
              requiresStub: true,
              stubCommentId: priorStubId,
              threadNodeId: resolution.threadNodeId,
              body: (marker) =>
                `${dismissedReplyBody(verdict, thread, params.policyResult, marker)}${receipt}`,
            },
            async (operationMarker, accepted) => {
              const createdStubCommentId = await upsertStubComment({
                prSurface: params.prSurface,
                prNumber: params.prNumber,
                thread,
                stubCommentId: priorStubId,
                body: `${dismissedReplyBody(verdict, thread, params.policyResult, operationMarker)}${receipt}`,
              });
              accepted();
              if (
                !resolution.isResolved &&
                (await resolveThreadOrDegrade({
                  prSurface: params.prSurface,
                  workItemId: params.workItemId,
                  resourceKey: params.resourceKey,
                  rootCommentId: verdict.threadRootCommentId,
                  threadNodeId: resolution.threadNodeId,
                  jobDenial: resolveJobDenial,
                }))
              ) {
                dismissedResolutionState.denied = true;
              }
              return createdStubCommentId;
            },
          );
          return { revisionMoved: false as const, posted, operation };
        });
        if (locked.revisionMoved) break;
        if (dismissedResolutionState.denied) {
          degradation.add("thread_resolution_denied");
          resolutionDeniedRootCommentIds.add(verdict.threadRootCommentId);
        }
        if (locked.posted != null) {
          noteObjectionCounts(objectionCounts, locked.posted);
          if (locked.posted.pageIncomplete) degradation.add("objection_detection_incomplete");
        }
        ledger = await persistThreadState({
          pool: params.pool,
          workItemId: params.workItemId,
          leaseEpoch: params.leaseEpoch,
          resourceKey: params.resourceKey,
          ledger,
          rootCommentId: verdict.threadRootCommentId,
          state: withObjectionJournal(
            {
              ...terminalThreadState(
                prior,
                "dismissed",
                params.headSha,
                locked.operation.stubCommentId,
              ),
              completion: locked.operation.completion,
            },
            prior,
            locked.posted?.journal ?? [],
          ),
        });
        break;
      }
      default: {
        const _exhaustive: never = verdict;
        void _exhaustive;
        degradation.add("verdict_mapping_incomplete");
        break;
      }
    }
  }

  if (deferredRetryError !== undefined) {
    throw deferredRetryError;
  }

  return {
    degradation: [...degradation],
    ...(resolutionDeniedRootCommentIds.size > 0
      ? { resolutionDeniedRootCommentIds: [...resolutionDeniedRootCommentIds] }
      : {}),
    ...(objectionCounts.answered > 0 ? { objectionsAnswered: objectionCounts.answered } : {}),
    ...(objectionCounts.notObjection > 0
      ? { objectionsNotObjection: objectionCounts.notObjection }
      : {}),
    ...(objectionCounts.skippedIncomplete > 0
      ? { objectionsSkippedIncomplete: objectionCounts.skippedIncomplete }
      : {}),
  };
}

const REVIEW_SUMMARY_SENTINELS = [
  REVIEW_SUMMARY_SENTINEL,
  ...LEGACY_REVIEW_SUMMARY_SENTINELS,
] as const;

type PublishVerificationFailureParams = {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly leaseEpoch: number | null;
  readonly boss: PgBoss;
  readonly installationId: number;
  readonly reason?: VerificationFailureReason;
};

function isReviewSummaryBody(body: string): boolean {
  return REVIEW_SUMMARY_SENTINELS.some((sentinel) => body.startsWith(sentinel));
}

function findHeadReviewComment(
  comments: readonly PrConversationComment[],
  headSha: string,
): PrConversationComment | undefined {
  return comments.findLast(
    (comment) =>
      isReviewSummaryBody(comment.body) &&
      parseReviewMetaFromCommentBody(comment.body)?.headSha === headSha,
  );
}

async function botOwnedComments(prSurface: PrSurface): Promise<readonly PrConversationComment[]> {
  const botLogin = await prSurface.getBotLogin();
  const comments = (await prSurface.listConversationComments()).comments;
  return comments.filter((comment) => comment.authorLogin === botLogin);
}

async function persistLedger(
  params: PublishVerificationFailureParams,
  ledger: VerificationThreadLedger,
) {
  await saveVerificationThreadLedger(params.pool, {
    workItemId: params.workItemId,
    resourceKey: params.resourceKey,
    ledger,
    leaseEpoch: params.leaseEpoch,
  });
}

function priorFromDetail(detail: Record<string, unknown> | null): VerificationSignalPrior | null {
  if (detail == null) return null;
  const headSha = typeof detail.headSha === "string" ? detail.headSha : null;
  return {
    active: detail.active !== false && headSha != null,
    headSha,
    reason: parseVerificationFailureReason(detail.reason),
  };
}

function assertPositiveInstallationId(params: PublishVerificationFailureParams) {
  if (params.installationId <= 0) {
    throw new Error("verification failure projection requires a positive installationId");
  }
}

async function writeVerificationSignal(params: PublishVerificationFailureParams, active: boolean) {
  assertPositiveInstallationId(params);
  await withTransaction(params.pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `verification-failure:${params.resourceKey}`,
    ]);
    const priorDetail = await createPublishContext(client, {
      resourceKey: params.resourceKey,
      reviewLens: VERIFICATION_PUBLISH_LENS,
    }).latest("verification_failure");
    const effective = isEffectiveVerificationSignalTransition(priorFromDetail(priorDetail), {
      active,
      headSha: params.headSha,
      reason: params.reason ?? "generic",
    });
    await advancePrHeadCiRevisionForVerificationSignal(client, {
      owner: params.prSurface.owner,
      repo: params.prSurface.repo,
      headSha: params.headSha,
      effective,
    });
    await createPublishContext(client, {
      workItemId: params.workItemId,
      resourceKey: params.resourceKey,
      reviewLens: VERIFICATION_PUBLISH_LENS,
      step: "verification_failure",
      leaseEpoch: params.leaseEpoch,
      detail: {
        headSha: params.headSha,
        active,
        ...(active && params.reason !== undefined && params.reason !== "generic"
          ? { reason: params.reason }
          : {}),
      },
    }).record();
    await requestHeadCiProjection(
      params.boss,
      {
        installationId: params.installationId,
        owner: params.prSurface.owner,
        repo: params.prSurface.repo,
        headSha: params.headSha,
      },
      { kind: "intake", client },
    );
  });
}

export async function publishVerificationFailure(
  params: PublishVerificationFailureParams,
): Promise<VerificationFailureSignal> {
  let commentId = 0;
  try {
    const comments = await botOwnedComments(params.prSurface);
    commentId = findHeadReviewComment(comments, params.headSha)?.id ?? 0;
  } catch (error) {
    logWarn("verification_failure_comment_lookup_failed", {
      workItemId: params.workItemId,
      resourceKey: params.resourceKey,
      message: errorMessage(error),
    });
  }
  await writeVerificationSignal(params, true);

  const signal: VerificationFailureSignal = {
    headSha: params.headSha,
    commentId,
    surface: "ci_cell",
  };
  const ledger = await loadVerificationThreadLedger(params.pool, {
    resourceKey: params.resourceKey,
  });
  await persistLedger(params, upsertVerificationFailureSignal(ledger, signal));
  return signal;
}

function withoutVerificationFailureBlock(body: string): string | null {
  const start = body.indexOf(VERIFICATION_FAILURE_START);
  if (start < 0) return null;
  const end = body.indexOf(VERIFICATION_FAILURE_END, start + VERIFICATION_FAILURE_START.length);
  if (end < 0) return null;
  return body.slice(0, start) + body.slice(end + VERIFICATION_FAILURE_END.length);
}

async function stripStoredVerificationFailure(
  params: PublishVerificationFailureParams,
  commentId: number,
) {
  if (commentId <= 0) return;
  try {
    const comments = await botOwnedComments(params.prSurface);
    const comment = comments.find((item) => item.id === commentId);
    if (comment == null || !isReviewSummaryBody(comment.body)) return;
    const next = withoutVerificationFailureBlock(comment.body);
    if (next == null) return;
    await params.prSurface.editComment(commentId, next);
  } catch (error) {
    logWarn("verification_failure_strip_failed", {
      workItemId: params.workItemId,
      resourceKey: params.resourceKey,
      commentId,
      message: errorMessage(error),
    });
  }
}

export async function clearVerificationFailureSignal(
  params: PublishVerificationFailureParams,
  beforeWrite?: () => Promise<DurableExecutionResult | undefined>,
): Promise<DurableExecutionResult | undefined> {
  assertPositiveInstallationId(params);
  const ledger = await loadVerificationThreadLedger(params.pool, {
    resourceKey: params.resourceKey,
  });
  if (ledger.failureSignal == null) {
    const priorDetail = await createPublishContext(params.pool, {
      resourceKey: params.resourceKey,
      reviewLens: VERIFICATION_PUBLISH_LENS,
    }).latest("verification_failure");
    if (priorFromDetail(priorDetail)?.active !== true) return undefined;
  }
  if (beforeWrite != null) {
    const terminal = await beforeWrite();
    if (terminal != null) return terminal;
  }
  await writeVerificationSignal(params, false);
  if (ledger.failureSignal == null) return undefined;
  await stripStoredVerificationFailure(params, ledger.failureSignal.commentId);
  await persistLedger(params, clearVerificationFailureSignalFromLedger(ledger));
  return undefined;
}
