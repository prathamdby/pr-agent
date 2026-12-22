import type { WorkExecution, WorkExecutionDependencies } from "../durableJob.ts";
import { productionInstallationSurface } from "../installationSurface.ts";
import { createPublishContext, operationIntentMarker } from "../publishOnce.ts";
import type { Pool } from "pg";
import * as v from "valibot";

import {
  type Config,
  TRIAGE_ALL_PRIOR_FINDINGS_RESOLVED,
  TRIAGE_BULK_PREVIEW_STALE,
  TRIAGE_BULK_REQUIRES_PREVIEW,
  TRIAGE_CLOSED_PR_NOTICE,
  TRIAGE_FAILURE_MESSAGE,
  TRIAGE_FORK_PR_NOTICE,
  TRIAGE_NO_ELIGIBLE_FINDINGS,
  TRIAGE_PUBLISH_LENS,
  TRIAGE_REPLAY_SKIP_REASON,
  TRIAGE_SECRET_SKIP_REASON,
  TRIAGE_STALE_HEAD_NOTICE,
  TRIAGE_THREAD_NOT_ELIGIBLE,
  TRIAGE_SUMMARY_SENTINEL,
} from "../../settings/index.ts";
import { AppError } from "../../errors/appError.ts";
import { logWarn } from "../../evlog.ts";
import type { BotIdentity } from "../../github/appAuth.ts";
import { pullRequestBranchInfo } from "../../github/listPullRequestFiles.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import { recoverMarkedConversationReply } from "../../github/prSurfaceMutation.ts";
import type { ReviewThreadResolution } from "../../github/reviewThreadResolution.ts";
import { warnReviewThreadResolutionDegraded } from "../../github/reviewThreadResolution.ts";
import {
  fetchBotFindingThreads,
  hasAuthorizedMaintainerDecision,
  resolveReviewThreadRootId,
  type BotFindingThread,
} from "../../review/run/reviewPriorFeedback.ts";
import { loadFindingInventoryFromThreads } from "../../review/findingMarker.ts";
import {
  TriagePayloadSchema,
  validateTriageVerdicts,
  type TriagePayload,
  type TriageVerdict,
} from "../../review/triageSchema.ts";
import { containsHighConfidenceSecret, redactOutboundSecrets } from "../../security/redact.ts";
import { isRecord, isStringArray } from "../../util/typeGuards.ts";
import { runFullPrTriage } from "../../agent/triage/triageRun.ts";
import {
  previewApprovalSets,
  remapBulkPayload,
  replayPreviewHunks,
  type TriagePreviewHunk,
} from "../../agent/triage/triageRender.ts";
import {
  assertTriagePullRequestWritable,
  TriageCancelledError,
  TriageClosedPullRequestError,
} from "../../agent/triage/triagePolicy.ts";
import {
  parseStoredTriagePreviewDetail,
  recoverTriagePublication,
  publishTriage,
  publishTriagePreview,
  publishTriageReportOnly,
  type PublishTriageResult,
  type StoredTriagePreviewDetail,
} from "../../agent/triage/publishTriage.ts";
import {
  withWritablePrCheckout,
  type WritablePrCheckout,
} from "../../prWorkspace/writablePrCheckout.ts";
import {
  buildTriageCommitAttribution,
  gitPersonFromGithubUser,
  type GitPerson,
} from "../../agent/triage/triagePolicy.ts";
import { canonicalInputFingerprint } from "../canonicalArtifact.ts";
import { runPhasedExecutor } from "../executorKernel.ts";
import { listTriageEligibleInlineReviews } from "../publishRecordRepository.ts";
import { type DurableExecutionContext, type DurableExecutionResult } from "../durableJob.ts";
import { maxAttempts } from "../retryPolicy.ts";
import { triageMode, type TriageWorkPayload, type AgentWorkItem } from "../types.ts";
import { fenceForEpoch } from "../writeFence.ts";
import { toError } from "../../errors/appError.ts";

type TriageWorkItem = Extract<AgentWorkItem, { type: "triage" }>;

type TriageDegradationReason =
  | "push_stale"
  | "push_closed"
  | "thread_action_missing"
  | "bulk_partial"
  | "replay_commit_errors";

type TriageExecuteResult = Extract<DurableExecutionResult, { kind: "completed" }>;

type EmptyInventoryOutcome = "all_resolved" | "thread_not_eligible" | "no_eligible_findings";

const EMPTY_INVENTORY_MESSAGES: Record<EmptyInventoryOutcome, string> = {
  all_resolved: TRIAGE_ALL_PRIOR_FINDINGS_RESOLVED,
  thread_not_eligible: TRIAGE_THREAD_NOT_ELIGIBLE,
  no_eligible_findings: TRIAGE_NO_ELIGIBLE_FINDINGS,
};

type TriageReportContext = {
  readonly scope: NonNullable<TriageWorkPayload["scope"]> | "all";
  readonly threadRootCommentId: number | undefined;
};

type InventoryAndScope = {
  readonly botIdentity: BotIdentity;
  readonly threads: readonly BotFindingThread[];
  readonly resolutionByRootCommentId: ReadonlyMap<number, ReviewThreadResolution>;
  readonly previouslyResolvedCount: number;
  readonly inventory: readonly BotFindingThread[];
  readonly scopedThreadRootId: number | undefined;
  readonly reportContext: TriageReportContext;
};

function reportOnlyBody(params: {
  readonly message: string;
  readonly headSha: string;
  readonly inventoryCount: number;
  readonly previouslyResolvedCount: number;
  readonly scope: TriageWorkPayload["scope"];
  readonly threadRootCommentId?: number;
}): string {
  const lines = [
    TRIAGE_SUMMARY_SENTINEL,
    "",
    params.scope === "thread" ? "Scoped to 1 finding." : "Full PR triage.",
  ];
  if (params.threadRootCommentId != null) {
    lines.push(`Thread root: \`${params.threadRootCommentId}\``);
  }
  lines.push(
    "",
    params.message,
    "",
    `Evaluated head: \`${params.headSha}\``,
    `Inventory items: ${params.inventoryCount}`,
    `Previously resolved: ${params.previouslyResolvedCount}`,
  );
  return lines.join("\n");
}

