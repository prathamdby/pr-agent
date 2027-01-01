import * as v from "valibot";
import { decodePostedReply } from "../../github/prSurfaceMutation.ts";
import {
  cleanupWorkOutputArtifactBestEffort,
  workOutputInputFingerprint,
} from "../saveThenPublish.ts";
import { canonicalInputFingerprint } from "../canonicalArtifact.ts";
import { runPhasedExecutor } from "../executorKernel.ts";
import { maxAttempts } from "../retryPolicy.ts";
import { withSessionLock } from "../../db/sessionLock.ts";
import type { BotIdentity } from "../../github/appAuth.ts";
import type { WorkExecution, WorkExecutionDependencies } from "../durableJob.ts";
import { productionInstallationSurface } from "../installationSurface.ts";
import { createPublishContext } from "../publishOnce.ts";
import type { Pool } from "pg";

import type { PrSurface } from "../../github/prSurface.ts";
import { runAskRun, type AskRunResult } from "../../agent/ask/askRun.ts";
import {
  isNonRetryableProviderError,
  isProviderAuthFailedError,
  isProviderBillingExhaustedError,
  type AgentRunnerUsageMetadata,
} from "../../agent/providers.ts";
import { loadPullRequestDiscussion } from "../../agent/discussion/pullRequestDiscussion.ts";
import { formatAskReply, sanitizeAskAnswerText } from "../../agent/ask/askSafety.ts";
import {
  askReplyBodyWithOperationMarker,
  askReplyCommentIdFromIntentDetail,
  findExistingAskReplyComment,
} from "../../agent/ask/askSafety.ts";
import { classifyFailure, classifiedFailureLogFields } from "../../errors/classifiedFailure.ts";
import { isKnownNoAcceptanceMutationError } from "../../github/githubErrors.ts";
import { logWarn } from "../../evlog.ts";
import {
  ASK_AUTH_FAILURE_MESSAGE,
  ASK_BILLING_FAILURE_MESSAGE,
  ASK_PUBLISH_LENS,
  ASK_TERMINAL_FAILURE_MESSAGE,
  POSTGRES_LOCK_TIMEOUT_MS,
} from "../../settings/index.ts";
import { getOperationIntent } from "../operationIntentRepository.ts";
import {
  askFailureReplyOperationKey,
  askReplyOperationKey,
  publishOnce,
  throwIfExecutionAborted,
} from "../publishOnce.ts";
import { fenceForEpoch } from "../writeFence.ts";
import { createAskExecutionId, recordAskProviderUsage } from "../askQuota.ts";
import type { AskWorkItem } from "../types.ts";
import type { DurableExecutionResult } from "../durableJob.ts";
import { AppError, errorMessage } from "../../errors/appError.ts";

function replyTargetKindFromIntentDetail(
  value: unknown,
  fallback: AskWorkItem["payload"]["replyTarget"]["kind"],
): AskWorkItem["payload"]["replyTarget"]["kind"] {
  return value === "inlineReviewThread" || value === "prConversation" ? value : fallback;
}

function askReplyLookupKeys(resourceKey: string, operationKey: string): readonly string[] {
  const scopedKey = askReplyOperationKey(resourceKey);
  if (operationKey === scopedKey) return [operationKey];
  if (operationKey.startsWith(`ask:reply:${resourceKey}`)) {
    return [operationKey, scopedKey];
  }
  return [operationKey];
}

