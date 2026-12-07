import type { WorkExecution, WorkExecutionDependencies } from "../workDefinition.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import type { DescriptionWorkItem } from "../types.ts";
import {
  createPublishContext,
  descriptionFailureReplyOperationKey,
  descriptionPrBodyOperationKey,
  operationIntentMarker,
  OPERATION_INTENT_MUTATING_KEY,
  OPERATION_INTENT_RESULT_KEY,
} from "../publishOnce.ts";
import { runFullPrDescription } from "../../agent/description/descriptionRun.ts";
import { classifyFailure, classifiedFailureLogFields } from "../../errors/classifiedFailure.ts";
import { logWarn } from "../../evlog.ts";
import { prBodyHasAgentDescriptionBlock } from "../../agent/description/descriptionBodyMerge.ts";
import { recoverMarkedConversationReply } from "../../github/recoverPrSurfaceMutation.ts";
import { isKnownNoAcceptanceMutationError } from "../../github/mutationErrorContract.ts";
import { decodePostedReply } from "../../github/prSurfaceResults.ts";
import { DESCRIPTION_FAILURE_MESSAGE, DESCRIPTION_PUBLISH_LENS } from "../../settings/index.ts";

type DescriptionDegradationReason = "publish_not_completed";

async function reportUnpublishedDescription(
  item: DescriptionWorkItem,
  prSurface: PrSurface,
  publication: ReturnType<typeof createPublishContext>,
  shouldAbortPublish?: () => Promise<boolean>,
) {
  if (await shouldAbortPublish?.()) return false;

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
        `${DESCRIPTION_FAILURE_MESSAGE}\n\n${noticeMarker}`,
      ),
  });
  return false;
}

export function createDescriptionWorkExecution({ cfg, pool }: WorkExecutionDependencies) {
  const publicationFor = (item: DescriptionWorkItem, leaseEpoch?: number | null) =>
    createPublishContext(pool, {
      workItemId: item.id,
      resourceKey: item.resourceKey,
      reviewLens: DESCRIPTION_PUBLISH_LENS,
      ...(leaseEpoch === undefined ? {} : { leaseEpoch }),
    });

  return ((pinnedReturn: WorkExecution<"description">) => pinnedReturn)({
    execute: async (item, env) => {
      const { prSurface } = env;
      const headSha = env.headSha;
      const payload = item.payload;
      const publication = publicationFor(item, env.leaseEpoch);
      return env.withAdmittedRepositoryView(
        {
          repositorySizeKb: payload.repositorySizeKb,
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
            recordPublishStep: (detail) =>
              publication.record({ step: "pr_body", ...(detail === undefined ? {} : { detail }) }),
            operationIntent: {
              client: pool,
              workItemId: item.id,
              resourceKey: item.resourceKey,
              leaseEpoch: env.leaseEpoch,
            },
            sessionContext: env.durability,
            signal: env.signal,
          });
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
            };
          }
          if (published) {
            return {
              kind: "completed",
              completion: { kind: "description", outcome: "published", source: payload.source },
            };
          } else if (result.publishSuperseded) {
            return {
              kind: "completed",
              completion: { kind: "description", outcome: "superseded", source: payload.source },
            };
          }
          return { kind: "completed" };
        },
      );
    },
    onTerminalFailure: async (item, prSurface, _error, leaseEpoch) => {
      if (!prSurface) return;
      await reportUnpublishedDescription(item, prSurface, publicationFor(item, leaseEpoch));
    },
  });
}