function triageReportContext(
  payload: TriageWorkPayload,
  threadRootCommentId?: number,
): TriageReportContext {
  return {
    scope: payload.scope,
    threadRootCommentId: payload.scope === "thread" ? threadRootCommentId : undefined,
  };
}

async function resolveScopedThreadRootId(params: {
  readonly prSurface: PrSurface;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly anchorCommentId: number;
}): Promise<number> {
  try {
    const { comments } = await params.prSurface.listReviewComments();
    return resolveReviewThreadRootId(comments, params.anchorCommentId) ?? params.anchorCommentId;
  } catch (error) {
    const errorObj = toError(error);
    logWarn("triage_thread_root_resolution_failed", {
      owner: params.owner,
      repo: params.repo,
      prNumber: params.prNumber,
      anchorCommentId: params.anchorCommentId,
      message: errorObj.message,
    });
    return params.anchorCommentId;
  }
}

function completedFromPublish(publish: PublishTriageResult): TriageExecuteResult {
  const reasons: TriageDegradationReason[] = [];
  if (publish.pushOutcome === "stale") reasons.push("push_stale");
  if (publish.pushOutcome === "closed") reasons.push("push_closed");
  if (publish.missingThreadAction) reasons.push("thread_action_missing");
  if (publish.partialBulk === true) reasons.push("bulk_partial");
  return reasons.length === 0 ? { kind: "completed" } : { kind: "completed", degradation: reasons };
}

async function ensureTriageNotCancelled(env: DurableExecutionContext) {
  if (await env.shouldAbortPublish()) throw new TriageCancelledError();
}

async function ensureTriageWriteAllowed(params: {
  readonly env: DurableExecutionContext;
  readonly prSurface: PrSurface;
}) {
  await ensureTriageNotCancelled(params.env);
  await assertTriagePullRequestWritable(params.prSurface);
}

function resolveEmptyInventoryOutcome(params: {
  readonly scope: TriageWorkPayload["scope"];
  readonly scopedThreadRootId: number | undefined;
  readonly threads: readonly BotFindingThread[];
}): EmptyInventoryOutcome {
  if (params.scope === "thread") {
    const threadMatchesKnownFinding =
      params.scopedThreadRootId != null &&
      params.threads.some((thread) => thread.rootCommentId === params.scopedThreadRootId);
    return threadMatchesKnownFinding ? "all_resolved" : "thread_not_eligible";
  }
  return params.threads.length === 0 ? "no_eligible_findings" : "all_resolved";
}

async function handleForkPrReport(params: {
  readonly env: DurableExecutionContext;
  readonly pool: Pool;
  readonly item: TriageWorkItem;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly scope: NonNullable<TriageWorkPayload["scope"]> | "all";
  readonly leaseEpoch: number | null;
}): Promise<TriageExecuteResult> {
  await ensureTriageNotCancelled(params.env);
  await publishTriageReportOnly({
    pool: params.pool,
    workItemId: params.item.id,
    resourceKey: params.item.resourceKey,
    installationId: params.item.installationId,
    prSurface: params.prSurface,
    owner: params.item.owner,
    repo: params.item.repo,
    prNumber: params.item.prNumber,
    headSha: params.headSha,
    inventory: [],
    previouslyResolvedCount: 0,
    leaseEpoch: params.leaseEpoch,
    body: reportOnlyBody({
      message: TRIAGE_FORK_PR_NOTICE,
      headSha: params.headSha,
      inventoryCount: 0,
      previouslyResolvedCount: 0,
      scope: params.scope,
    }),
  });
  return {
    kind: "completed",
  };
}

async function resolveInventoryAndScope(params: {
  readonly getBotIdentity: () => Promise<BotIdentity>;
  readonly cfg: Config;
  readonly pool: Pool;
  readonly item: TriageWorkItem;
  readonly prSurface: PrSurface;
  readonly scope: NonNullable<TriageWorkPayload["scope"]> | "all";
}): Promise<InventoryAndScope> {
  const payload = params.item.payload;
  const botIdentity = await params.getBotIdentity();
  const eligibleReviews = await listTriageEligibleInlineReviews(
    params.pool,
    params.item.resourceKey,
  );
  const resolutionResult = await params.prSurface.listInlineReviewThreads();
  const findingInventory = await loadFindingInventoryFromThreads(params.prSurface, {
    threads: resolutionResult,
    botLogin: botIdentity.login,
    renames: new Map(),
    deletedPaths: new Set(),
  });
  const threads = (
    await fetchBotFindingThreads(params.prSurface, {
      botUserId: botIdentity.userId,
      botLogin: botIdentity.login,
      inventory: findingInventory,
      publishRecordLenses: eligibleReviews,
      maintainerDecisionAssociations: params.cfg.associations.maintainerDecision,
    })
  ).threads;
  warnReviewThreadResolutionDegraded(resolutionResult, {
    type: "triage",
    workItemId: params.item.id,
    resourceKey: params.item.resourceKey,
    owner: params.item.owner,
    repo: params.item.repo,
    pr: params.item.prNumber,
  });
  const resolutionByRootCommentId = resolutionResult.byRootCommentId;
  const previouslyResolvedCount = threads.filter(
    (thread) => resolutionByRootCommentId.get(thread.rootCommentId)?.isResolved === true,
  ).length;
  const allUnresolved = threads.filter(
    (thread) => resolutionByRootCommentId.get(thread.rootCommentId)?.isResolved !== true,
  );
  let scopedThreadRootId: number | undefined;
  let inventory = allUnresolved;
  if (params.scope === "thread") {
    if (payload.threadAnchorCommentId != null) {
      scopedThreadRootId =
        payload.needsThreadRootResolution === true
          ? await resolveScopedThreadRootId({
              prSurface: params.prSurface,
              owner: params.item.owner,
              repo: params.item.repo,
              prNumber: params.item.prNumber,
              anchorCommentId: payload.threadAnchorCommentId,
            })
          : payload.threadAnchorCommentId;
      inventory = allUnresolved.filter((thread) => thread.rootCommentId === scopedThreadRootId);
    } else {
      inventory = [];
    }
  }
  return {
    botIdentity,
    threads,
    resolutionByRootCommentId,
    previouslyResolvedCount,
    inventory,
    scopedThreadRootId,
    reportContext: triageReportContext(payload, scopedThreadRootId),
  };
}

