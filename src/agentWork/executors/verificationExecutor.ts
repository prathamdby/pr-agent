import * as v from "valibot";
import type { WorkExecution, WorkExecutionDependencies } from "../durableJob.ts";
import { productionInstallationSurface } from "../installationSurface.ts";

import {
  isProviderAuthFailedError,
  isProviderBillingExhaustedError,
} from "../../agent/providers.ts";
import { AppError } from "../../errors/appError.ts";
import { logInfo, logWarn } from "../../evlog.ts";
import { isKnownNoAcceptanceMutationError } from "../../github/githubErrors.ts";
import {
  decodePostedReply,
  recoverMarkedConversationReply,
} from "../../github/prSurfaceMutation.ts";
import {
  verificationFailureTextForReason,
  type VerificationFailureReason,
} from "../../review/ci.ts";
import {
  operationIntentMarker,
  publishOnce,
  verificationFailureReplyOperationKey,
} from "../publishOnce.ts";
import { warnReviewThreadResolutionDegraded } from "../../github/reviewThreadResolution.ts";
import {
  bindSurfaceBotUserId,
  loadFindingInventoryFromThreads,
} from "../../review/findingMarker.ts";
import { loadRepoPolicy, type RepoPolicyResult } from "../../review/repoPolicy.ts";
import type { ListCommitCompareFilesResult } from "../../github/ciStatus.ts";
import { extractPullRequestBaseSha } from "../../github/prSurface.ts";
import {
  fetchBotFindingThreads,
  hasAuthorizedMaintainerDecision,
  type BotFindingThread,
  type FindingObjection,
} from "../../review/run/reviewPriorFeedback.ts";
import { parseCommentableRightLineRanges } from "../../prWorkspace/reviewDiffIndex.ts";
import {
  formatVerificationValidationError,
  validateVerificationVerdicts,
  VerificationPayloadSchema,
  type CommitDiffMetadata,
  type CommitFileDiffMetadata,
  type VerificationPayload,
} from "../../review/verificationSchema.ts";
import { canonicalInputFingerprint, decodeCanonicalArtifact } from "../canonicalArtifact.ts";
import { runPhasedExecutor } from "../executorKernel.ts";
import { workOutputInputFingerprint } from "../saveThenPublish.ts";
import {
  postgresVerdictProjectionStore,
  type VerdictProjectionRow,
} from "../verdictProjectionRepository.ts";
import {
  buildVerificationVerdictProjectionPayload,
  projectVerdictOutboxRow,
} from "../verdictProjector.ts";
import { getWorkOutputArtifact } from "../workOutputArtifactRepository.ts";
import { fenceForEpoch } from "../writeFence.ts";

function commitDiffMetadataFromCompare(compared: ListCommitCompareFilesResult): CommitDiffMetadata {
  const files: CommitFileDiffMetadata[] =
    compared.fileDiffs != null
      ? compared.fileDiffs.map((file) => {
          const hunks =
            typeof file.patch === "string" && file.patch.length > 0
              ? parseCommentableRightLineRanges(file.patch)
              : undefined;
          return {
            path: file.path,
            ...(file.previousPath != null ? { previousPath: file.previousPath } : {}),
            ...(hunks != null ? { hunks } : {}),
          };
        })
      : compared.files.map((filePath) => ({ path: filePath }));
  const complete =
    !compared.truncated &&
    compared.fileDiffs != null &&
    files.every((file) => file.hunks != null && file.hunks.length > 0);
  return { complete, files };
}

const repoPolicyDropSchema = v.strictObject({
  filename: v.string(),
  reason: v.picklist(["body-cut", "file-skipped"]),
  omittedChars: v.optional(v.number()),
});

const repoPolicyRuleSchema = v.strictObject({
  filename: v.string(),
  relativePath: v.string(),
  alwaysApply: v.boolean(),
  globs: v.array(v.string()),
  body: v.string(),
});

const repoPolicyResultSchema = v.variant("kind", [
  v.strictObject({
    kind: v.literal("absent"),
    drops: v.optional(v.array(repoPolicyDropSchema)),
  }),
  v.strictObject({
    kind: v.literal("invalid"),
    reason: v.string(),
    drops: v.optional(v.array(repoPolicyDropSchema)),
  }),
  v.strictObject({
    kind: v.literal("ok"),
    policy: v.strictObject({ rules: v.array(repoPolicyRuleSchema) }),
    drops: v.optional(v.array(repoPolicyDropSchema)),
  }),
]);

const verificationArtifactSchema = v.strictObject({
  payload: VerificationPayloadSchema,
  policyResult: repoPolicyResultSchema,
});