async function findAskReplyOnAnyTarget(params: {
  readonly prSurface: PrSurface;
  readonly item: AskWorkItem;
  readonly botLogin: string;
  readonly operationKey: string;
  readonly operationInstance: string;
}) {
  const { prSurface, item, botLogin, operationKey, operationInstance } = params;
  for (const key of askReplyLookupKeys(item.resourceKey, operationKey)) {
    const primary = await findExistingAskReplyComment({
      prSurface,
      replyTarget: item.payload.replyTarget,
      question: item.payload.question,
      botLogin,
      operationKey: key,
      operationInstance,
    });
    if (primary != null) return { ...primary, targetKind: item.payload.replyTarget.kind };
    if (item.payload.replyTarget.kind === "prConversation") continue;
    const conversation = await findExistingAskReplyComment({
      prSurface,
      replyTarget: { kind: "prConversation", prNumber: item.prNumber },
      question: item.payload.question,
      botLogin,
      operationKey: key,
      operationInstance,
    });
    if (conversation != null) return { ...conversation, targetKind: "prConversation" as const };
  }
  return null;
}

async function publishAskAnswer(
  getBotIdentity: () => Promise<BotIdentity>,
  prSurface: PrSurface,
  item: AskWorkItem,
  answer: string,
  operationKey: string,
  alreadySanitized = false,
): Promise<
  Awaited<
    | { commentId: number; targetKind: AskWorkItem["payload"]["replyTarget"]["kind"] }
    | Promise<{
        commentId: number;
        targetKind: AskWorkItem["payload"]["replyTarget"]["kind"];
      }>
  >
> {
  const body = alreadySanitized ? answer : sanitizeAskAnswerText(answer);
  const replyTarget = item.payload.replyTarget;
  const markedBody = askReplyBodyWithOperationMarker(body, operationKey, item.id);
  try {
    const posted = await prSurface.replyAt(replyTarget, markedBody);
    return { ...posted, targetKind: replyTarget.kind };
  } catch (e) {
    if (replyTarget.kind !== "inlineReviewThread") throw e;
    const bot = await getBotIdentity();
    let recovered = null;
    for (const key of askReplyLookupKeys(item.resourceKey, operationKey)) {
      recovered = await findExistingAskReplyComment({
        prSurface,
        replyTarget,
        question: item.payload.question,
        botLogin: bot.login,
        operationKey: key,
        operationInstance: item.id,
      });
      if (recovered != null) break;
    }
    if (recovered != null) {
      return { commentId: recovered.commentId, targetKind: recovered.targetKind };
    }
    const failure = classifyFailure(e, { phase: "publish", toolName: "ask_inline_reply" });
    logWarn("ask_inline_reply_failed", {
      owner: item.owner,
      repo: item.repo,
      pr: replyTarget.prNumber,
      inReplyToCommentId: replyTarget.inReplyToCommentId,
      message: errorMessage(e),
      ...classifiedFailureLogFields(failure),
    });
    if (!isKnownNoAcceptanceMutationError(e)) throw e;
    const fallback = await prSurface.replyAt(
      { kind: "prConversation", prNumber: replyTarget.prNumber },
      askReplyBodyWithOperationMarker(
        ["_Could not reply in the review thread; posting here instead._", "", body].join("\n"),
        operationKey,
        item.id,
      ),
    );
    return { ...fallback, targetKind: "prConversation" };
  }
}

type AskDegradationReason =
  | "reply_recovery_degraded"
  | "reply_outcome_unknown"
  | "publish_record_failed";

type AskReplyRecovery =
  | {
      readonly kind: "recovered";
      readonly commentId: number;
      readonly targetKind: AskWorkItem["payload"]["replyTarget"]["kind"];
    }
  | { readonly kind: "outcome_unknown" }
  | null;

