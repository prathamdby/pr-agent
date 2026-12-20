import * as v from "valibot";
import type { WorkExecution, WorkExecutionDependencies } from "../durableJob.ts";
import { productionInstallationSurface } from "../installationSurface.ts";

import { AppError } from "../../errors/appError.ts";
import { logInfo, logWarn } from "../../evlog.ts";
import { warnReviewThreadResolutionDegraded } from "../../github/reviewThreadResolution.ts";
import { loadFindingInventoryFromThreads } from "../../review/findingMarker.ts";
import { loadRepoPolicy, type RepoPolicyResult } from "../../review/repoPolicy.ts";
import { extractPullRequestBaseSha } from "../../github/prSurface.ts";
import {
  fetchBotFindingThreads,
  hasAuthorizedMaintainerDecision,
  type BotFindingThread,
  type FindingObjection,
} from "../../review/run/reviewPriorFeedback.ts";
import {
  validateVerificationVerdicts,
  VerificationPayloadSchema,
  type VerificationPayload,
} from "../../review/triageSchema.ts";
import {
  cleanupWorkOutputArtifactBestEffort,
  loadValidatedWorkOutputArtifact,
  runSaveThenPublish,
  workOutputInputFingerprint,
} from "../saveThenPublish.ts";
import { fenceForEpoch } from "../writeFence.ts";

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
  MAX_REPO_POLICY_BYTES,
  MAX_PR_FILES_LISTED,
  MAX_PR_FILES_PATCH_BYTES,
  VERIFICATION_MAX_OBJECTION_ANSWERS_PER_RUN,
} from "../../settings/index.ts";
import { throwIfExecutionAborted } from "../publishOnce.ts";
import { listTriageEligibleInlineReviews } from "../publishRecordRepository.ts";
import { type DurableExecutionResult } from "../durableJob.ts";
import { escalatedVerificationInventory } from "../retryPolicy.ts";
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

      const eligibleReviews = await listTriageEligibleInlineReviews(pool, item.resourceKey);
      const discussion = await loadPullRequestDiscussion(prSurface);
      const resolutionResult = discussion.reviewThreads;
      const findingInventory = await loadFindingInventoryFromThreads(prSurface, {
        threads: resolutionResult,
        botLogin: botIdentity.login,
        renames: new Map(),
        deletedPaths: new Set(),
      });
      const listedThreads = await fetchBotFindingThreads(prSurface, {
        botUserId: botIdentity.userId,
        botLogin: botIdentity.login,
        inventory: findingInventory,
        publishRecordLenses: eligibleReviews,
        maintainerDecisionAssociations: cfg.associations.maintainerDecision,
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
              if (targetIds.has(thread.rootCommentId)) return true;
              if (
                thread.verificationStubCommentId != null &&
                targetIds.has(thread.verificationStubCommentId)
              ) {
                return true;
              }
              if (thread.objections?.some((o) => targetIds.has(o.commentId))) return true;
              const isResolved =
                resolutionByRootCommentId.get(thread.rootCommentId)?.isResolved === true;
              return isResolved && thread.hasOwnResolutionReceipt !== true;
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
      ) =>
        refreshReviewVerdictAfterVerification({
          cfg,
          pool,
          prSurface,
          workItemId: item.id,
          resourceKey: item.resourceKey,
          headSha,
          leaseEpoch: env.leaseEpoch,
          canPublish: async () => (await checkCompletionGate()) == null,
          degradation,
          ...(resolutionDeniedRootCommentIds != null ? { resolutionDeniedRootCommentIds } : {}),
        });

      if (orderedThreads.length === 0) {
        const terminal = await checkCompletionGate();
        if (terminal) return terminal;
        logInfo("verification_short_circuit_no_open_findings", {
          type: "verification",
          workItemId: item.id,
          resourceKey: item.resourceKey,
          threadCount: threads.length,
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
        await refreshReviewVerdict(
          reviewCommentsTruncated ? ["objection_detection_incomplete"] : [],
        );
        return {
          kind: "completed",
          completion: {
            kind: "verification",
            outcome: "published",
            inventoryNarrowed: false,
          },
        };
      }

      await env.beginAttempt();
      const escalated = escalatedVerificationInventory(orderedThreads, env.escalation);
      const inventoryNarrowed = escalated.length < orderedThreads.length;
      const capped = capObjectionAnswers(escalated);
      const inventory = capped.threads;
      if (capped.deferred > 0) {
        logInfo("verification_objections_deferred", {
          workItemId: item.id,
          resourceKey: item.resourceKey,
          deferred: capped.deferred,
        });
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
      const sortedChangedFilePaths = [...changedFilePaths].toSorted();
      const fingerprintForInventory = (threadsForRun: readonly BotFindingThread[]) =>
        workOutputInputFingerprint({
          workItemId: item.id,
          headSha,
          inventoryIds: threadsForRun.map((thread) => thread.rootCommentId),
          objectionKeys: threadsForRun.flatMap((thread) =>
            (thread.objections ?? []).map(
              (objection) =>
                `${thread.rootCommentId}:${objection.commentId}:${objection.updatedAt}`,
            ),
          ),
          changedFilePaths: sortedChangedFilePaths,
        });
      const decodeForInventory =
        (threadsForRun: readonly BotFindingThread[]) =>
        (raw: unknown): SavedVerificationArtifact | null => {
          const parsed = v.safeParse(verificationArtifactSchema, raw);
          if (!parsed.success) return null;
          const issues = validateVerificationVerdicts({
            payload: parsed.output.payload,
            inventory: threadsForRun.map((thread) => ({
              threadRootCommentId: thread.rootCommentId,
              hasAuthorizedMaintainerDecision: hasAuthorizedMaintainerDecision(thread),
              ...(thread.objections?.length ? { objections: thread.objections } : {}),
            })),
            pushedShas,
          });
          if (issues.length > 0) return null;
          return {
            payload: parsed.output.payload,
            policyResult: parsed.output.policyResult,
          };
        };

      const publishSavedArtifact = async (
        artifact: SavedVerificationArtifact,
        publishThreads: readonly BotFindingThread[],
        publishDeferred: number,
        publishNarrowed: boolean,
      ): Promise<DurableExecutionResult> => {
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
          inventory: publishThreads,
          resolutionByRootCommentId,
          payload: artifact.payload,
          changedFilePaths,
          changedFilePathsTruncated: compareFilesTruncated,
          changedMembershipComplete,
          policyResult: artifact.policyResult,
          leaseEpoch: env.leaseEpoch,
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
        if (resolutionDegraded) degradation.add("thread_resolution_degraded");
        if (compareFilesTruncated) degradation.add("compare_files_truncated");
        if (publishNarrowed) degradation.add("inventory_narrowed");
        if (reviewCommentsTruncated) degradation.add("objection_detection_incomplete");
        if (publishDeferred > 0) degradation.add("objection_answers_capped");
        const reasons = [...degradation];
        await refreshReviewVerdict(reasons, publish.resolutionDeniedRootCommentIds);
        const objectionFields = objectionCompletionFields({
          presented: objectionCount(publishThreads),
          answered: publish.objectionsAnswered ?? 0,
          notObjection: publish.objectionsNotObjection ?? 0,
          deferred: publishDeferred,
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
              inventoryNarrowed: publishNarrowed,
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
            inventoryNarrowed: publishNarrowed,
            ...objectionFields,
          },
        };
      };

      if (inventoryNarrowed) {
        const fullCapped = capObjectionAnswers(orderedThreads);
        const fullSaved = await loadValidatedWorkOutputArtifact({
          client: pool,
          workItemId: item.id,
          artifactKind: "verification_payload",
          headSha,
          inputFingerprint: fingerprintForInventory(fullCapped.threads),
          fence,
          decode: decodeForInventory(fullCapped.threads),
        });
        if (fullSaved != null) {
          const terminal = await checkCompletionGate();
          if (terminal) return terminal;
          logInfo("work_output_artifact_reused", {
            workItemId: item.id,
            artifactKind: "verification_payload",
            headSha,
            attemptCount: env.claim?.attemptCount ?? item.attemptCount,
          });
          const publishedFull = await publishSavedArtifact(
            fullSaved,
            fullCapped.threads,
            fullCapped.deferred,
            false,
          );
          await cleanupWorkOutputArtifactBestEffort({
            client: pool,
            workItemId: item.id,
            artifactKind: "verification_payload",
            fence,
          });
          return publishedFull;
        }
      }

      const inputFingerprint = fingerprintForInventory(inventory);

      return runSaveThenPublish<SavedVerificationArtifact, DurableExecutionResult>({
        client: pool,
        workItemId: item.id,
        artifactKind: "verification_payload",
        headSha,
        inputFingerprint,
        fence,
        attemptCount: env.claim?.attemptCount ?? item.attemptCount,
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
              return {
                kind: "output" as const,
                output: { payload: runResult.payload, policyResult: groundedPolicy },
              };
            },
          ),
        publish: async (artifact) =>
          publishSavedArtifact(artifact, inventory, capped.deferred, inventoryNarrowed),
      });
    },
    onTerminalFailure: async (item, prSurface, _error, leaseEpoch) => {
      if (!prSurface) return;
      await publishVerificationFailure({
        pool,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        prSurface,
        headSha: item.headSha,
        leaseEpoch: leaseEpoch ?? null,
        boss,
        installationId: item.installationId,
      });
    },
  };
}