async function publishEmptyInventoryReport(params: {
  readonly env: DurableExecutionContext;
  readonly pool: Pool;
  readonly item: TriageWorkItem;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly scope: NonNullable<TriageWorkPayload["scope"]> | "all";
  readonly threads: readonly BotFindingThread[];
  readonly inventory: readonly BotFindingThread[];
  readonly previouslyResolvedCount: number;
  readonly scopedThreadRootId: number | undefined;
  readonly reportContext: TriageReportContext;
  readonly leaseEpoch: number | null;
}): Promise<TriageExecuteResult> {
  await ensureTriageNotCancelled(params.env);
  const outcome = resolveEmptyInventoryOutcome({
    scope: params.scope,
    scopedThreadRootId: params.scopedThreadRootId,
    threads: params.threads,
  });
  const message = EMPTY_INVENTORY_MESSAGES[outcome];
  await publishTriageReportOnly({
    pool: params.pool,
    workItemId: params.item.id,
    resourceKey: params.item.resourceKey,
    installationId: params.item.installationId,
    prSurface: params.prSurface,
    owner: params.item.owner,
    repo: params.item.repo,
    prNumber: params.item.prNumber,
    headSha: params.headSha,
    inventory: params.inventory,
    previouslyResolvedCount: params.previouslyResolvedCount,
    leaseEpoch: params.leaseEpoch,
    ...params.reportContext,
    body: reportOnlyBody({
      message,
      headSha: params.headSha,
      inventoryCount: params.scope === "thread" ? params.inventory.length : params.threads.length,
      previouslyResolvedCount: params.previouslyResolvedCount,
      scope: params.scope,
      threadRootCommentId: params.scopedThreadRootId,
    }),
  });
  return {
    kind: "completed",
  };
}

async function tryResumeStoredPush(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly item: TriageWorkItem;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly headRef: string;
  readonly inventory: readonly BotFindingThread[];
  readonly recoveryInventory: readonly BotFindingThread[];
  readonly resolutionByRootCommentId: ReadonlyMap<number, ReviewThreadResolution>;
  readonly previouslyResolvedCount: number;
  readonly reportContext: TriageReportContext;
  readonly leaseEpoch: number | null;
  readonly signal: AbortSignal;
}): Promise<TriageExecuteResult | null> {
  const publish = await recoverTriagePublication({
    pool: params.pool,
    workItemId: params.item.id,
    resourceKey: params.item.resourceKey,
    installationId: params.item.installationId,
    prSurface: params.prSurface,
    owner: params.item.owner,
    repo: params.item.repo,
    prNumber: params.item.prNumber,
    headSha: params.headSha,
    headRef: params.headRef,
    inventory: params.inventory,
    recoveryInventory: params.recoveryInventory,
    resolutionByRootCommentId: params.resolutionByRootCommentId,
    previouslyResolvedCount: params.previouslyResolvedCount,
    leaseEpoch: params.leaseEpoch,
    signal: params.signal,
    ...params.reportContext,
  });
  if (publish == null) return null;
  return completedFromPublish(publish);
}

async function resolveTriggererGitPerson(params: {
  readonly prSurface: PrSurface;
  readonly commenterId?: number;
  readonly botIdentity: BotIdentity;
}): Promise<GitPerson | null> {
  if (params.commenterId == null) return null;
  if (params.commenterId === params.botIdentity.userId) return null;
  try {
    const data = await params.prSurface.lookupGitHubUser(params.commenterId);
    if (data == null) return null;
    return gitPersonFromGithubUser(data);
  } catch (error) {
    const errorObj = toError(error);
    logWarn("triage_commit_identity_lookup_failed", {
      commenterId: params.commenterId,
      message: errorObj.message,
    });
    return null;
  }
}

type TriageCanonicalOutput = {
  readonly mode: "apply" | "preview";
  readonly payload: TriagePayload;
  readonly hunks: readonly TriagePreviewHunk[];
};

function triageInputFingerprint(params: {
  readonly headSha: string;
  readonly mode: "apply" | "preview";
  readonly scope: NonNullable<TriageWorkPayload["scope"]> | "all";
  readonly scopedThreadRootId: number | undefined;
  readonly inventory: readonly BotFindingThread[];
}): string {
  return canonicalInputFingerprint({
    artifactVersion: 1,
    headSha: params.headSha,
    mode: params.mode,
    scope: params.scope,
    scopedThreadRootId: params.scopedThreadRootId ?? null,
    inventory: params.inventory.map((thread) => ({
      rootCommentId: thread.rootCommentId,
      path: thread.path,
      line: thread.line,
      severity: thread.severity ?? null,
      findingId: thread.findingId ?? null,
      humanReplyCount: thread.humanReplies.length,
      humanReplies: thread.humanReplies,
      authorizedReplies: thread.authorizedReplies ?? [],
      hasAuthorizedMaintainerDecision: hasAuthorizedMaintainerDecision(thread),
    })),
  });
}

