import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { TurnEnd } from "../providers/interface.ts";
import {
  type Config,
  SUBMIT_ONLY_MAX_TOOL_ROUNDS,
  DESCRIPTION_PRE_SUBMIT_NUDGE_ROUNDS,
  DESCRIPTION_VALIDATION_REPAIR_ROUNDS,
  MAX_TOOL_ROUNDS_DESCRIBE,
} from "../../settings/index.ts";
import {
  DESCRIPTION_SUBMIT_ONLY_NUDGE,
  renderDescriptionRepairPrompt,
} from "../../prompts/description/prompt.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import type { LocalPrWorkspace } from "../../prWorkspace/localPrWorkspace.ts";
import { logInfo } from "../../evlog.ts";
import { assistantFromText, runFeatureAgent } from "../runtime/featureAgent.ts";
import { escalatedToolRounds, type EscalationPlan } from "../../agentWork/retryPolicy.ts";

import { buildDescriptionRunSetup, shouldContinueDescriptionRun } from "./descriptionRunSetup.ts";
import type { OperationIntentContext } from "../../agentWork/publishOnce.ts";
import type { FeatureSessionContext } from "../runtime/createFeatureSession.ts";

export type DescriptionRunResult = {
  lastAssistant: AssistantMessage;
  published: boolean;
  publishSuperseded: boolean;
  lastEnd?: TurnEnd;
  validationFailed?: true;
};

export async function runFullPrDescription(params: {
  cfg: Config;
  prSurface: PrSurface;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  userSupplement?: string;
  cwd?: string;
  workspace: LocalPrWorkspace;
  shouldAbortPublish?: () => Promise<boolean>;
  recordPublishStep?: (detail?: Record<string, unknown>) => Promise<void>;
  operationIntent?: OperationIntentContext;
  sessionContext?: FeatureSessionContext;
  escalation?: EscalationPlan;
  signal?: AbortSignal;
}) {
  const { cfg, owner, repo, prNumber } = params;
  const providerName = cfg.models.provider;
  const setup = buildDescriptionRunSetup(params);
  const { lastText, lastEnd } = await runFeatureAgent(
    {
      state: setup.submitState,
      shouldContinue: () => shouldContinueDescriptionRun(setup),
      userContent: setup.userContent,
      investigation: {
        maxToolRounds: escalatedToolRounds(MAX_TOOL_ROUNDS_DESCRIBE, params.escalation),
        phase: "description",
        checkpointId: "description:description",
        reservedTerminalTool: "submitDescription",
      },
      finalize: {
        maxToolRounds: SUBMIT_ONLY_MAX_TOOL_ROUNDS,
        phase: "description",
        checkpointId: "description:description",
        reservedTerminalTool: "submitDescription",
      },
      nudge: DESCRIPTION_SUBMIT_ONLY_NUDGE,
      nudgeRounds: DESCRIPTION_PRE_SUBMIT_NUDGE_ROUNDS,
      repairRounds: DESCRIPTION_VALIDATION_REPAIR_ROUNDS,
      repairPrompt: renderDescriptionRepairPrompt,
      preserveTextOnNudgeError: true,
    },
    {
      session: {
        role: "description",
        cfg,
        cwd: params.cwd,
        systemPrompt: setup.systemPrompt,
        tools: setup.piTools,
        executors: setup.executors,
        refreshBeforeTool: setup.refreshBeforeTool,
        sessionContext: params.sessionContext,
        attemptModel: params.escalation?.model,
        hostSignal: params.signal,
      },
    },
  );

  if (setup.submitState.published) {
    logInfo("description_run_completed", { owner, repo, pr: prNumber });
  }

  return ((pinnedReturn: DescriptionRunResult | Promise<DescriptionRunResult>) => pinnedReturn)({
    lastAssistant: assistantFromText(cfg, lastText, providerName),
    published: setup.submitState.published,
    publishSuperseded: setup.submitState.publishSuperseded,
    ...(lastEnd === undefined ? {} : { lastEnd }),
    ...(setup.submitState.lastValidationError == null ? {} : { validationFailed: true }),
  });
}
