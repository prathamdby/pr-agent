import * as v from "valibot";
import {
  descriptionPrBodyOperationKey,
  operationIntentMarker,
  publishOnce,
  type OperationIntentContext,
} from "../../agentWork/publishOnce.ts";
import { fenceForEpoch } from "../../agentWork/writeFence.ts";
import { logInfo } from "../../evlog.ts";
import { isKnownNoAcceptanceMutationError } from "../../github/githubErrors.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import { DESCRIPTION_PUBLISH_LENS, type Config } from "../../settings/index.ts";
import { planDescriptionPublish } from "./descriptionRender.ts";
import type { DescriptionMapMode, DescriptionPayload } from "./descriptionSchema.ts";

const descriptionPublishResultSchema = v.object({
  prNumber: v.number(),
  bodyUpdated: v.boolean(),
  titleUpdated: v.optional(v.boolean()),
});

export type DescriptionPublishResult = Readonly<
  v.InferOutput<typeof descriptionPublishResultSchema>
>;

export async function publishDescriptionPayload(params: {
  readonly cfg: Config;
  readonly prSurface: PrSurface;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly payload: DescriptionPayload;
  readonly mapMode?: DescriptionMapMode;
  readonly recordPublishStep?: (detail?: Record<string, unknown>) => Promise<void>;
  readonly operationIntent?: OperationIntentContext;
}): Promise<DescriptionPublishResult> {
  const intent = params.operationIntent;
  const operationKey = intent == null ? null : descriptionPrBodyOperationKey(intent.resourceKey);
  const operationMarker =
    intent == null || operationKey == null
      ? null
      : operationIntentMarker(operationKey, intent.workItemId);
  const publish = async (): Promise<DescriptionPublishResult> => {
    const { pullRequest } = await params.prSurface.getHead();
    const plan = planDescriptionPublish({
      cfg: params.cfg,
      pullRequest,
      resource: { owner: params.owner, repo: params.repo, prNumber: params.prNumber },
      payload: params.payload,
      operationMarker: operationMarker ?? undefined,
    });
    if (plan.titleUpdated || plan.bodyUpdated) {
      await params.prSurface.updatePullRequest(
        { title: plan.title, body: plan.body },
        operationMarker ?? undefined,
      );
    }
    return {
      prNumber: params.prNumber,
      titleUpdated: plan.titleUpdated,
      bodyUpdated: plan.bodyUpdated,
    };
  };

  const result =
    intent == null
      ? await publish()
      : await publishOnce<DescriptionPublishResult>({
          decodeResult: (value) => {
            v.assert(descriptionPublishResultSchema, value);
            return value;
          },
          fence: fenceForEpoch(intent.leaseEpoch),
          client: intent.client,
          workItemId: intent.workItemId,
          operationKey: operationKey ?? descriptionPrBodyOperationKey(intent.resourceKey),
          mutationKind: "github.pr_body",
          leaseEpoch: intent.leaseEpoch,
          detail: {
            step: "pr_body",
            resourceKey: intent.resourceKey,
            reviewLens: DESCRIPTION_PUBLISH_LENS,
            ...(operationMarker == null ? {} : { operationMarker }),
          },
          recover: async () => {
            const { pullRequest } = await params.prSurface.getHead();
            return pullRequest.body?.includes(operationMarker ?? "\u0000")
              ? {
                  kind: "reconciled" as const,
                  value: { prNumber: params.prNumber, bodyUpdated: true },
                }
              : { kind: "absent" as const };
          },
          isKnownNoAcceptanceError: isKnownNoAcceptanceMutationError,
          mutate: publish,
        });

  logInfo("description_published", {
    owner: params.owner,
    repo: params.repo,
    pr: params.prNumber,
    titleUpdated: result.titleUpdated,
    bodyUpdated: result.bodyUpdated,
    ...(params.mapMode === undefined ? {} : { mapMode: params.mapMode }),
    mapEntries: params.payload.prFiles?.length ?? 0,
    visualCount: params.payload.visuals?.length ?? 0,
  });
  await params.recordPublishStep?.({
    titleUpdated: result.titleUpdated,
    bodyUpdated: result.bodyUpdated,
  });
  return result;
}
