import * as v from "valibot";
import type {
  DurableExecutionResult,
  WorkExecution,
  WorkExecutionDependencies,
} from "../durableJob.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import type { DescriptionWorkItem } from "../types.ts";
import { AppError } from "../../errors/appError.ts";
import { isPrActorLeaseHeld } from "../prActorLease.ts";
import { shouldSkipWork } from "../workItemStateRepository.ts";
import {
  createPublishContext,
  descriptionFailureReplyOperationKey,
  descriptionPrBodyOperationKey,
  operationIntentMarker,
  OPERATION_INTENT_MUTATING_KEY,
  OPERATION_INTENT_RESULT_KEY,
  throwIfExecutionAborted,
} from "../publishOnce.ts";
import { publishDescriptionPayload } from "../../agent/description/descriptionPublish.ts";
import { runFullPrDescription } from "../../agent/description/descriptionRun.ts";
import {
  descriptionPayloadSchema,
  enforceDescriptionTitle,
  type DescriptionMapMode,
  type DescriptionPayload,
} from "../../agent/description/descriptionSchema.ts";
import { classifyFailure, classifiedFailureLogFields } from "../../errors/classifiedFailure.ts";
import { logWarn } from "../../evlog.ts";
import {
  enforceDescriptionVisualPayload,
  prBodyHasAgentDescriptionBlock,
  validateDescriptionVisuals,
} from "../../agent/description/descriptionRender.ts";
import { recoverMarkedConversationReply } from "../../github/prSurfaceMutation.ts";
import { isKnownNoAcceptanceMutationError } from "../../github/githubErrors.ts";
import { decodePostedReply } from "../../github/prSurfaceMutation.ts";
import {
  isProviderAuthFailedError,
  isProviderBillingExhaustedError,
} from "../../agent/providers.ts";
import {
  DESCRIPTION_AUTH_FAILURE_MESSAGE,
  DESCRIPTION_BILLING_FAILURE_MESSAGE,
  DESCRIPTION_FAILURE_MESSAGE,
  DESCRIPTION_PUBLISH_LENS,
} from "../../settings/index.ts";
import { canonicalInputFingerprint } from "../canonicalArtifact.ts";
import { runPhasedExecutor } from "../executorKernel.ts";
import { maxAttempts } from "../retryPolicy.ts";
import { workOutputInputFingerprint } from "../saveThenPublish.ts";
import { fenceForEpoch } from "../writeFence.ts";

const descriptionArtifactSchema = v.strictObject({
  payload: descriptionPayloadSchema,
  mapMode: v.optional(v.picklist(["omit", "read_first"])),
});

type SavedDescriptionArtifact = {
  readonly payload: DescriptionPayload;
  readonly mapMode?: DescriptionMapMode;
};

type DescriptionDegradationReason = "publish_not_completed";

async function reportUnpublishedDescription(
  item: DescriptionWorkItem,
  prSurface: PrSurface,
  publication: ReturnType<typeof createPublishContext>,
  shouldAbortPublish?: () => Promise<boolean>,
  error?: unknown,
) {
  if (await shouldAbortPublish?.()) return false;
  const failureMessage = isProviderBillingExhaustedError(error)
    ? DESCRIPTION_BILLING_FAILURE_MESSAGE
    : isProviderAuthFailedError(error)
      ? DESCRIPTION_AUTH_FAILURE_MESSAGE
      : DESCRIPTION_FAILURE_MESSAGE;

  const bodyKey = descriptionPrBodyOperationKey(item.resourceKey);
  if ((await publication.completed("pr_body")) != null) return true;
  const intent = await publication.intent(bodyKey);
  if (
    intent != null &&
    (intent.status === "reconciled" || Object.hasOwn(intent.detail, OPERATION_INTENT_RESULT_KEY))
  )
    return true;

  const { pullRequest } = await prSurface.getHead();
  if (pullRequest.body?.includes(operationIntentMarker(bodyKey, item.id))) return true;
  if (
    intent?.status === "outcome_unknown" ||
    (intent?.status === "pending" && intent.detail[OPERATION_INTENT_MUTATING_KEY] === true) ||
    (item.payload.source !== "slash" && prBodyHasAgentDescriptionBlock(pullRequest.body))
  )
    return false;

  const operationKey = descriptionFailureReplyOperationKey(item.resourceKey);
  const noticeMarker = operationIntentMarker(operationKey, item.id);
  await publication.once({
    operationKey,
    mutationKind: "github.description_failure_reply",
    detail: { resourceKey: item.resourceKey, operationMarker: noticeMarker },
    decodeResult: decodePostedReply,
    recover: async () =>
      recoverMarkedConversationReply(prSurface, noticeMarker, await prSurface.getBotLogin()),
    isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
    mutate: () =>
      prSurface.replyAt(
        { kind: "prConversation", prNumber: item.prNumber },
        `${failureMessage}\n\n${noticeMarker}`,
      ),
  });
  return false;
}