async function recoverDeliveredAskReplyCommentId(params: {
  readonly getBotIdentity: () => Promise<BotIdentity>;
  readonly pool: Pool;
  readonly prSurface: PrSurface;
  readonly item: AskWorkItem;
}): Promise<AskReplyRecovery> {
  const { pool, prSurface, item } = params;
  const operationKey = askReplyOperationKey(item.resourceKey, item.payload.commentId);
  const intent = await getOperationIntent(pool, item.id, operationKey);
  const stashed = askReplyCommentIdFromIntentDetail(intent?.detail);
  if (stashed != null) {
    return {
      kind: "recovered",
      commentId: stashed,
      targetKind: replyTargetKindFromIntentDetail(
        intent?.detail.replyTargetKind,
        item.payload.replyTarget.kind,
      ),
    };
  }

  if (intent == null || (intent.status !== "pending" && intent.status !== "outcome_unknown")) {
    return null;
  }

  const bot = await params.getBotIdentity();
  const recovered = await findAskReplyOnAnyTarget({
    prSurface,
    item,
    botLogin: bot.login,
    operationKey,
    operationInstance: item.id,
  });
  if (recovered == null) {
    return intent.status === "outcome_unknown" || intent.detail.__mutating === true
      ? { kind: "outcome_unknown" }
      : null;
  }

  await createPublishContext(pool, {
    workItemId: item.id,
    resourceKey: item.resourceKey,
    reviewLens: ASK_PUBLISH_LENS,
    step: "ask_reply",
  }).adopt({
    operationKey,
    mutationKind: "github.ask_reply",
    result: { commentId: recovered.commentId },
    detail: { replyTargetKind: recovered.targetKind },
    hasUsableResult: (detail) => askReplyCommentIdFromIntentDetail(detail) != null,
  });
  return {
    kind: "recovered",
    commentId: recovered.commentId,
    targetKind: recovered.targetKind,
  };
}

type AskFailureReplyDecision = "skip" | "publish";

async function decideAskFailureReply(params: {
  readonly getBotIdentity: () => Promise<BotIdentity>;
  readonly pool: Pool;
  readonly prSurface: PrSurface;
  readonly item: AskWorkItem;
}): Promise<AskFailureReplyDecision> {
  const { pool, prSurface, item } = params;
  if (
    await createPublishContext(pool, {
      workItemId: item.id,
      resourceKey: item.resourceKey,
      reviewLens: ASK_PUBLISH_LENS,
    }).completed("ask_reply")
  ) {
    return "skip";
  }
  const recovered = await recoverDeliveredAskReplyCommentId({
    getBotIdentity: params.getBotIdentity,
    pool,
    prSurface,
    item,
  });
  return recovered?.kind === "recovered" ? "skip" : "publish";
}

async function finalizeAskReplyPublish(params: {
  readonly pool: Pool;
  readonly item: AskWorkItem;
  readonly commentId: number;
  readonly targetKind: AskWorkItem["payload"]["replyTarget"]["kind"];
  readonly leaseEpoch: number | null;
}): Promise<"ok" | "degraded"> {
  const { pool, item, commentId, targetKind, leaseEpoch } = params;
  await publishOnce({
    client: pool,
    workItemId: item.id,
    operationKey: askReplyOperationKey(item.resourceKey, item.payload.commentId),
    mutationKind: "github.ask_reply",
    leaseEpoch,
    fence: fenceForEpoch(leaseEpoch),
    detail: {
      step: "ask_reply",
      resourceKey: item.resourceKey,
      reviewLens: ASK_PUBLISH_LENS,
      replyTargetKind: targetKind,
    },
    mutate: async () => ({ commentId }),
  });
  try {
    await createPublishContext(pool, {
      workItemId: item.id,
      resourceKey: item.resourceKey,
      step: "ask_reply",
      detail: {
        replyTargetKind: targetKind,
        commentId,
      },
      leaseEpoch,
      reviewLens: "ask",
    }).record();
    return "ok";
  } catch (e) {
    const failure = classifyFailure(e, { phase: "publish" });
    logWarn("ask_publish_record_failed", {
      owner: item.owner,
      repo: item.repo,
      pr: item.prNumber,
      workItemId: item.id,
      message: errorMessage(e),
      ...classifiedFailureLogFields(failure),
    });
    return "degraded";
  }
}