function decodeTriageCanonicalOutput(
  raw: unknown,
  expectedMode: "apply" | "preview",
  inventory: readonly BotFindingThread[],
): TriageCanonicalOutput | null {
  if (!isRecord(raw) || raw.mode !== expectedMode || !Array.isArray(raw.hunks)) {
    return null;
  }
  const parsedPayload = v.safeParse(TriagePayloadSchema, raw.payload);
  if (!parsedPayload.success) return null;
  const fixedVerdicts = parsedPayload.output.verdicts.filter(
    (verdict): verdict is Extract<TriageVerdict, { verdict: "fixed" }> =>
      verdict.verdict === "fixed",
  );
  const fixedCommitShas = new Set(fixedVerdicts.map((verdict) => verdict.commitSha.toLowerCase()));
  const validationIssues = validateTriageVerdicts({
    payload: parsedPayload.output,
    inventory: inventory.map((thread) => ({
      threadRootCommentId: thread.rootCommentId,
      hasAuthorizedMaintainerDecision: hasAuthorizedMaintainerDecision(thread),
    })),
    committedShas: [...fixedCommitShas],
  });
  if (validationIssues.length > 0) return null;
  const fixedShaByThreadId = new Map(
    fixedVerdicts.map((verdict) => [verdict.threadRootCommentId, verdict.commitSha.toLowerCase()]),
  );
  const seenHunkIds = new Set<number>();
  const seenCommitShas = new Set<string>();
  const hunks: TriagePreviewHunk[] = [];
  for (const entry of raw.hunks) {
    if (!isRecord(entry)) return null;
    if (
      typeof entry.threadRootCommentId !== "number" ||
      !Number.isInteger(entry.threadRootCommentId) ||
      entry.threadRootCommentId <= 0 ||
      typeof entry.subject !== "string" ||
      entry.subject.length === 0 ||
      typeof entry.diff !== "string" ||
      (entry.body !== undefined && !isStringArray(entry.body))
    ) {
      return null;
    }
    const commitSha = fixedShaByThreadId.get(entry.threadRootCommentId);
    if (
      commitSha == null ||
      seenHunkIds.has(entry.threadRootCommentId) ||
      seenCommitShas.has(commitSha)
    ) {
      return null;
    }
    seenHunkIds.add(entry.threadRootCommentId);
    seenCommitShas.add(commitSha);
    hunks.push({
      threadRootCommentId: entry.threadRootCommentId,
      subject: entry.subject,
      ...(isStringArray(entry.body) ? { body: entry.body } : {}),
      diff: entry.diff,
    });
  }
  if (seenCommitShas.size !== fixedCommitShas.size) return null;
  return {
    mode: expectedMode,
    payload: parsedPayload.output,
    hunks,
  };
}

function redactTriageVerdict(verdict: TriageVerdict): TriageVerdict {
  switch (verdict.verdict) {
    case "fixed":
      return { ...verdict, evidence: redactOutboundSecrets(verdict.evidence) };
    case "already-resolved":
      return { ...verdict, evidence: redactOutboundSecrets(verdict.evidence) };
    case "dismissed":
      return { ...verdict, evidence: redactOutboundSecrets(verdict.evidence) };
    case "skipped":
      return { ...verdict, reason: redactOutboundSecrets(verdict.reason) };
    default: {
      const exhaustive: never = verdict;
      return exhaustive;
    }
  }
}

function sanitizeTriageCanonicalOutput(
  output: TriageCanonicalOutput,
  workItemId: string,
): TriageCanonicalOutput {
  const flaggedThreadIds = new Set(
    output.hunks
      .filter(
        (hunk) => hunk.binaryContainsSecret === true || containsHighConfidenceSecret(hunk.diff),
      )
      .map((hunk) => hunk.threadRootCommentId),
  );
  const withheldShas = new Set(
    output.payload.verdicts.flatMap((verdict) =>
      verdict.verdict === "fixed" && flaggedThreadIds.has(verdict.threadRootCommentId)
        ? [verdict.commitSha.toLowerCase()]
        : [],
    ),
  );
  if (flaggedThreadIds.size > 0) {
    logWarn("triage_patch_secret_withheld", {
      workItemId,
      threadRootCommentIds: [...flaggedThreadIds],
    });
  }
  return {
    mode: output.mode,
    payload: {
      verdicts: output.payload.verdicts.map((verdict) =>
        verdict.verdict === "fixed" && withheldShas.has(verdict.commitSha.toLowerCase())
          ? {
              verdict: "skipped",
              threadRootCommentId: verdict.threadRootCommentId,
              reason: TRIAGE_SECRET_SKIP_REASON,
            }
          : redactTriageVerdict(verdict),
      ),
    },
    hunks: output.hunks
      .filter((hunk) => !flaggedThreadIds.has(hunk.threadRootCommentId))
      .map((hunk) => ({
        threadRootCommentId: hunk.threadRootCommentId,
        subject: redactOutboundSecrets(hunk.subject),
        ...(hunk.body !== undefined
          ? { body: hunk.body.filter((line) => redactOutboundSecrets(line) === line) }
          : {}),
        diff: hunk.diff,
      })),
  };
}

function buildTriageHunks(params: {
  readonly checkout: Pick<WritablePrCheckout, "listCommittedDetails">;
  readonly payload: TriagePayload;
  readonly commitByThreadRootCommentId?: ReadonlyMap<number, string>;
}): readonly TriagePreviewHunk[] {
  const details = params.checkout.listCommittedDetails();
  if (details.length === 0) return [];
  const threadIdBySha = new Map<string, number>();
  if (params.commitByThreadRootCommentId != null) {
    for (const [threadRootCommentId, sha] of params.commitByThreadRootCommentId.entries()) {
      threadIdBySha.set(sha.toLowerCase(), threadRootCommentId);
    }
  }
  for (const verdict of params.payload.verdicts) {
    if (verdict.verdict === "fixed") {
      const key = verdict.commitSha.toLowerCase();
      if (!threadIdBySha.has(key)) {
        threadIdBySha.set(key, verdict.threadRootCommentId);
      }
    }
  }
  const hunks: TriagePreviewHunk[] = [];
  for (const detail of details) {
    const threadRootCommentId = threadIdBySha.get(detail.sha.toLowerCase());
    if (threadRootCommentId == null) continue;
    hunks.push({
      threadRootCommentId,
      subject: detail.subject,
      ...(detail.body !== undefined ? { body: detail.body } : {}),
      diff: detail.diff,
      ...(detail.binaryContainsSecret === true ? { binaryContainsSecret: true } : {}),
    });
  }
  return hunks;
}

