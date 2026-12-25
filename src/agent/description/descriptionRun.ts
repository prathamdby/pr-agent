import type { AssistantMessage, Tool as PiTool } from "@earendil-works/pi-ai";
import { type OperationIntentContext } from "../../agentWork/publishOnce.ts";
import { escalatedToolRounds, type EscalationPlan } from "../../agentWork/retryPolicy.ts";
import { AppError } from "../../errors/appError.ts";
import { logDebug, logInfo } from "../../evlog.ts";
import { initReviewRunMetrics, logFeatureRunCompleted } from "../../review/run/reviewRunMetrics.ts";
import type { PrSurface } from "../../github/prSurface.ts";
import {
  buildDescriptionUserContent,
  DESCRIPTION_PAYLOAD_BASE_EXAMPLE,
  DESCRIPTION_SUBMIT_ONLY_NUDGE,
  descriptionSystemPrompt,
  renderDescriptionRepairPrompt,
} from "../../prompts/featurePrompts.ts";
import type { LocalPrWorkspace } from "../../prWorkspace/localPrWorkspace.ts";
import {
  DESCRIPTION_PRE_SUBMIT_NUDGE_ROUNDS,
  DESCRIPTION_VALIDATION_REPAIR_ROUNDS,
  MAX_TOOL_ROUNDS_DESCRIBE,
  SUBMIT_ONLY_MAX_TOOL_ROUNDS,
  type Config,
} from "../../settings/index.ts";
import { createAskPathGate } from "../ask/askSafety.ts";
import type { AgentRunnerToolExecutor, AgentToolCallContext, TurnEnd } from "../providers.ts";
import {
  assistantFromText,
  runFeatureAgent,
  type FeatureSessionContext,
} from "../runtime/featureSession.ts";
import { parseToolInput, toToolParameters } from "../tools/toolHelpers.ts";
import { buildWorkspaceTools } from "../tools/workspaceToolset.ts";
import { publishDescriptionPayload } from "./descriptionPublish.ts";
import {
  enforceDescriptionVisualPayload,
  formatDescriptionVisualValidationError,
  validateDescriptionVisuals,
} from "./descriptionRender.ts";
import {
  coerceDescriptionPayloadInput,
  descriptionPayloadSchema,
  enforceDescriptionMapPayload,
  enforceDescriptionTitle,
  resolveDescriptionWritingPolicy,
  type DescriptionMapMode,
  type DescriptionPayload,
} from "./descriptionSchema.ts";

export type SubmitDescriptionState = {
  published: boolean;
  submitted: boolean;
  payload: DescriptionPayload | null;
  lastValidationError: string | null;
  publishSuperseded: boolean;
};

export function createSubmitDescriptionState(): SubmitDescriptionState {
  return {
    published: false,
    submitted: false,
    payload: null,
    lastValidationError: null,
    publishSuperseded: false,
  };
}

const SUBMIT_DESCRIPTION_DESCRIPTION = [
  "Submit the completed PR description. A repeat call after success is a no-op.",
  "Pass a DescriptionPayload object matching the schema.",
  "The content merges into the pull request body under the PR Agent description header.",
  "Before publishing, the server normalizes the title. It drops a conventional-commit prefix and trailing periods, capitalizes, and shortens past the limit. It drops prFiles entries for paths outside this pull request and caps the review map length. It removes the review map entirely when map mode is omit and drops empty visuals. The server does not report these changes back. Follow the rules rather than relying on normalization.",
  `Shape-only example (active map hard rule decides prFiles): ${JSON.stringify(DESCRIPTION_PAYLOAD_BASE_EXAMPLE)}`,
].join(" ");

const SUBMIT_DESCRIPTION_PARAMETERS = toToolParameters(descriptionPayloadSchema);