function withAskPublishClaim<T>(
  pool: Pool,
  workItemId: string,
  apply: () => Promise<T>,
): Promise<T> {
  return withSessionLock(
    pool,
    { kind: "ask_publish", workItemId },
    {
      mode: "wait",
      deadline: performance.now() + POSTGRES_LOCK_TIMEOUT_MS,
      capacityError: (poolMax) =>
        new AppError({
          domain: "agent_work",
          kind: "ask_publish_lock_capacity",
          message: "Ask publication serialization needs a pool with at least two connections",
          context: { workItemId, poolMax },
        }),
      timeoutError: new AppError({
        domain: "agent_work",
        kind: "ask_publish_lock_timeout",
        message: "Ask publication lock acquisition timed out",
        context: { workItemId, timeoutMs: POSTGRES_LOCK_TIMEOUT_MS },
      }),
      onAcquireError: (error) => {
        throw error instanceof AppError
          ? error
          : new AppError({
              domain: "agent_work",
              kind: "ask_publish_lock_failed",
              message: "Ask publication lock acquisition failed",
              context: { workItemId },
              cause: error,
            });
      },
      onUnlockError: (error) => {
        logWarn("ask_publish_unlock_failed", { workItemId, message: errorMessage(error) });
      },
    },
    () => apply(),
  );
}

async function publishNewAskReply(params: {
  readonly getBotIdentity: () => Promise<BotIdentity>;
  readonly pool: Pool;
  readonly prSurface: PrSurface;
  readonly item: AskWorkItem;
  readonly answer: Parameters<typeof publishAskAnswer>[3];
  readonly leaseEpoch: number | null;
  readonly executionGeneration?: string;
  readonly signal?: AbortSignal;
}) {
  const { getBotIdentity, pool, prSurface, item, answer, leaseEpoch, executionGeneration, signal } =
    params;
  const { payload } = item;
  const operationKey = askReplyOperationKey(item.resourceKey, payload.commentId);
  let selectedTargetKind = payload.replyTarget.kind;
  const publishAnswer = async () => {
    const published = await publishAskAnswer(
      getBotIdentity,
      prSurface,
      item,
      answer,
      operationKey,
      true,
    );
    selectedTargetKind = published.targetKind;
    return { commentId: published.commentId };
  };

  const posted = await publishOnce<{ readonly commentId: number }>({
    decodeResult: decodePostedReply,
    fence: fenceForEpoch(leaseEpoch),
    client: pool,
    workItemId: item.id,
    operationKey,
    mutationKind: "github.ask_reply",
    leaseEpoch,
    signal,
    detail: {
      step: "ask_reply",
      resourceKey: item.resourceKey,
      reviewLens: ASK_PUBLISH_LENS,
      replyTargetKind: payload.replyTarget.kind,
      ...(executionGeneration === undefined ? {} : { executionGeneration }),
    },
    recover: async () => {
      const bot = await getBotIdentity();
      const recovered = await findAskReplyOnAnyTarget({
        prSurface,
        item,
        botLogin: bot.login,
        operationKey,
        operationInstance: item.id,
      });
      return recovered == null
        ? { kind: "absent" as const }
        : {
            kind: "reconciled" as const,
            value: { commentId: recovered.commentId },
            detail: { replyTargetKind: recovered.targetKind },
          };
    },
    isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
    reconcileDetail: () => ({ replyTargetKind: selectedTargetKind }),
    mutate: publishAnswer,
  });
  try {
    await createPublishContext(pool, {
      workItemId: item.id,
      resourceKey: item.resourceKey,
      step: "ask_reply",
      detail: {
        replyTargetKind: selectedTargetKind,
        commentId: posted.commentId,
      },
      leaseEpoch,
      reviewLens: "ask",
    }).record();
  } catch (e) {
    const failure = classifyFailure(e, { phase: "publish" });
    logWarn("ask_publish_record_failed", {
      owner: item.owner,
      repo: item.repo,
      pr: item.prNumber,
      workItemId: item.id,
      message: errorMessage(e),
      ...classifiedFailureLogFields(failure),
    });
    return {
      kind: "completed",
      degradation: ["publish_record_failed"] satisfies readonly AskDegradationReason[],
      completion: {
        kind: "ask",
        outcome: "degraded",
        replyTargetKind: payload.replyTarget.kind,
        durableDegradation: "publish_record_failed",
      },
    } satisfies DurableExecutionResult;
  }
  return {
    kind: "completed",
    completion: {
      kind: "ask",
      outcome: "published",
      replyTargetKind: payload.replyTarget.kind,
    },
  } satisfies DurableExecutionResult;
}