function remapAppliedPayload(params: {
  readonly payload: TriagePayload;
  readonly appliedCommits: ReadonlyMap<number, string>;
}): TriagePayload {
  const replayedShaByOriginalSha = new Map<string, string>();
  for (const verdict of params.payload.verdicts) {
    if (verdict.verdict !== "fixed") continue;
    const sha = params.appliedCommits.get(verdict.threadRootCommentId);
    if (sha != null) {
      replayedShaByOriginalSha.set(verdict.commitSha.toLowerCase(), sha);
    }
  }
  const verdicts: TriageVerdict[] = [];
  for (const verdict of params.payload.verdicts) {
    if (verdict.verdict === "fixed") {
      const sha =
        params.appliedCommits.get(verdict.threadRootCommentId) ??
        replayedShaByOriginalSha.get(verdict.commitSha.toLowerCase());
      verdicts.push(
        sha != null
          ? { ...verdict, commitSha: sha }
          : {
              verdict: "skipped",
              threadRootCommentId: verdict.threadRootCommentId,
              reason: TRIAGE_REPLAY_SKIP_REASON,
            },
      );
    } else {
      verdicts.push(verdict);
    }
  }
  return { verdicts };
}

type TerminalDegradedReportParams = {
  readonly pool: Pool;
  readonly item: TriageWorkItem;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly scope: NonNullable<TriageWorkPayload["scope"]> | "all";
  readonly inventory: readonly BotFindingThread[];
  readonly previouslyResolvedCount: number;
  readonly reportContext: TriageReportContext;
  readonly leaseEpoch: number | null;
};

async function publishTerminalDegradedReport(
  params: TerminalDegradedReportParams,
  message: string,
  degradation: TriageDegradationReason,
): Promise<TriageExecuteResult> {
  await publishTriageReportOnly({
    pool: params.pool,
    workItemId: params.item.id,
    resourceKey: params.item.resourceKey,
    installationId: params.item.installationId,
    prSurface: params.prSurface,
    owner: params.item.owner,
    repo: params.item.repo,
    prNumber: params.item.prNumber,
    headSha: params.headSha,
    inventory: params.inventory,
    previouslyResolvedCount: params.previouslyResolvedCount,
    leaseEpoch: params.leaseEpoch,
    ...params.reportContext,
    body: reportOnlyBody({
      message,
      headSha: params.headSha,
      inventoryCount: params.inventory.length,
      previouslyResolvedCount: params.previouslyResolvedCount,
      scope: params.scope,
      threadRootCommentId: params.reportContext.threadRootCommentId,
    }),
  });
  return {
    kind: "completed",
    degradation: [degradation] satisfies readonly TriageDegradationReason[],
  };
}

function publishClosedPrReport(params: TerminalDegradedReportParams): Promise<TriageExecuteResult> {
  return publishTerminalDegradedReport(params, TRIAGE_CLOSED_PR_NOTICE, "push_closed");
}

function publishStaleHeadReport(
  params: TerminalDegradedReportParams,
): Promise<TriageExecuteResult> {
  return publishTerminalDegradedReport(params, TRIAGE_STALE_HEAD_NOTICE, "push_stale");
}

