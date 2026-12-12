import type { AssistantMessage, Tool as PiTool } from "@earendil-works/pi-ai";
import { escalatedToolRounds, type EscalationPlan } from "../../agentWork/retryPolicy.ts";
import { AppError } from "../../errors/appError.ts";
import { logDebug, logInfo } from "../../evlog.ts";
import {
  buildVerificationUserContent,
  renderVerificationRepairPrompt,
  VERIFICATION_SUBMIT_ONLY_NUDGE,
  verificationSystemPrompt,
} from "../../prompts/featurePrompts.ts";
import type { LocalPrWorkspace } from "../../prWorkspace/localPrWorkspace.ts";
import {
  hasAuthorizedMaintainerDecision,
  type BotFindingThread,
} from "../../review/run/reviewPriorFeedback.ts";
import {
  formatVerificationValidationError,
  validateVerificationVerdicts,
  VerificationPayloadSchema,
  type VerificationPayload,
} from "../../review/triageSchema.ts";
import {
  MAX_TOOL_ROUNDS_VERIFICATION,
  SUBMIT_ONLY_MAX_TOOL_ROUNDS,
  VERIFICATION_PRE_SUBMIT_NUDGE_ROUNDS,
  VERIFICATION_VALIDATION_REPAIR_ROUNDS,
  type Config,
} from "../../settings/index.ts";
import type { PullRequestDiscussion } from "../discussion/pullRequestDiscussion.ts";
import {
  assistantFromText,
  runFeatureAgent,
  type FeatureSessionContext,
} from "../runtime/featureSession.ts";
import { createIdleSubmitState, parseToolInput, toToolParameters } from "../tools/toolHelpers.ts";
import { buildWorkspaceTools } from "../tools/workspaceToolset.ts";

export type SubmitVerificationState = {
  submitted: boolean;
  lastValidationError: string | null;
  payload: VerificationPayload | null;
};

export function createSubmitVerificationState(): SubmitVerificationState {
  return createIdleSubmitState<VerificationPayload>();
}

const SUBMIT_VERIFICATION_PARAMETERS = toToolParameters(VerificationPayloadSchema);

export function buildSubmitVerificationTool(params: {
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly inventory: readonly BotFindingThread[];
  readonly pushedShas: readonly string[];
  readonly submitState: SubmitVerificationState;
}): {
  readonly piTool: PiTool;
  readonly executor: (args: Record<string, unknown>) => Promise<unknown>;
} {
  return {
    piTool: {
      name: "submitVerification",
      description:
        "Record the verification result: one verdict for every inventory thread, judged against the current code. A fixed verdict cites one of the pushed commits listed in the request. A rejected submission returns the reasons; correct them and submit again. The first accepted submission is final.",
      parameters: SUBMIT_VERIFICATION_PARAMETERS,
    },
    executor: async (args) => {
      if (params.submitState.submitted) {
        logDebug("verification_submit_duplicate_ignored", {
          owner: params.owner,
          repo: params.repo,
          pr: params.prNumber,
        });
        return { ok: true, duplicate: true };
      }
      const parsed = parseToolInput(VerificationPayloadSchema, args, {
        toolName: "submitVerification",
        errorTitle: "VerificationPayload validation failed:",
      });
      if (!parsed.ok) {
        params.submitState.lastValidationError = parsed.error;
        throw new AppError({
          domain: "verification",
          kind: "validation_failed",
          message: parsed.error,
        });
      }
      const issues = validateVerificationVerdicts({
        payload: parsed.value,
        inventory: params.inventory.map((thread) => ({
          threadRootCommentId: thread.rootCommentId,
          hasAuthorizedMaintainerDecision: hasAuthorizedMaintainerDecision(thread),
          ...(thread.objections?.length ? { objections: thread.objections } : {}),
        })),
        pushedShas: params.pushedShas,
      });
      if (issues.length > 0) {
        params.submitState.lastValidationError = formatVerificationValidationError(issues);
        throw new AppError({
          domain: "verification",
          kind: "validation_failed",
          message: params.submitState.lastValidationError,
        });
      }
      params.submitState.lastValidationError = null;
      params.submitState.submitted = true;
      params.submitState.payload = parsed.value;
      return { ok: true };
    },
  };
}

export type VerificationRunResult = {
  readonly lastAssistant: AssistantMessage;
  readonly submitted: boolean;
  readonly payload: VerificationPayload | null;
};

export async function runVerification(params: {
  readonly cfg: Config;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly workspace: LocalPrWorkspace;
  readonly inventory: readonly BotFindingThread[];
  readonly pushedCommits: readonly { readonly sha: string; readonly subject: string }[];
  readonly discussion: PullRequestDiscussion;
  readonly compareFilesTruncated?: boolean;
  readonly sessionContext?: FeatureSessionContext;
  readonly escalation?: EscalationPlan;
  readonly signal?: AbortSignal;
}): Promise<VerificationRunResult> {
  const { cfg, owner, repo, prNumber, escalation } = params;
  const submitState = createSubmitVerificationState();
  const workspaceTools = buildWorkspaceTools({
    profile: "verification",
    reader: params.workspace.reader,
    findingPaths: params.inventory.map((thread) => thread.path),
  });
  const submitTool = buildSubmitVerificationTool({
    owner,
    repo,
    prNumber,
    inventory: params.inventory,
    pushedShas: params.pushedCommits.map((c) => c.sha),
    submitState,
  });

  const { lastText } = await runFeatureAgent(
    {
      state: submitState,
      shouldContinue: () => !submitState.submitted,
      userContent: buildVerificationUserContent({
        owner,
        repo,
        prNumber,
        headSha: params.headSha,
        pushedCommits: params.pushedCommits,
        threads: params.inventory,
        discussion: params.discussion,
        compareFilesTruncated: params.compareFilesTruncated,
      }),
      investigation: {
        maxToolRounds: escalatedToolRounds(MAX_TOOL_ROUNDS_VERIFICATION, escalation),
        phase: "verification",
        checkpointId: "verification:verification",
      },
      finalize: {
        maxToolRounds: SUBMIT_ONLY_MAX_TOOL_ROUNDS,
        phase: "verification",
        checkpointId: "verification:verification",
      },
      nudge: VERIFICATION_SUBMIT_ONLY_NUDGE,
      nudgeRounds: VERIFICATION_PRE_SUBMIT_NUDGE_ROUNDS,
      repairRounds: VERIFICATION_VALIDATION_REPAIR_ROUNDS,
      repairPrompt: renderVerificationRepairPrompt,
    },
    {
      session: {
        role: "verification",
        cfg,
        cwd: params.workspace.agentCwd,
        systemPrompt: verificationSystemPrompt,
        tools: [...workspaceTools.piTools, submitTool.piTool],
        executors: { ...workspaceTools.executors, submitVerification: submitTool.executor },
        sessionContext: params.sessionContext,
        attemptModel: escalation?.model,
        hostSignal: params.signal,
      },
    },
  );
  if (submitState.submitted) logInfo("verification_run_completed", { owner, repo, pr: prNumber });
  return {
    lastAssistant: assistantFromText(cfg, lastText, cfg.models.provider),
    submitted: submitState.submitted,
    payload: submitState.payload,
  };
}