export function createDescriptionWorkExecution({
  cfg,
  pool,
}: WorkExecutionDependencies): WorkExecution<"description"> {
  const publicationFor = (item: DescriptionWorkItem, leaseEpoch?: number | null) =>
    createPublishContext(pool, {
      workItemId: item.id,
      resourceKey: item.resourceKey,
      reviewLens: DESCRIPTION_PUBLISH_LENS,
      ...(leaseEpoch === undefined ? {} : { leaseEpoch }),
    });

  return {
    execute: async (item, env) => {
      const { prSurface } = env;
      const headSha = env.headSha;
      const payload = item.payload;
      const publication = publicationFor(item, env.leaseEpoch);
      const fence = fenceForEpoch(env.leaseEpoch);

      const inputFingerprintParts = {
        workItemId: item.id,
        headSha,
        source: payload.source,
        userSupplement: payload.userSupplement ?? null,
      };
      const inputFingerprint = canonicalInputFingerprint(inputFingerprintParts);
      const legacyInputFingerprint = workOutputInputFingerprint(inputFingerprintParts);

      const recordPublishStep = (detail?: Record<string, unknown>) =>
        publication.record({ step: "pr_body", ...(detail === undefined ? {} : { detail }) });
      const operationIntent = {
        client: pool,
        workItemId: item.id,
        resourceKey: item.resourceKey,
        leaseEpoch: env.leaseEpoch,
      };

      return runPhasedExecutor<SavedDescriptionArtifact, DurableExecutionResult>({
        pool,
        workItemId: item.id,
        artifactKind: "description_payload",
        headSha,
        inputFingerprint,
        compatibleInputFingerprints: [legacyInputFingerprint],
        fence,
        maxPublicationAttempts: maxAttempts(cfg),
        decode: (raw) => {
          const parsed = v.safeParse(descriptionArtifactSchema, raw);
          if (!parsed.success) return null;
          let candidate = enforceDescriptionVisualPayload(parsed.output.payload);
          if (validateDescriptionVisuals(candidate.visuals ?? []).length > 0) return null;
          candidate = { ...candidate, title: enforceDescriptionTitle(candidate.title) };
          return {
            payload: candidate,
            ...(parsed.output.mapMode === undefined ? {} : { mapMode: parsed.output.mapMode }),
          };
        },
        checkFreshness: async () => {
          throwIfExecutionAborted(env.signal, { workItemId: item.id });
          if (await shouldSkipWork(pool, item)) {
            return {
              ok: false,
              result: {
                kind: "completed",
                completion: { kind: "description", outcome: "superseded", source: payload.source },
              },
            };
          }
          if (
            env.leaseEpoch != null &&
            !(await isPrActorLeaseHeld(pool, item.id, env.leaseEpoch))
          ) {
            throw new AppError({
              domain: "agent_work",
              kind: "pr_actor_lease_lost",
              message: "PR actor lease is no longer held by this execution",
              context: { workItemId: item.id, leaseEpoch: env.leaseEpoch },
            });
          }
          if (await env.shouldAbortPublish()) {
            throwIfExecutionAborted(env.signal, { workItemId: item.id });
            throw new AppError({
              domain: "agent_work",
              kind: "pr_actor_lease_lost",
              message: "Description publish was aborted before completion",
              context: { workItemId: item.id },
            });
          }
          return { ok: true };
        },
        produce: async () =>
          env.withAdmittedRepositoryView(
            {
              repositorySizeKb: payload.repositorySizeKb,
              includePolicySnapshot: false,
              includeSymbolIndex: false,
            },
            async (repositoryView) => {
              const result = await runFullPrDescription({
                cfg,
                prSurface,
                owner: item.owner,
                repo: item.repo,
                prNumber: item.prNumber,
                headSha,
                userSupplement: payload.userSupplement,
                cwd: repositoryView.agentCwd,
                workspace: repositoryView.workspace,
                escalation: env.escalation,
                shouldAbortPublish: env.shouldAbortPublish,
                recordPublishStep,
                operationIntent,
                deferPublish: true,
                sessionContext: env.durability,
                signal: env.signal,
              });
              if (result.payload != null && !result.published && !result.publishSuperseded) {
                return {
                  kind: "output" as const,
                  output: {
                    payload: result.payload,
                    ...(result.mapMode === undefined ? {} : { mapMode: result.mapMode }),
                  },
                };
              }
              let published = result.published;
              if (!published && !result.publishSuperseded) {
                try {
                  published = await reportUnpublishedDescription(
                    item,
                    prSurface,
                    publication,
                    env.shouldAbortPublish,
                  );
                } catch (error) {
                  logWarn("description_failure_notice_failed", {
                    owner: item.owner,
                    repo: item.repo,
                    pr: item.prNumber,
                    ...classifiedFailureLogFields(classifyFailure(error, { phase: "publish" })),
                  });
                }
              }
              if (!published && !result.publishSuperseded) {
                const failure = classifyFailure(new Error("Description was not published"), {
                  phase: "publish",
                });
                logWarn("description_not_published", {
                  owner: item.owner,
                  repo: item.repo,
                  pr: item.prNumber,
                  ...classifiedFailureLogFields(failure),
                  ...(result.lastEnd === undefined ? {} : { turnEnd: result.lastEnd }),
                  ...(result.validationFailed ? { validationFailed: true } : {}),
                });
                return {
                  kind: "short_circuit" as const,
                  result: {
                    kind: "completed",
                    degradation: [
                      "publish_not_completed",
                    ] satisfies readonly DescriptionDegradationReason[],
                    completion: {
                      kind: "description",
                      outcome: "degraded",
                      source: payload.source,
                      durableDegradation: "publish_not_completed",
                    },
                  },
                };
              }
              if (published) {
                return {
                  kind: "short_circuit" as const,
                  result: {
                    kind: "completed",
                    completion: {
                      kind: "description",
                      outcome: "published",
                      source: payload.source,
                    },
                  },
                };
              }
              if (result.publishSuperseded) {
                return {
                  kind: "short_circuit" as const,
                  result: {
                    kind: "completed",
                    completion: {
                      kind: "description",
                      outcome: "superseded",
                      source: payload.source,
                    },
                  },
                };
              }
              return { kind: "short_circuit" as const, result: { kind: "completed" } };
            },
          ),
        project: async (artifact) => {
          await publishDescriptionPayload({
            cfg,
            prSurface,
            owner: item.owner,
            repo: item.repo,
            prNumber: item.prNumber,
            payload: artifact.payload,
            mapMode: artifact.mapMode,
            recordPublishStep,
            operationIntent,
          });
          return {
            kind: "completed",
            completion: { kind: "description", outcome: "published", source: payload.source },
          };
        },
      });
    },
    onTerminalFailure: async (item, prSurface, error, leaseEpoch) => {
      if (!prSurface) return;
      await reportUnpublishedDescription(
        item,
        prSurface,
        publicationFor(item, leaseEpoch),
        undefined,
        error,
      );
    },
  };
}