async function runPhasedTriage(params: {
  readonly env: DurableExecutionContext;
  readonly cfg: Config;
  readonly pool: Pool;
  readonly item: TriageWorkItem;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly headRef: string;
  readonly botIdentity: BotIdentity;
  readonly scope: NonNullable<TriageWorkPayload["scope"]> | "all";
  readonly scopedThreadRootId: number | undefined;
  readonly inventory: readonly BotFindingThread[];
  readonly resolutionByRootCommentId: ReadonlyMap<number, ReviewThreadResolution>;
  readonly previouslyResolvedCount: number;
  readonly reportContext: TriageReportContext;
  readonly leaseEpoch: number | null;
  readonly signal: AbortSignal;
  readonly mode: "apply" | "preview";
}): Promise<TriageExecuteResult> {
  const inputFingerprint = triageInputFingerprint({
    headSha: params.headSha,
    mode: params.mode,
    scope: params.scope,
    scopedThreadRootId: params.scopedThreadRootId,
    inventory: params.inventory,
  });
  const fence = fenceForEpoch(params.leaseEpoch);
  const preview = params.mode === "preview";

  const openCheckoutContext = async () => {
    const triggerer = await resolveTriggererGitPerson({
      prSurface: params.prSurface,
      commenterId: params.item.payload.commenterId,
      botIdentity: params.botIdentity,
    });
    const commitAttribution = buildTriageCommitAttribution({
      botIdentity: params.botIdentity,
      triggerer,
    });
    const { token } = await params.prSurface.gitCredentialAuth();
    return { commitAttribution, token };
  };

  return runPhasedExecutor<TriageCanonicalOutput, TriageExecuteResult>({
    pool: params.pool,
    workItemId: params.item.id,
    artifactKind: "triage_payload",
    headSha: params.headSha,
    inputFingerprint,
    fence,
    maxPublicationAttempts: maxAttempts(params.cfg),
    redact: (output) => sanitizeTriageCanonicalOutput(output, params.item.id),
    decode: (raw) => decodeTriageCanonicalOutput(raw, params.mode, params.inventory),
    checkFreshness: async () => {
      await ensureTriageNotCancelled(params.env);
      return { ok: true as const };
    },
    produce: async () => {
      await params.env.beginAttempt();
      const { commitAttribution, token } = await openCheckoutContext();
      return withWritablePrCheckout(
        {
          owner: params.item.owner,
          repo: params.item.repo,
          headRef: params.headRef,
          headSha: params.headSha,
          installationToken: token,
          botIdentity: params.botIdentity,
          commitAttribution,
          beforeCommit: preview
            ? () => ensureTriageNotCancelled(params.env)
            : () =>
                ensureTriageWriteAllowed({
                  env: params.env,
                  prSurface: params.prSurface,
                }),
          beforePush: async () => {
            throw new AppError({
              domain: "triage",
              kind: "produce_push_blocked",
              message: "Triage produce phase cannot push",
            });
          },
        },
        async (checkout) => {
          let result: Awaited<ReturnType<typeof runFullPrTriage>>;
          try {
            result = await runFullPrTriage({
              cfg: params.cfg,
              owner: params.item.owner,
              repo: params.item.repo,
              prNumber: params.item.prNumber,
              headSha: params.headSha,
              checkout,
              inventory: params.inventory,
              cwd: checkout.dir,
              scope: params.scope,
              refreshBeforeTool: async () => ensureTriageNotCancelled(params.env),
              escalation: params.env.escalation,
              sessionContext: params.env.durability,
              signal: params.signal,
            });
          } catch (error) {
            if (!(error instanceof TriageClosedPullRequestError)) throw error;
            return {
              kind: "short_circuit" as const,
              result: await publishClosedPrReport(params),
            };
          }
          await ensureTriageNotCancelled(params.env);
          if (!result.submitted || !result.payload) {
            throw new AppError({
              domain: "triage",
              kind: "missing_submit",
              message: "Triage run ended without submitTriage",
            });
          }
          const hunks = buildTriageHunks({
            checkout,
            payload: result.payload,
            commitByThreadRootCommentId: result.commitByThreadRootCommentId,
          });
          return {
            kind: "output" as const,
            output: {
              mode: params.mode,
              payload: result.payload,
              hunks,
            },
          };
        },
      );
    },
    project: async (output) => {
      await ensureTriageNotCancelled(params.env);
      if (output.mode === "preview") {
        await publishTriagePreview({
          pool: params.pool,
          workItemId: params.item.id,
          resourceKey: params.item.resourceKey,
          installationId: params.item.installationId,
          prSurface: params.prSurface,
          owner: params.item.owner,
          repo: params.item.repo,
          prNumber: params.item.prNumber,
          headSha: params.headSha,
          inventory: params.inventory,
          previouslyResolvedCount: params.previouslyResolvedCount,
          leaseEpoch: params.leaseEpoch,
          hunks: output.hunks,
          payload: output.payload,
          ...params.reportContext,
        });
        return { kind: "completed" };
      }

      if (output.hunks.length === 0) {
        const publish = await publishTriage({
          pool: params.pool,
          workItemId: params.item.id,
          resourceKey: params.item.resourceKey,
          installationId: params.item.installationId,
          prSurface: params.prSurface,
          owner: params.item.owner,
          repo: params.item.repo,
          prNumber: params.item.prNumber,
          headSha: params.headSha,
          checkout: {
            headRef: params.headRef,
            push: async () => {
              throw new AppError({
                domain: "triage",
                kind: "produce_push_blocked",
                message: "No-commit triage checkout cannot push",
              });
            },
            listCommittedShas: () => [],
            listCommittedDetails: () => [],
          },
          inventory: params.inventory,
          resolutionByRootCommentId: params.resolutionByRootCommentId,
          payload: output.payload,
          previouslyResolvedCount: params.previouslyResolvedCount,
          leaseEpoch: params.leaseEpoch,
          signal: params.signal,
          ...params.reportContext,
        });
        return completedFromPublish(publish);
      }

      const { commitAttribution, token } = await openCheckoutContext();
      try {
        return await withWritablePrCheckout(
          {
            owner: params.item.owner,
            repo: params.item.repo,
            headRef: params.headRef,
            headSha: params.headSha,
            installationToken: token,
            botIdentity: params.botIdentity,
            commitAttribution,
            beforeCommit: () =>
              ensureTriageWriteAllowed({
                env: params.env,
                prSurface: params.prSurface,
              }),
            beforePush: () =>
              ensureTriageWriteAllowed({
                env: params.env,
                prSurface: params.prSurface,
              }),
          },
          async (checkout) => {
            let replayed: Awaited<ReturnType<typeof replayPreviewHunks>>;
            try {
              replayed = await replayPreviewHunks({
                checkout,
                hunks: output.hunks,
              });
            } catch (error) {
              if (!(error instanceof TriageClosedPullRequestError)) throw error;
              return publishClosedPrReport(params);
            }
            const payload = remapAppliedPayload({
              payload: output.payload,
              appliedCommits: replayed.commitByThreadRootCommentId,
            });
            await ensureTriageNotCancelled(params.env);
            const publish = await publishTriage({
              pool: params.pool,
              workItemId: params.item.id,
              resourceKey: params.item.resourceKey,
              installationId: params.item.installationId,
              prSurface: params.prSurface,
              owner: params.item.owner,
              repo: params.item.repo,
              prNumber: params.item.prNumber,
              headSha: params.headSha,
              checkout,
              inventory: params.inventory,
              resolutionByRootCommentId: params.resolutionByRootCommentId,
              payload,
              previouslyResolvedCount: params.previouslyResolvedCount,
              leaseEpoch: params.leaseEpoch,
              signal: params.signal,
              ...params.reportContext,
            });
            const completed = completedFromPublish(publish);
            const replayDegradation: readonly TriageDegradationReason[] =
              replayed.commitErrors.length > 0 ? ["replay_commit_errors"] : [];
            if (replayDegradation.length > 0) {
              return {
                kind: "completed",
                degradation: [...(completed.degradation ?? []), ...replayDegradation],
              };
            }
            return completed;
          },
        );
      } catch (error) {
        if (error instanceof AppError && error.code === "pr_workspace.head_sha_mismatch") {
          return publishStaleHeadReport(params);
        }
        throw error;
      }
    },
  });
}