export function buildSubmitDescriptionTool(params: {
  cfg: Config;
  prSurface: PrSurface;
  owner: string;
  repo: string;
  prNumber: number;
  state: SubmitDescriptionState;
  mapMode: DescriptionMapMode;
  knownPaths?: ReadonlySet<string>;
  shouldAbortPublish?: () => Promise<boolean>;
  recordPublishStep?: (detail?: Record<string, unknown>) => Promise<void>;
  operationIntent?: OperationIntentContext;
  deferPublish?: boolean;
}): { piTool: PiTool; executor: AgentRunnerToolExecutor } {
  const piTool: PiTool = {
    name: "submitDescription",
    description: SUBMIT_DESCRIPTION_DESCRIPTION,
    parameters: SUBMIT_DESCRIPTION_PARAMETERS,
  };

  const executor: AgentRunnerToolExecutor = async (args) => {
    if (params.state.published || params.state.submitted) {
      logDebug("description_submit_duplicate_ignored", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
      });
      return { ok: true, duplicate: true };
    }
    if (params.shouldAbortPublish && (await params.shouldAbortPublish())) {
      params.state.publishSuperseded = true;
      throw new AppError({
        domain: "description",
        kind: "publish_superseded",
        message: "Description publish aborted because this work item was superseded or cancelled.",
      });
    }

    const parsed = parseToolInput(descriptionPayloadSchema, coerceDescriptionPayloadInput(args), {
      toolName: "submitDescription",
      errorTitle: "DescriptionPayload validation failed:",
    });
    if (!parsed.ok) {
      params.state.lastValidationError = parsed.error;
      throw new AppError({
        domain: "description",
        kind: "validation_failed",
        message: parsed.error,
      });
    }

    let payload = enforceDescriptionVisualPayload(parsed.value);
    const visualIssues = validateDescriptionVisuals(payload.visuals ?? []);
    if (visualIssues.length > 0) {
      params.state.lastValidationError = formatDescriptionVisualValidationError(visualIssues);
      throw new AppError({
        domain: "description",
        kind: "validation_failed",
        message: params.state.lastValidationError,
      });
    }

    payload = { ...payload, title: enforceDescriptionTitle(payload.title) };
    const enforced = enforceDescriptionMapPayload(payload, params.mapMode, {
      knownPaths: params.knownPaths,
    });
    payload = enforced.payload;
    if (enforced.strippedCount > 0) {
      logInfo("description_map_omit_stripped", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        strippedCount: enforced.strippedCount,
        mapMode: params.mapMode,
      });
    }
    if (enforced.cappedFrom != null) {
      logInfo("description_map_capped", {
        owner: params.owner,
        repo: params.repo,
        pr: params.prNumber,
        from: enforced.cappedFrom,
        mapMode: params.mapMode,
      });
    }
    params.state.lastValidationError = null;
    params.state.payload = payload;
    params.state.submitted = true;
    if (params.deferPublish) {
      return { ok: true, submitted: true };
    }

    const result = await publishDescriptionPayload({
      cfg: params.cfg,
      prSurface: params.prSurface,
      owner: params.owner,
      repo: params.repo,
      prNumber: params.prNumber,
      payload,
      mapMode: params.mapMode,
      recordPublishStep: params.recordPublishStep,
      operationIntent: params.operationIntent,
    });

    params.state.published = true;
    return { ok: true, ...result };
  };

  return { piTool, executor };
}

export type DescriptionRunResult = {
  lastAssistant: AssistantMessage;
  published: boolean;
  publishSuperseded: boolean;
  payload?: DescriptionPayload;
  mapMode?: DescriptionMapMode;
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
  deferPublish?: boolean;
  sessionContext?: FeatureSessionContext;
  escalation?: EscalationPlan;
  signal?: AbortSignal;
}): Promise<DescriptionRunResult> {
  const { cfg, owner, repo, prNumber, headSha, workspace } = params;
  initReviewRunMetrics({
    provider: cfg.models.provider,
    model: cfg.models.model,
    mode: "description",
  });
  const submitState = createSubmitDescriptionState();
  const policy = resolveDescriptionWritingPolicy(workspace.reader.stats);
  const knownPaths = new Set(workspace.reader.changedFiles.map((f) => f.path));
  const localTools = buildWorkspaceTools(workspace.reader, { pathGate: createAskPathGate() });
  const buildSubmit = () =>
    buildSubmitDescriptionTool({
      cfg,
      prSurface: params.prSurface,
      owner,
      repo,
      prNumber,
      state: submitState,
      mapMode: policy.mapMode,
      knownPaths,
      shouldAbortPublish: params.shouldAbortPublish,
      recordPublishStep: params.recordPublishStep,
      operationIntent: params.operationIntent,
      deferPublish: params.deferPublish,
    });
  let submitBundle = buildSubmit();
  const executors: Record<string, AgentRunnerToolExecutor> = {
    ...localTools.executors,
    submitDescription: async (args, ctx?: AgentToolCallContext) => submitBundle.executor(args, ctx),
  };

  const { lastText, lastEnd } = await runFeatureAgent(
    {
      state: submitState,
      shouldContinue: () =>
        !submitState.published && !submitState.submitted && !submitState.publishSuperseded,
      userContent: buildDescriptionUserContent({
        owner,
        repo,
        prNumber,
        headSha,
        policy,
        fileCount: workspace.reader.stats.fileCount,
        totalChanges: workspace.reader.stats.totalChanges,
        truncated: workspace.reader.stats.truncated,
        changedFiles: workspace.reader.changedFiles,
        userSupplement: params.userSupplement,
      }),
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
        systemPrompt: descriptionSystemPrompt,
        tools: [...localTools.piTools, submitBundle.piTool],
        executors,
        refreshBeforeTool: async (toolName) => {
          if (toolName === "submitDescription") submitBundle = buildSubmit();
        },
        sessionContext: params.sessionContext,
        attemptModel: params.escalation?.model,
        hostSignal: params.signal,
      },
    },
  );

  logFeatureRunCompleted("description_run_completed", {
    owner,
    repo,
    pr: prNumber,
    published: submitState.published,
    publishSuperseded: submitState.publishSuperseded,
    validationFailed: submitState.lastValidationError != null,
  });
  return {
    lastAssistant: assistantFromText(cfg, lastText, cfg.models.provider),
    published: submitState.published,
    publishSuperseded: submitState.publishSuperseded,
    ...(submitState.payload == null
      ? {}
      : { payload: submitState.payload, mapMode: policy.mapMode }),
    ...(lastEnd === undefined ? {} : { lastEnd }),
    ...(submitState.lastValidationError == null ? {} : { validationFailed: true }),
  };
}