const askArtifactSchema = v.strictObject({
  answer: v.pipe(v.string(), v.minLength(1)),
  executionGeneration: v.optional(v.pipe(v.string(), v.minLength(1))),
});

type SavedAskArtifact = {
  readonly answer: string;
  readonly executionGeneration?: string;
};

export function createAskWorkExecution({
  cfg,
  pool,
  installationSurface = productionInstallationSurface,
}: WorkExecutionDependencies): WorkExecution<"ask"> {
  const getBotIdentity = () => installationSurface.botIdentity(cfg);
  return {
    execute: async (item, env) => {
      const { prSurface } = env;
      const headSha = env.headSha;
      const payload = item.payload;
      const askReplyPublished = async () =>
        Boolean(
          await createPublishContext(pool, {
            workItemId: item.id,
            resourceKey: item.resourceKey,
            reviewLens: ASK_PUBLISH_LENS,
          }).completed("ask_reply"),
        );
      const fence = fenceForEpoch(env.leaseEpoch);
      if (await askReplyPublished()) {
        await cleanupWorkOutputArtifactBestEffort({
          client: pool,
          workItemId: item.id,
          artifactKind: "ask_reply",
          fence,
        });
        return { kind: "completed" };
      }

      const startupRecoveryResult = await withAskPublishClaim(pool, item.id, async () => {
        if (await askReplyPublished()) {
          await cleanupWorkOutputArtifactBestEffort({
            client: pool,
            workItemId: item.id,
            artifactKind: "ask_reply",
            fence,
          });
          return { kind: "completed" as const };
        }
        const recoveredReply = await recoverDeliveredAskReplyCommentId({
          getBotIdentity,
          pool,
          prSurface,
          item,
        });
        if (recoveredReply?.kind === "outcome_unknown") {
          return {
            kind: "completed" as const,
            degradation: ["reply_outcome_unknown"] satisfies readonly AskDegradationReason[],
            completion: {
              kind: "ask" as const,
              outcome: "degraded" as const,
              replyTargetKind: payload.replyTarget.kind,
              durableDegradation: "reply_outcome_unknown" as const,
            },
          };
        }
        if (recoveredReply?.kind !== "recovered") return null;
        const status = await finalizeAskReplyPublish({
          pool,
          item,
          commentId: recoveredReply.commentId,
          targetKind: recoveredReply.targetKind,
          leaseEpoch: env.leaseEpoch,
        });
        await cleanupWorkOutputArtifactBestEffort({
          client: pool,
          workItemId: item.id,
          artifactKind: "ask_reply",
          fence,
        });
        if (status === "degraded") {
          return {
            kind: "completed" as const,
            degradation: ["reply_recovery_degraded"] satisfies readonly AskDegradationReason[],
            completion: {
              kind: "ask" as const,
              outcome: "degraded" as const,
              replyTargetKind: recoveredReply.targetKind,
              durableDegradation: "reply_recovery_degraded" as const,
            },
          };
        }
        return {
          kind: "completed" as const,
          completion: {
            kind: "ask" as const,
            outcome: "published" as const,
            replyTargetKind: recoveredReply.targetKind,
          },
        };
      });
      if (startupRecoveryResult != null) return startupRecoveryResult;

      const executionGeneration = env.durability.executionId;
      const inputFingerprintParts = {
        workItemId: item.id,
        headSha,
        commentId: payload.commentId,
        replyTarget: payload.replyTarget,
      };
      const inputFingerprint = canonicalInputFingerprint(inputFingerprintParts);
      const legacyInputFingerprint = workOutputInputFingerprint(inputFingerprintParts);
      const assertAskPublishActive = async () => {
        throwIfExecutionAborted(env.signal, { workItemId: item.id });
        if (await env.shouldAbortPublish()) {
          throwIfExecutionAborted(env.signal, { workItemId: item.id });
          throw new AppError({
            domain: "agent_work",
            kind: "execution_aborted",
            message: "Ask publication was aborted before completion",
            context: { workItemId: item.id },
          });
        }
      };

      return runPhasedExecutor<SavedAskArtifact, DurableExecutionResult>({
        pool,
        workItemId: item.id,
        artifactKind: "ask_reply",
        headSha,
        inputFingerprint,
        compatibleInputFingerprints: [legacyInputFingerprint],
        fence,
        maxPublicationAttempts: maxAttempts(cfg),
        checkFreshness: async () => {
          await assertAskPublishActive();
          return { ok: true };
        },
        lockCommit: async (client) => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
            `ask-commit:${item.id}`,
          ]);
        },
        decode: (raw) => {
          const parsed = v.safeParse(askArtifactSchema, raw);
          if (!parsed.success) return null;
          return {
            answer: sanitizeAskAnswerText(parsed.output.answer),
            ...(parsed.output.executionGeneration === undefined
              ? {}
              : { executionGeneration: parsed.output.executionGeneration }),
          };
        },
        produce: async () => {
          await env.beginAttempt();
          const discussionPromise = loadPullRequestDiscussion(prSurface);
          void discussionPromise.catch(() => undefined);
          return env.withAdmittedRepositoryView(
            {
              repositorySizeKb: payload.repositorySizeKb,
              includePolicySnapshot: false,
              includeSymbolIndex: false,
            },
            async (repositoryView) => {
              const discussion = await discussionPromise;
              const executionId = createAskExecutionId();
              let partialUsage: AgentRunnerUsageMetadata | undefined;
              let result: AskRunResult;
              try {
                result = await runAskRun({
                  cfg,
                  prSurface,
                  owner: item.owner,
                  repo: item.repo,
                  prNumber: item.prNumber,
                  headSha,
                  question: payload.question,
                  replyTarget: payload.replyTarget,
                  codeAnchor: payload.codeAnchor,
                  discussion,
                  discussionTrigger:
                    payload.replyTarget.kind === "inlineReviewThread"
                      ? { kind: "inline", commentId: payload.replyTarget.inReplyToCommentId }
                      : { kind: "conversation", commentId: payload.commentId },
                  cwd: repositoryView.agentCwd,
                  workspace: repositoryView.workspace,
                  sessionContext: env.durability,
                  pool,
                  signal: env.signal,
                  onPartialUsage: (usage) => {
                    partialUsage = usage;
                  },
                });
              } catch (error) {
                if (isNonRetryableProviderError(error)) {
                  try {
                    await recordAskProviderUsage(pool, {
                      workItemId: item.id,
                      executionId,
                      usage: partialUsage ?? { estimated: false, totalTokens: 0 },
                    });
                  } catch (refundError) {
                    logWarn("ask_provider_usage_refund_failed", {
                      workItemId: item.id,
                      executionId,
                      message: errorMessage(refundError),
                    });
                  }
                }
                throw error;
              }
              await recordAskProviderUsage(pool, {
                workItemId: item.id,
                executionId,
                usage: result.usage,
              });
              return {
                kind: "output" as const,
                output: {
                  answer: sanitizeAskAnswerText(result.answer),
                  executionGeneration,
                },
              };
            },
          );
        },
        project: async (output) =>
          withAskPublishClaim(pool, item.id, async () => {
            await assertAskPublishActive();
            if (await askReplyPublished()) return { kind: "completed" as const };
            const concurrentRecovered = await recoverDeliveredAskReplyCommentId({
              getBotIdentity,
              pool,
              prSurface,
              item,
            });
            if (concurrentRecovered?.kind === "recovered") {
              const status = await finalizeAskReplyPublish({
                pool,
                item,
                commentId: concurrentRecovered.commentId,
                targetKind: concurrentRecovered.targetKind,
                leaseEpoch: env.leaseEpoch,
              });
              if (status === "degraded") {
                return {
                  kind: "completed" as const,
                  degradation: [
                    "reply_recovery_degraded",
                  ] satisfies readonly AskDegradationReason[],
                  completion: {
                    kind: "ask" as const,
                    outcome: "degraded" as const,
                    replyTargetKind: concurrentRecovered.targetKind,
                    durableDegradation: "reply_recovery_degraded" as const,
                  },
                };
              }
              return {
                kind: "completed" as const,
                completion: {
                  kind: "ask" as const,
                  outcome: "published" as const,
                  replyTargetKind: concurrentRecovered.targetKind,
                },
              };
            }
            if (concurrentRecovered?.kind === "outcome_unknown") {
              return {
                kind: "completed" as const,
                degradation: ["reply_outcome_unknown"] satisfies readonly AskDegradationReason[],
                completion: {
                  kind: "ask" as const,
                  outcome: "degraded" as const,
                  replyTargetKind: payload.replyTarget.kind,
                  durableDegradation: "reply_outcome_unknown" as const,
                },
              };
            }
            await assertAskPublishActive();
            return publishNewAskReply({
              getBotIdentity,
              pool,
              prSurface,
              item,
              answer: output.answer,
              leaseEpoch: env.leaseEpoch,
              executionGeneration: output.executionGeneration ?? executionGeneration,
              signal: env.signal,
            });
          }),
      });
    },
    onTerminalFailure: async (item, prSurface, error) => {
      if (!prSurface) return;
      const failureAnswer = isProviderBillingExhaustedError(error)
        ? ASK_BILLING_FAILURE_MESSAGE
        : isProviderAuthFailedError(error)
          ? ASK_AUTH_FAILURE_MESSAGE
          : ASK_TERMINAL_FAILURE_MESSAGE;
      await withAskPublishClaim(pool, item.id, async () => {
        if (
          (await decideAskFailureReply({
            getBotIdentity,
            pool,
            prSurface,
            item,
          })) === "skip"
        )
          return;
        const payload = item.payload;
        const operationKey = askFailureReplyOperationKey(item.resourceKey, item.payload.commentId);
        await publishOnce({
          client: pool,
          workItemId: item.id,
          operationKey,
          mutationKind: "github.ask_failure_reply",
          fence: fenceForEpoch(null),
          detail: {
            step: "ask_failure_reply",
            resourceKey: item.resourceKey,
            reviewLens: ASK_PUBLISH_LENS,
            replyTargetKind: payload.replyTarget.kind,
          },
          recover: async () => {
            const bot = await getBotIdentity();
            const recovered = await findAskReplyOnAnyTarget({
              prSurface,
              item,
              botLogin: bot.login,
              operationKey,
              operationInstance: item.id,
            });
            return recovered == null
              ? { kind: "absent" as const }
              : {
                  kind: "reconciled" as const,
                  value: { commentId: recovered.commentId },
                  detail: { replyTargetKind: recovered.targetKind },
                };
          },
          isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
          mutate: async () => {
            const published = await publishAskAnswer(
              getBotIdentity,
              prSurface,
              item,
              formatAskReply({
                question: payload.question,
                answer: failureAnswer,
                replyTarget: payload.replyTarget,
              }),
              operationKey,
              true,
            );
            return { commentId: published.commentId };
          },
        });
      });
    },
  };
}