async function runBulkFromPreview(params: {
  readonly env: DurableExecutionContext;
  readonly cfg: Config;
  readonly pool: Pool;
  readonly item: TriageWorkItem;
  readonly prSurface: PrSurface;
  readonly headSha: string;
  readonly headRef: string;
  readonly botIdentity: BotIdentity;
  readonly scope: NonNullable<TriageWorkPayload["scope"]> | "all";
  readonly inventory: readonly BotFindingThread[];
  readonly approvedHunks: readonly {
    readonly threadRootCommentId: number;
    readonly subject: string;
    readonly diff: string;
  }[];
  readonly resolutionByRootCommentId: ReadonlyMap<number, ReviewThreadResolution>;
  readonly previouslyResolvedCount: number;
  readonly reportContext: TriageReportContext;
  readonly leaseEpoch: number | null;
  readonly signal: AbortSignal;
  readonly preview: StoredTriagePreviewDetail;
  readonly approvedIds: ReadonlySet<number>;
  readonly excludedIds: ReadonlySet<number>;
  readonly notInPreviewIds: ReadonlySet<number>;
}): Promise<TriageExecuteResult> {
  const triggerer = await resolveTriggererGitPerson({
    prSurface: params.prSurface,
    commenterId: params.item.payload.commenterId,
    botIdentity: params.botIdentity,
  });
  const commitAttribution = buildTriageCommitAttribution({
    botIdentity: params.botIdentity,
    triggerer,
  });
  const { token } = await params.prSurface.gitCredentialAuth();
  return withWritablePrCheckout(
    {
      owner: params.item.owner,
      repo: params.item.repo,
      headRef: params.headRef,
      headSha: params.headSha,
      installationToken: token,
      botIdentity: params.botIdentity,
      commitAttribution,
      beforeCommit: () =>
        ensureTriageWriteAllowed({
          env: params.env,
          prSurface: params.prSurface,
        }),
      beforePush: () =>
        ensureTriageWriteAllowed({
          env: params.env,
          prSurface: params.prSurface,
        }),
    },
    async (checkout) => {
      let replayed: Awaited<ReturnType<typeof replayPreviewHunks>>;
      try {
        replayed = await replayPreviewHunks({
          checkout,
          hunks: params.approvedHunks,
        });
      } catch (error) {
        if (!(error instanceof TriageClosedPullRequestError)) throw error;
        return publishClosedPrReport(params);
      }
      const payload = remapBulkPayload({
        payload: params.preview.payload,
        approvedIds: params.approvedIds,
        appliedCommits: replayed.commitByThreadRootCommentId,
      });
      await ensureTriageNotCancelled(params.env);
      const publish = await publishTriage({
        pool: params.pool,
        workItemId: params.item.id,
        resourceKey: params.item.resourceKey,
        installationId: params.item.installationId,
        prSurface: params.prSurface,
        owner: params.item.owner,
        repo: params.item.repo,
        prNumber: params.item.prNumber,
        headSha: params.headSha,
        checkout,
        inventory: params.inventory,
        resolutionByRootCommentId: params.resolutionByRootCommentId,
        payload,
        previouslyResolvedCount: params.previouslyResolvedCount,
        leaseEpoch: params.leaseEpoch,
        signal: params.signal,
        bulkClassification: {
          excludedIds: params.excludedIds,
          notInPreviewIds: params.notInPreviewIds,
          commitByThreadRootCommentId: replayed.commitByThreadRootCommentId,
          commitErrors: replayed.commitErrors,
        },
        ...params.reportContext,
      });
      const completed = completedFromPublish(publish);
      const replayDegradation: readonly TriageDegradationReason[] =
        replayed.commitErrors.length > 0 ? ["replay_commit_errors"] : [];
      if (replayDegradation.length > 0 || publish.partialBulk === true) {
        return {
          kind: "completed",
          degradation: [...(completed.degradation ?? []), ...replayDegradation],
        };
      }
      return completed;
    },
  );
}

function bulkPreviewError(preview: StoredTriagePreviewDetail | null, headSha: string) {
  if (preview == null) return TRIAGE_BULK_REQUIRES_PREVIEW;
  if (preview.headSha.toLowerCase() !== headSha.toLowerCase()) return TRIAGE_BULK_PREVIEW_STALE;
  return undefined;
}