type SavedVerificationArtifact = {
  readonly payload: VerificationPayload;
  readonly policyResult: RepoPolicyResult;
};
import { loadPullRequestDiscussion } from "../../agent/discussion/pullRequestDiscussion.ts";
import { runVerification } from "../../agent/verification/verificationRun.ts";
import { publishVerification } from "../../agent/verification/publishVerification.ts";
import {
  clearVerificationFailureSignal,
  publishVerificationFailure,
} from "../../agent/verification/publishVerification.ts";
import {
  MAX_ESCALATED_VERIFICATION_INVENTORY,
  MAX_REPO_POLICY_BYTES,
  MAX_PR_FILES_LISTED,
  MAX_PR_FILES_PATCH_BYTES,
  VERIFICATION_MAX_OBJECTION_ANSWERS_PER_RUN,
  VERIFICATION_PUBLISH_LENS,
} from "../../settings/index.ts";
import { throwIfExecutionAborted } from "../publishOnce.ts";
import { listVerificationEligibleInlineReviews } from "../publishRecordRepository.ts";
import { type DurableExecutionResult } from "../durableJob.ts";
import { escalatedVerificationInventory, maxAttempts } from "../retryPolicy.ts";
import { refreshReviewVerdictAfterVerification } from "../reviewVerdict.ts";
import {
  loadVerificationThreadLedger,
  type VerificationThreadLedger,
} from "../verificationThreadLedger.ts";

import {
  STALE_VERIFICATION_RESULT,
  verificationHeadFreshness,
  type VerificationDegradationReason,
} from "../verificationThreadLedger.ts";

function withoutFindingObjections(thread: BotFindingThread): BotFindingThread {
  return {
    rootCommentId: thread.rootCommentId,
    ...(thread.findingId !== undefined ? { findingId: thread.findingId } : {}),
    lens: thread.lens,
    path: thread.path,
    line: thread.line,
    severity: thread.severity,
    titleSnippet: thread.titleSnippet,
    humanReplies: thread.humanReplies,
    ...(thread.authorizedReplies !== undefined
      ? { authorizedReplies: thread.authorizedReplies }
      : {}),
    ...(thread.untrustedReplies !== undefined ? { untrustedReplies: thread.untrustedReplies } : {}),
    ...(thread.replies !== undefined ? { replies: thread.replies } : {}),
    ...(thread.hasTriageReply !== undefined ? { hasTriageReply: thread.hasTriageReply } : {}),
    ...(thread.verificationStubCommentId !== undefined
      ? { verificationStubCommentId: thread.verificationStubCommentId }
      : {}),
    threadUrl: thread.threadUrl,
  };
}

function withPresentedObjections(
  thread: BotFindingThread,
  objections: readonly FindingObjection[],
): BotFindingThread {
  if (objections.length === 0) return withoutFindingObjections(thread);
  return { ...thread, objections };
}

function validationInventoryFor(threadsForRun: readonly BotFindingThread[]) {
  return threadsForRun.map((thread) => ({
    threadRootCommentId: thread.rootCommentId,
    ...(thread.findingId != null ? { findingId: thread.findingId } : {}),
    path: thread.path,
    line: thread.line,
    hasAuthorizedMaintainerDecision: hasAuthorizedMaintainerDecision(thread),
    ...(thread.objections?.length ? { objections: thread.objections } : {}),
  }));
}

function objectionCount(threads: readonly BotFindingThread[]): number {
  return threads.reduce((sum, thread) => sum + (thread.objections?.length ?? 0), 0);
}

function dropJournaledNonObjections(
  threads: readonly BotFindingThread[],
  ledger: VerificationThreadLedger,
): readonly BotFindingThread[] {
  return threads.map((thread) => {
    const hidden = new Set(
      (ledger.threads[String(thread.rootCommentId)]?.objections ?? [])
        .filter((entry) => entry.decision === "not_objection")
        .map((entry) => `${entry.commentId}:${entry.updatedAt}`),
    );
    if (hidden.size === 0 || thread.objections == null) return thread;
    return withPresentedObjections(
      thread,
      thread.objections.filter(
        (objection) => !hidden.has(`${objection.commentId}:${objection.updatedAt}`),
      ),
    );
  });
}