export function createTriageWorkExecution({
  cfg,
  pool,
  installationSurface = productionInstallationSurface,
}: WorkExecutionDependencies): WorkExecution<"triage"> {
  const getBotIdentity = () => installationSurface.botIdentity(cfg);

  const executeTriage: (
    item: Parameters<WorkExecution<"triage">["execute"]>[0],
    env: DurableExecutionContext,
  ) => Promise<TriageExecuteResult | undefined> = async (item, env) => {
    const scope = item.payload.scope;
    const mode = triageMode(item.payload);
    const { prSurface } = env;
    const headSha = env.headSha;
    await ensureTriageNotCancelled(env);
    const branch = pullRequestBranchInfo((await prSurface.getHead()).pullRequest);
    await ensureTriageNotCancelled(env);
    if (!branch.sameRepo && mode !== "preview") {
      return handleForkPrReport({
        env,
        pool,
        item,
        prSurface,
        headSha,
        scope,
        leaseEpoch: env.leaseEpoch,
      });
    }

    if (
      mode === "bulk" &&
      (await createPublishContext(pool, {
        workItemId: item.id,
        resourceKey: item.resourceKey,
        reviewLens: TRIAGE_PUBLISH_LENS,
      }).completed("triage_report"))
    ) {
      return undefined;
    }

    const storedPreview =
      mode === "bulk"
        ? parseStoredTriagePreviewDetail(
            await createPublishContext(pool, {
              resourceKey: item.resourceKey,
              reviewLens: TRIAGE_PUBLISH_LENS,
            }).withoutNewer("triage_preview", "triage_report"),
          )
        : null;
    const previewError = mode === "bulk" ? bulkPreviewError(storedPreview, headSha) : undefined;
    if (previewError != null) {
      await publishTriageReportOnly({
        pool,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        installationId: item.installationId,
        prSurface,
        owner: item.owner,
        repo: item.repo,
        prNumber: item.prNumber,
        headSha,
        inventory: [],
        previouslyResolvedCount: 0,
        leaseEpoch: env.leaseEpoch,
        body: reportOnlyBody({
          message: previewError,
          headSha,
          inventoryCount: 0,
          previouslyResolvedCount: 0,
          scope,
        }),
      });
      return { kind: "completed" };
    }

    const discovered = await resolveInventoryAndScope({
      getBotIdentity,
      cfg,
      pool,
      item,
      prSurface,
      scope,
    });
    await ensureTriageNotCancelled(env);

    const currentInventory = discovered.inventory;
    const excludeIds = new Set(item.payload.excludeThreadRootCommentIds ?? []);
    const approval =
      mode === "bulk" && storedPreview != null
        ? previewApprovalSets({
            inventory: currentInventory,
            preview: storedPreview,
            excludeIds,
          })
        : null;

    const doneStep = mode === "preview" ? "triage_preview" : "triage_report";
    if (
      await createPublishContext(pool, {
        workItemId: item.id,
        resourceKey: item.resourceKey,
        reviewLens: "triage",
      }).completed(doneStep)
    ) {
      return undefined;
    }

    await ensureTriageNotCancelled(env);

    const resumeParams = {
      env,
      cfg,
      pool,
      item,
      prSurface,
      headSha,
      headRef: branch.headRef,
      inventory: approval?.approvedInventory ?? currentInventory,
      recoveryInventory: discovered.threads,
      resolutionByRootCommentId: discovered.resolutionByRootCommentId,
      previouslyResolvedCount: discovered.previouslyResolvedCount,
      reportContext: discovered.reportContext,
      leaseEpoch: env.leaseEpoch,
      signal: env.signal,
    };

    if (mode !== "preview") {
      const resumed = await tryResumeStoredPush(resumeParams);
      if (resumed != null) return resumed;
    }

    if (currentInventory.length === 0) {
      return publishEmptyInventoryReport({
        env,
        pool,
        item,
        prSurface,
        headSha,
        scope,
        threads: discovered.threads,
        inventory: discovered.inventory,
        previouslyResolvedCount: discovered.previouslyResolvedCount,
        scopedThreadRootId: discovered.scopedThreadRootId,
        reportContext: discovered.reportContext,
        leaseEpoch: env.leaseEpoch,
      });
    }

    if (mode === "bulk" && approval != null && approval.approvedInventory.length === 0) {
      await publishTriageReportOnly({
        pool,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        installationId: item.installationId,
        prSurface,
        owner: item.owner,
        repo: item.repo,
        prNumber: item.prNumber,
        headSha,
        inventory: currentInventory,
        previouslyResolvedCount: discovered.previouslyResolvedCount,
        leaseEpoch: env.leaseEpoch,
        ...discovered.reportContext,
        body: reportOnlyBody({
          message: `No approved findings to apply. Excluded: ${
            [...approval.excludedIds].join(", ") || "none"
          }. Not in preview: ${[...approval.notInPreviewIds].join(", ") || "none"}.`,
          headSha,
          inventoryCount: currentInventory.length,
          previouslyResolvedCount: discovered.previouslyResolvedCount,
          scope,
        }),
      });
      return { kind: "completed" };
    }

    switch (mode) {
      case "bulk":
        if (storedPreview == null || approval == null) {
          throw new AppError({
            domain: "triage",
            kind: "invalid_preview",
            message: "Bulk apply reached execution without a parsed preview",
          });
        }
        await env.beginAttempt();
        return runBulkFromPreview({
          ...resumeParams,
          cfg,
          botIdentity: discovered.botIdentity,
          scope,
          inventory: currentInventory,
          approvedHunks: approval.approvedHunks,
          preview: storedPreview,
          approvedIds: approval.approvedIds,
          excludedIds: approval.excludedIds,
          notInPreviewIds: approval.notInPreviewIds,
        });
      case "preview":
      case "apply":
        return runPhasedTriage({
          ...resumeParams,
          inventory: currentInventory,
          scopedThreadRootId: discovered.scopedThreadRootId,
          cfg,
          botIdentity: discovered.botIdentity,
          scope,
          mode,
        });
      default: {
        const exhaustive: never = mode;
        return exhaustive;
      }
    }
  };

  return {
    execute: async (item, env) => {
      const result = await executeTriage(item, env);
      if (result == null) return { kind: "completed" };
      const durableDegradations = result.degradation;
      const durableDegradation = durableDegradations?.[0];
      return {
        ...result,
        completion: {
          kind: "triage",
          scope: item.payload.scope,
          ...(durableDegradation != null
            ? {
                outcome: "degraded",
                durableDegradation,
                ...(durableDegradations != null && durableDegradations.length > 0
                  ? { durableDegradations }
                  : {}),
              }
            : { outcome: "published" }),
        },
      };
    },
    onTerminalFailure: async (item, prSurface) => {
      if (!prSurface) return;
      if (
        await createPublishContext(pool, {
          workItemId: item.id,
          resourceKey: item.resourceKey,
          reviewLens: "triage",
        }).completed("triage_report")
      ) {
        return;
      }
      const marker = operationIntentMarker("triage:terminal_failure", item.id);
      const botLogin = await prSurface.getBotLogin();
      const existing = await recoverMarkedConversationReply(prSurface, marker, botLogin);
      if (existing.kind === "reconciled") return;
      await prSurface.replyAt(
        { kind: "prConversation", prNumber: item.prNumber },
        `${TRIAGE_FAILURE_MESSAGE}\n${marker}`,
      );
    },
  };
}