function capObjectionAnswers(threads: readonly BotFindingThread[]): {
  readonly threads: readonly BotFindingThread[];
  readonly deferred: number;
} {
  const ranked = threads
    .flatMap((thread) => thread.objections ?? [])
    .toSorted((left, right) => {
      const created = Date.parse(left.createdAt) - Date.parse(right.createdAt);
      return created === 0 ? left.commentId - right.commentId : created;
    });
  if (ranked.length <= VERIFICATION_MAX_OBJECTION_ANSWERS_PER_RUN) {
    return { threads, deferred: 0 };
  }
  const kept = new Set(
    ranked
      .slice(0, VERIFICATION_MAX_OBJECTION_ANSWERS_PER_RUN)
      .map((objection) => objection.commentId),
  );
  return {
    deferred: ranked.length - VERIFICATION_MAX_OBJECTION_ANSWERS_PER_RUN,
    threads: threads.map((thread) =>
      thread.objections == null
        ? thread
        : withPresentedObjections(
            thread,
            thread.objections.filter((objection) => kept.has(objection.commentId)),
          ),
    ),
  };
}

function objectionCompletionFields(counts: {
  readonly presented: number;
  readonly answered: number;
  readonly notObjection: number;
  readonly deferred: number;
  readonly skippedIncomplete: number;
}): {
  readonly objectionsPresented?: number;
  readonly objectionsAnswered?: number;
  readonly objectionsNotObjection?: number;
  readonly objectionsDeferredByCap?: number;
  readonly objectionsSkippedIncomplete?: number;
} {
  return {
    ...(counts.presented > 0 ? { objectionsPresented: counts.presented } : {}),
    ...(counts.answered > 0 ? { objectionsAnswered: counts.answered } : {}),
    ...(counts.notObjection > 0 ? { objectionsNotObjection: counts.notObjection } : {}),
    ...(counts.deferred > 0 ? { objectionsDeferredByCap: counts.deferred } : {}),
    ...(counts.skippedIncomplete > 0
      ? { objectionsSkippedIncomplete: counts.skippedIncomplete }
      : {}),
  };
}

export function createVerificationWorkExecution({
  cfg,
  pool,
  boss,
  installationSurface = productionInstallationSurface,
}: WorkExecutionDependencies): WorkExecution<"verification"> {
  const getBotIdentity = () => installationSurface.botIdentity(cfg);
  return {
    execute: async (item, env) => {
      const payload = item.payload;
      const { prSurface } = env;
      const headSha = env.headSha;
      const botIdentity = await getBotIdentity();
      bindSurfaceBotUserId(prSurface, botIdentity.userId);

      const eligibleReviews = await listVerificationEligibleInlineReviews(pool, item.resourceKey);
      const discussion = await loadPullRequestDiscussion(prSurface);
      const resolutionResult = discussion.reviewThreads;
      const findingInventory = await loadFindingInventoryFromThreads(prSurface, {
        threads: resolutionResult,
        botUserId: botIdentity.userId,
        renames: new Map(),
        deletedPaths: new Set(),
        ...(discussion.conversation.loaded
          ? { conversationComments: discussion.conversation.comments }
          : {}),
      });
      const listedThreads = await fetchBotFindingThreads(prSurface, {
        botUserId: botIdentity.userId,
        botLogin: botIdentity.login,
        inventory: findingInventory,
        publishRecordLenses: eligibleReviews,
        maintainerDecisionAssociations: cfg.associations.maintainerDecision,
        reviewThreadSnapshots: resolutionResult,
      });
      const threads = listedThreads.threads;
      const reviewCommentsTruncated = listedThreads.reviewCommentsTruncated;

      warnReviewThreadResolutionDegraded(resolutionResult, {
        type: "verification",
        workItemId: item.id,
        resourceKey: item.resourceKey,
        owner: item.owner,
        repo: item.repo,
        pr: item.prNumber,
      });
      const resolutionByRootCommentId = resolutionResult.byRootCommentId;
      const resolutionDegraded = findingInventory.completeness !== "complete";

      const candidateThreads = threads.filter((thread) => {
        const isResolved = resolutionByRootCommentId.get(thread.rootCommentId)?.isResolved === true;
        if (!isResolved) return true;
        return thread.hasOwnResolutionReceipt !== true;
      });
      const targetIds =
        payload.targetThreadCommentIds != null && payload.targetThreadCommentIds.length > 0
          ? new Set(payload.targetThreadCommentIds)
          : null;
      const scopedThreads =
        targetIds == null
          ? candidateThreads
          : candidateThreads.filter((thread) => {
              if (findingInventory.completeness === "complete" && thread.findingId == null) {
                return false;
              }
              if (targetIds.has(thread.rootCommentId)) return true;
              if (
                thread.verificationStubCommentId != null &&
                targetIds.has(thread.verificationStubCommentId)
              ) {
                return true;
              }
              return thread.objections?.some((o) => targetIds.has(o.commentId)) ?? false;
            });
      let orderedThreads = scopedThreads.toSorted((a, b) => a.rootCommentId - b.rootCommentId);
      let objectionsSkippedIncomplete = 0;
      if (reviewCommentsTruncated) {
        objectionsSkippedIncomplete = objectionCount(orderedThreads);
        orderedThreads = orderedThreads.map(withoutFindingObjections);
      } else if (objectionCount(orderedThreads) > 0) {
        const ledger = await loadVerificationThreadLedger(pool, {
          resourceKey: item.resourceKey,
        });
        orderedThreads = [...dropJournaledNonObjections(orderedThreads, ledger)];
      }

      const checkCompletionGate = async (): Promise<DurableExecutionResult | undefined> => {
        throwIfExecutionAborted(env.signal, { workItemId: item.id });
        if (await env.shouldAbortPublish()) {
          logInfo("verification_publish_skipped", {
            type: "verification",
            workItemId: item.id,
            resourceKey: item.resourceKey,
            reason: "cancel_or_superseded",
            owner: item.owner,
            repo: item.repo,
            pr: item.prNumber,
          });
          return { kind: "completed" };
        }

        const freshness = verificationHeadFreshness(headSha, await prSurface.getHeadSha());
        if (freshness.kind === "stale") {
          logInfo("verification_publish_skipped", {
            type: "verification",
            workItemId: item.id,
            resourceKey: item.resourceKey,
            reason: "stale_head",
            boundHeadSha: freshness.boundHeadSha,
            latestHeadSha: freshness.latestHeadSha,
            owner: item.owner,
            repo: item.repo,
            pr: item.prNumber,
          });
          return STALE_VERIFICATION_RESULT;
        }
        return undefined;
      };

      const refreshReviewVerdict = (
        degradation: readonly VerificationDegradationReason[],
        resolutionDeniedRootCommentIds?: readonly number[],
        canPublish?: () => Promise<boolean>,
      ) =>
        refreshReviewVerdictAfterVerification({
          cfg,
          pool,
          prSurface,
          workItemId: item.id,
          resourceKey: item.resourceKey,
          headSha,
          leaseEpoch: env.leaseEpoch,
          canPublish: canPublish ?? (async () => (await checkCompletionGate()) == null),
          degradation,
          botUserId: botIdentity.userId,
          installationId: item.installationId,
          ...("repoId" in item && typeof item.repoId === "number" ? { repoId: item.repoId } : {}),
          ...(resolutionDeniedRootCommentIds != null ? { resolutionDeniedRootCommentIds } : {}),
        });

      if (orderedThreads.length === 0) {
        throwIfExecutionAborted(env.signal, { workItemId: item.id });
        const clearTerminal = await clearVerificationFailureSignal(
          {
            pool,
            workItemId: item.id,
            resourceKey: item.resourceKey,
            prSurface,
            headSha,
            leaseEpoch: env.leaseEpoch,
            boss,
            installationId: item.installationId,
          },
          checkCompletionGate,
        );
        if (clearTerminal) return clearTerminal;
        throwIfExecutionAborted(env.signal, { workItemId: item.id });
        let blockedTerminal: DurableExecutionResult | undefined;
        const refreshOutcome = await refreshReviewVerdict(
          reviewCommentsTruncated ? ["objection_detection_incomplete"] : [],
          undefined,
          async () => {
            const terminal = await checkCompletionGate();
            if (terminal != null) blockedTerminal = terminal;
            return terminal == null;
          },
        );
        if (
          refreshOutcome.kind === "skipped" &&
          refreshOutcome.reason === "cannot_publish" &&
          blockedTerminal != null
        ) {
          return blockedTerminal;
        }
        logInfo("verification_short_circuit_no_open_findings", {
          type: "verification",
          workItemId: item.id,
          resourceKey: item.resourceKey,
          threadCount: threads.length,
        });
        return {
          kind: "completed",
          completion: {
            kind: "verification",
            outcome: "published",
            inventoryNarrowed: false,
          },
        };
      }

      const [prFiles, pushedCommits, pushDeltaFiles] = await Promise.all([
        prSurface.listChangedFiles(
          {
            maxPrFilesListed: MAX_PR_FILES_LISTED,
            maxPrFilesPatchBytes: MAX_PR_FILES_PATCH_BYTES,
          },
          env.pullRequest,
        ),
        prSurface.listPushedCommits(),
        payload.pushBeforeSha != null
          ? prSurface.listCommitCompareFiles(payload.pushBeforeSha, headSha)
          : Promise.resolve(null),
      ]);

      const compareFilesTruncated = pushDeltaFiles?.truncated === true;
      const changedMembershipComplete = payload.pushBeforeSha != null && !compareFilesTruncated;
      let changedFilePaths = pushDeltaFiles?.files ?? [];

      if (pushDeltaFiles?.truncated === true) {
        const prPaths = prFiles.files.map((file) => file.filename);
        changedFilePaths = [...new Set([...pushDeltaFiles.files, ...prPaths])];
        logWarn("verification_compare_files_truncated", {
          owner: item.owner,
          repo: item.repo,
          pr: item.prNumber,
          compareFileCount: pushDeltaFiles.files.length,
          effectiveChangedFileCount: changedFilePaths.length,
        });
      }

      const resolvedHead = await prSurface.getHead();
      const preViewFreshness = verificationHeadFreshness(headSha, resolvedHead.headSha);
      if (preViewFreshness.kind === "stale") {
        logInfo("verification_publish_skipped", {
          type: "verification",
          workItemId: item.id,
          resourceKey: item.resourceKey,
          reason: "stale_head",
          boundHeadSha: preViewFreshness.boundHeadSha,
          latestHeadSha: preViewFreshness.latestHeadSha,
          owner: item.owner,
          repo: item.repo,
          pr: item.prNumber,
        });
        return STALE_VERIFICATION_RESULT;
      }
      const baseSha = extractPullRequestBaseSha(resolvedHead.pullRequest);
      const fence = fenceForEpoch(env.leaseEpoch);
      const pushedShas = pushedCommits.map((commit) => commit.sha);
      const baselineCommitDiffsBySha = new Map<string, CommitDiffMetadata>();
      if (
        payload.pushBeforeSha != null &&
        pushDeltaFiles != null &&
        pushedCommits.some((commit) => commit.sha.toLowerCase() === headSha.toLowerCase())
      ) {
        baselineCommitDiffsBySha.set(
          headSha.toLowerCase(),
          commitDiffMetadataFromCompare(pushDeltaFiles),
        );
      }
      const sortedChangedFilePaths = [...changedFilePaths].toSorted();
      const fingerprintPayloadForInventory = (threadsForRun: readonly BotFindingThread[]) => ({
        workItemId: item.id,
        headSha,
        inventoryIds: threadsForRun.map((thread) => thread.rootCommentId),
        objectionKeys: threadsForRun.flatMap((thread) =>
          (thread.objections ?? []).map(
            (objection) => `${thread.rootCommentId}:${objection.commentId}:${objection.updatedAt}`,
          ),
        ),
        changedFilePaths: sortedChangedFilePaths,
      });
      const fingerprintForInventory = (threadsForRun: readonly BotFindingThread[]) =>
        canonicalInputFingerprint(fingerprintPayloadForInventory(threadsForRun));
      const legacyFingerprintForInventory = (threadsForRun: readonly BotFindingThread[]) =>
        workOutputInputFingerprint(fingerprintPayloadForInventory(threadsForRun));
      const decodeForInventory =
        (threadsForRun: readonly BotFindingThread[]) =>
        (raw: unknown): SavedVerificationArtifact | null => {
          const parsed = v.safeParse(verificationArtifactSchema, raw);
          if (!parsed.success) return null;
          const issues = validateVerificationVerdicts({
            payload: parsed.output.payload,
            inventory: validationInventoryFor(threadsForRun),
            pushedShas,
            ...(baselineCommitDiffsBySha.size > 0
              ? { commitDiffsBySha: baselineCommitDiffsBySha }
              : {}),
          });
          if (issues.length > 0) return null;
          return {
            payload: parsed.output.payload,
            policyResult: parsed.output.policyResult,
          };
        };

      const fullCapped = capObjectionAnswers(orderedThreads);
      const fullFingerprint = fingerprintForInventory(fullCapped.threads);
      const fullLegacyFingerprint = legacyFingerprintForInventory(fullCapped.threads);
      const existingRow = await getWorkOutputArtifact(pool, {
        workItemId: item.id,
        artifactKind: "verification_payload",
        fence,
      });

      let activeThreads: readonly BotFindingThread[] | null = null;
      let activeDeferred = 0;
      let activeNarrowed = false;
      let activeFingerprint = fullFingerprint;
      let activeLegacyFingerprint = fullLegacyFingerprint;

      if (existingRow != null) {
        const decodedFull = decodeCanonicalArtifact({
          row: existingRow,
          expectedHeadSha: headSha,
          expectedInputFingerprint: fullFingerprint,
          compatibleInputFingerprints: [fullLegacyFingerprint],
          decode: decodeForInventory(fullCapped.threads),
        });
        if (decodedFull.ok) {
          activeThreads = fullCapped.threads;
          activeDeferred = fullCapped.deferred;
          activeNarrowed = false;
          activeFingerprint = fullFingerprint;
          activeLegacyFingerprint = fullLegacyFingerprint;
        } else if (orderedThreads.length > MAX_ESCALATED_VERIFICATION_INVENTORY) {
          const narrowedCapped = capObjectionAnswers(
            orderedThreads.slice(0, MAX_ESCALATED_VERIFICATION_INVENTORY),
          );
          const narrowedFingerprint = fingerprintForInventory(narrowedCapped.threads);
          const narrowedLegacyFingerprint = legacyFingerprintForInventory(narrowedCapped.threads);
          const decodedNarrowed = decodeCanonicalArtifact({
            row: existingRow,
            expectedHeadSha: headSha,
            expectedInputFingerprint: narrowedFingerprint,
            compatibleInputFingerprints: [narrowedLegacyFingerprint],
            decode: decodeForInventory(narrowedCapped.threads),
          });
          if (decodedNarrowed.ok) {
            activeThreads = narrowedCapped.threads;
            activeDeferred = narrowedCapped.deferred;
            activeNarrowed = true;
            activeFingerprint = narrowedFingerprint;
            activeLegacyFingerprint = narrowedLegacyFingerprint;
          }
        }
      }

      if (activeThreads == null) {
        await env.beginAttempt();
        const escalated = escalatedVerificationInventory(orderedThreads, env.escalation);
        activeNarrowed = escalated.length < orderedThreads.length;
        const capped = capObjectionAnswers(escalated);
        activeThreads = capped.threads;
        activeDeferred = capped.deferred;
        activeFingerprint = fingerprintForInventory(activeThreads);
        activeLegacyFingerprint = legacyFingerprintForInventory(activeThreads);
        if (capped.deferred > 0) {
          logInfo("verification_objections_deferred", {
            workItemId: item.id,
            resourceKey: item.resourceKey,
            deferred: capped.deferred,
          });
        }
      }

      const inventory = activeThreads;
      const inventoryDeferred = activeDeferred;
      const inventoryNarrowed = activeNarrowed;

      const baselineDegradation: VerificationDegradationReason[] = [];
      if (resolutionDegraded) baselineDegradation.push("thread_resolution_degraded");
      if (compareFilesTruncated) baselineDegradation.push("compare_files_truncated");
      if (inventoryNarrowed) baselineDegradation.push("inventory_narrowed");
      if (reviewCommentsTruncated) baselineDegradation.push("objection_detection_incomplete");
      if (inventoryDeferred > 0) baselineDegradation.push("objection_answers_capped");

      const publishedVerdictState: {
        degradation: readonly VerificationDegradationReason[];
        resolutionDeniedRootCommentIds?: readonly number[];
        refreshedRow?: VerdictProjectionRow;
      } = {
        degradation: baselineDegradation,
      };

      return runPhasedExecutor<SavedVerificationArtifact, DurableExecutionResult>({
        pool,
        workItemId: item.id,
        artifactKind: "verification_payload",
        verdictProjectionKind: "verification_verdict",
        headSha,
        inputFingerprint: activeFingerprint,
        compatibleInputFingerprints: [activeLegacyFingerprint],
        fence,
        maxPublicationAttempts: maxAttempts(cfg),
        decode: decodeForInventory(inventory),
        checkFreshness: async () => {
          const terminal = await checkCompletionGate();
          return terminal ? { ok: false, result: terminal } : { ok: true };
        },
        produce: async () =>
          env.withAdmittedRepositoryView(
            {
              repositorySizeKb: payload.repositorySizeKb,
              prFiles,
              ...(baseSha ? { baseSha } : {}),
              includeSymbolIndex: false,
            },
            async (view) => {
              const snapshot = view.workspace.policySnapshot;
              const policyResult =
                snapshot.kind === "ok"
                  ? await loadRepoPolicy(
                      snapshot.files
                        .filter((file) => file.path.endsWith(".mdc"))
                        .map((file) => ({ path: file.path, body: file.body })),
                      MAX_REPO_POLICY_BYTES,
                    )
                  : { kind: "absent" as const };
              if (baseSha == null || snapshot.kind === "unavailable") {
                logWarn("verification_repo_policy_unavailable", {
                  owner: item.owner,
                  repo: item.repo,
                  pr: item.prNumber,
                  reason: snapshot.kind === "unavailable" ? snapshot.reason : "missing_base_sha",
                });
              }
              const groundedPolicy =
                snapshot.kind === "ok" ? policyResult : { kind: "absent" as const };
              const prFilePatches = new Map<string, string>();
              for (const file of prFiles.files) {
                if (typeof file.patch === "string" && file.patch.length > 0) {
                  prFilePatches.set(file.filename, file.patch);
                }
              }
              const runResult = await runVerification({
                cfg,
                owner: item.owner,
                repo: item.repo,
                prNumber: item.prNumber,
                headSha,
                workspace: view.workspace,
                inventory,
                pushedCommits,
                discussion,
                prFilePatches,
                compareFilesTruncated,
                escalation: env.escalation,
                sessionContext: env.durability,
                signal: env.signal,
              });
              if (!runResult.submitted || !runResult.payload) {
                throw new AppError({
                  domain: "verification",
                  kind: "missing_submit",
                  message: "Verification run ended without submitVerification",
                });
              }
              const commitDiffsForValidation = new Map(baselineCommitDiffsBySha);
              const citedFixedShas = new Set(
                runResult.payload.verdicts.flatMap((verdict) =>
                  verdict.verdict === "fixed" ? [verdict.commitSha.toLowerCase()] : [],
                ),
              );
              const pendingCompares: Array<{
                readonly citedSha: string;
                readonly parentSha: string;
              }> = [];
              for (const citedSha of citedFixedShas) {
                if (commitDiffsForValidation.has(citedSha)) continue;
                const commitIndex = pushedCommits.findIndex(
                  (commit) => commit.sha.toLowerCase() === citedSha,
                );
                if (commitIndex < 0) continue;
                const parentSha = commitIndex > 0 ? pushedCommits[commitIndex - 1]?.sha : baseSha;
                if (parentSha == null) {
                  commitDiffsForValidation.set(citedSha, { complete: false, files: [] });
                  continue;
                }
                pendingCompares.push({ citedSha, parentSha });
              }
              const COMPARE_CONCURRENCY = 4;
              for (let i = 0; i < pendingCompares.length; i += COMPARE_CONCURRENCY) {
                const slice = pendingCompares.slice(i, i + COMPARE_CONCURRENCY);
                const results = await Promise.all(
                  slice.map(async ({ citedSha, parentSha }) => ({
                    citedSha,
                    compared: await prSurface.listCommitCompareFiles(parentSha, citedSha),
                  })),
                );
                for (const { citedSha, compared } of results) {
                  commitDiffsForValidation.set(citedSha, commitDiffMetadataFromCompare(compared));
                }
              }
              const validationIssues = validateVerificationVerdicts({
                payload: runResult.payload,
                inventory: validationInventoryFor(inventory),
                pushedShas,
                commitDiffsBySha: commitDiffsForValidation,
              });
              if (validationIssues.length > 0) {
                throw new AppError({
                  domain: "verification",
                  kind: "validation_failed",
                  message: formatVerificationValidationError(validationIssues),
                });
              }
              return {
                kind: "output" as const,
                output: { payload: runResult.payload, policyResult: groundedPolicy },
                verdictProjection: {
                  projectionKind: "verification_verdict" as const,
                  resourceKey: item.resourceKey,
                  reviewLens: VERIFICATION_PUBLISH_LENS,
                  headSha,
                  payload: buildVerificationVerdictProjectionPayload({
                    headSha,
                    cfg,
                    degradation: baselineDegradation,
                    provisional: true,
                  }),
                },
              };
            },
          ),
        project: async (artifact, meta) => {
          const publish = await publishVerification({
            pool,
            workItemId: item.id,
            resourceKey: item.resourceKey,
            installationId: item.installationId,
            prSurface,
            owner: item.owner,
            repo: item.repo,
            prNumber: item.prNumber,
            headSha,
            inventory,
            resolutionByRootCommentId,
            payload: artifact.payload,
            changedFilePaths,
            changedFilePathsTruncated: compareFilesTruncated,
            changedMembershipComplete,
            policyResult: artifact.policyResult,
            leaseEpoch: env.leaseEpoch,
            botUserId: botIdentity.userId,
          });
          await clearVerificationFailureSignal({
            pool,
            workItemId: item.id,
            resourceKey: item.resourceKey,
            prSurface,
            headSha,
            leaseEpoch: env.leaseEpoch,
            boss,
            installationId: item.installationId,
          });

          const degradation = new Set<VerificationDegradationReason>(publish.degradation);
          for (const reason of baselineDegradation) degradation.add(reason);
          const reasons = [...degradation];
          publishedVerdictState.degradation = reasons;
          publishedVerdictState.resolutionDeniedRootCommentIds =
            publish.resolutionDeniedRootCommentIds;

          if (meta.verdictProjection != null) {
            const settledPayload = buildVerificationVerdictProjectionPayload({
              headSha,
              cfg,
              degradation: reasons,
              ...(publish.resolutionDeniedRootCommentIds != null
                ? { resolutionDeniedRootCommentIds: publish.resolutionDeniedRootCommentIds }
                : {}),
            });
            publishedVerdictState.refreshedRow =
              (await postgresVerdictProjectionStore.upsertVerdictProjection(pool, {
                workItemId: item.id,
                projectionKind: "verification_verdict",
                resourceKey: item.resourceKey,
                reviewLens: VERIFICATION_PUBLISH_LENS,
                headSha,
                payload: settledPayload,
                fence,
              })) ?? undefined;
          } else {
            await refreshReviewVerdict(reasons, publish.resolutionDeniedRootCommentIds);
          }

          const objectionFields = objectionCompletionFields({
            presented: objectionCount(inventory),
            answered: publish.objectionsAnswered ?? 0,
            notObjection: publish.objectionsNotObjection ?? 0,
            deferred: inventoryDeferred,
            skippedIncomplete:
              objectionsSkippedIncomplete + (publish.objectionsSkippedIncomplete ?? 0),
          });
          const primaryReason = reasons[0];
          if (primaryReason != null) {
            logWarn("verification_publish_degraded", {
              owner: item.owner,
              repo: item.repo,
              pr: item.prNumber,
              resolutionStatus: resolutionResult.status,
              inventoryCompleteness: findingInventory.completeness,
              degradation: reasons,
            });
            return {
              kind: "completed",
              degradation: reasons,
              completion: {
                kind: "verification",
                outcome: "degraded",
                inventoryNarrowed,
                durableDegradation: primaryReason,
                durableDegradations: reasons,
                ...objectionFields,
              },
            };
          }
          return {
            kind: "completed",
            completion: {
              kind: "verification",
              outcome: "published",
              inventoryNarrowed,
              ...objectionFields,
            },
          };
        },
        projectVerdict: async (row) => {
          await projectVerdictOutboxRow({
            pool,
            prSurface,
            row: publishedVerdictState.refreshedRow ?? row,
            owner: item.owner,
            repo: item.repo,
            prNumber: item.prNumber,
            fence,
            signal: env.signal,
            verificationOverrides: {
              degradation: publishedVerdictState.degradation,
              ...(publishedVerdictState.resolutionDeniedRootCommentIds != null
                ? {
                    resolutionDeniedRootCommentIds:
                      publishedVerdictState.resolutionDeniedRootCommentIds,
                  }
                : {}),
              canPublish: async () => (await checkCompletionGate()) == null,
            },
          });
        },
      });
    },
    onTerminalFailure: async (item, prSurface, error, leaseEpoch) => {
      if (!prSurface) return;
      const reason: VerificationFailureReason = isProviderBillingExhaustedError(error)
        ? "billing"
        : isProviderAuthFailedError(error)
          ? "auth"
          : "generic";
      const signal = await publishVerificationFailure({
        pool,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        prSurface,
        headSha: item.headSha,
        leaseEpoch: leaseEpoch ?? null,
        boss,
        installationId: item.installationId,
        reason,
      });
      if (
        item.source === "slash" &&
        signal.commentId === 0 &&
        (prSurface.capabilities?.access("commentsWrite") ?? "available") === "available"
      ) {
        const operationKey = verificationFailureReplyOperationKey(item.resourceKey);
        const noticeMarker = operationIntentMarker(operationKey, item.id);
        await publishOnce({
          client: pool,
          workItemId: item.id,
          operationKey,
          mutationKind: "github.verification_failure_reply",
          fence: fenceForEpoch(leaseEpoch ?? null),
          leaseEpoch: leaseEpoch ?? null,
          detail: { resourceKey: item.resourceKey, operationMarker: noticeMarker, reason },
          decodeResult: decodePostedReply,
          recover: async () =>
            recoverMarkedConversationReply(prSurface, noticeMarker, await prSurface.getBotLogin()),
          isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
          mutate: () =>
            prSurface.replyAt(
              { kind: "prConversation", prNumber: item.prNumber },
              `${verificationFailureTextForReason(reason)}\n\n${noticeMarker}`,
            ),
        });
      }
    },
  };
}
