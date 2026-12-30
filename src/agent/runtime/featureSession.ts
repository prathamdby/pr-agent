import type { Pool, PoolClient } from "pg";
import type { AssistantMessage, Tool as PiTool } from "@earendil-works/pi-ai";
import { errorMessage } from "../../errors/appError.ts";
import { logInfo, logWarn } from "../../evlog.ts";
import {
  createRateLimitCircuit,
  getSharedRateLimitCircuit,
  openSharedRateLimitCircuitBestEffort,
  type RateLimitCircuit,
  type RateLimitFailureClass,
} from "../../github/rateLimitCircuit.ts";
import { SUBMIT_ONLY_MAX_TOOL_ROUNDS, type Config } from "../../settings/index.ts";
import { attachReportObstacle } from "../feedback/reportObstacle.ts";
import {
  combineAbortSignals,
  type AgentRunnerToolExecutor,
  type AgentRunnerTurn,
  type TurnEnd,
} from "../providers.ts";
import {
  createDurableLifecycleEventSink,
  resolveAgentEventsContext,
  type AgentLifecycleEvent,
} from "./agentEvents.ts";
import { DEFAULT_PROMPT_CACHE_POLICY } from "./promptCachePolicy.ts";
import {
  compactionPolicyForRole,
  DEFAULT_TOOL_POLICY,
  modelAssignmentForRole,
  resolveModelPolicy,
  thinkingPolicyFromCeiling,
  type AgentSessionRole,
  type ModelAssignment,
  type PiSession,
  type PiSessionCreateParams,
  type PiSessionSendOptions,
} from "./types.ts";

export type FeatureSessionContext = {
  readonly pool: Pool;
  readonly workItemId: string;
  readonly installationId: number;
  readonly owner?: string;
  readonly repo?: string;
  readonly prNumber?: number;
  readonly executionId?: string;
  readonly attemptCount?: number;
};

export async function createFeaturePiSession(params: {
  readonly createSession?: (params: PiSessionCreateParams) => PiSession | Promise<PiSession>;
  readonly role: AgentSessionRole;
  readonly traceRole?: "judge";
  readonly specialistId?: string;
  readonly cfg: Config;
  readonly systemPrompt: string;
  readonly tools: readonly PiTool[];
  readonly executors: Record<string, AgentRunnerToolExecutor>;
  readonly cwd?: string;
  readonly eventSink?: (event: AgentLifecycleEvent) => void;
  readonly refreshBeforeTool?: (toolName: string) => Promise<void>;
  readonly sessionContext?: Omit<FeatureSessionContext, "pool"> & {
    readonly pool: Pool | PoolClient;
  };
  readonly hostSignal?: AbortSignal;
  readonly attemptModel?: ModelAssignment;
}): Promise<PiSession> {
  const policy = resolveModelPolicy(params.cfg);
  const primary = params.attemptModel ?? modelAssignmentForRole(policy, params.role);
  const auditContext = params.cfg.agentEvents.enabled
    ? resolveAgentEventsContext(params.cfg, params.sessionContext)
    : null;
  const durableEventSink = auditContext
    ? createDurableLifecycleEventSink(auditContext, params.cfg)
    : null;
  const eventSink = (event: AgentLifecycleEvent) => {
    try {
      params.eventSink?.(event);
    } catch (error) {
      logWarn("feature_session_event_sink_failed", {
        role: params.role,
        eventKind: event.kind,
        message: errorMessage(error),
      });
    }
    durableEventSink?.(event);
  };
  const sessionAbort = new AbortController();
  const attached = attachReportObstacle(
    { tools: params.tools, executors: { ...params.executors } },
    auditContext
      ? {
          ...auditContext,
          sessionRole: params.role,
          ...(params.specialistId ? { specialistId: params.specialistId } : {}),
          provider: primary.provider,
          model: primary.model,
        }
      : null,
  );
  const createSession = params.createSession ?? (await import("./piSession.ts")).createPiSession;
  const session = await createSession({
    role: params.role,
    traceWorkItemId: params.sessionContext?.workItemId,
    ...(params.sessionContext ? { installationId: params.sessionContext.installationId } : {}),
    traceRole: params.traceRole,
    ...(params.specialistId ? { specialistId: params.specialistId } : {}),
    primary,
    thinkingPolicy: thinkingPolicyFromCeiling(params.cfg.models.thinkingCeiling),
    compactionPolicy: compactionPolicyForRole(params.role),
    promptCachePolicy: DEFAULT_PROMPT_CACHE_POLICY,
    toolPolicy: DEFAULT_TOOL_POLICY,
    systemPrompt: params.systemPrompt,
    eventSink,
    cfg: params.cfg,
    tools: attached.tools,
    executors: attached.executors,
    refreshBeforeTool: params.refreshBeforeTool,
    hostSignal: combineAbortSignals([params.hostSignal, sessionAbort.signal]),
  });
  const originalAbort = session.abort.bind(session);
  return {
    ...session,
    abort: async () => {
      sessionAbort.abort();
      await originalAbort();
    },
  };
}

export function assistantFromText(cfg: Config, text: string, provider: string): AssistantMessage {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: cfg.models.api,
    provider: provider || cfg.models.provider,
    model: cfg.models.model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

export type SubmitOnlySend = (
  session: PiSession,
  prompt: string,
  opts: { readonly maxToolRounds: number },
) => Promise<AgentRunnerTurn>;

const defaultSubmitOnlySend: SubmitOnlySend = (activeSession, activePrompt, opts) => {
  const phase = activeSession.role === "orchestrator" ? "synthesis" : activeSession.role;
  return activeSession.send(activePrompt, {
    phase,
    checkpointId: `${activeSession.role}:${phase}`,
    maxToolRounds: opts.maxToolRounds,
  });
};

export async function runSubmitOnlyRound(
  session: PiSession,
  prompt: string,
  send: SubmitOnlySend = defaultSubmitOnlySend,
  maxToolRounds: number = SUBMIT_ONLY_MAX_TOOL_ROUNDS,
): Promise<string> {
  return (await send(session, prompt, { maxToolRounds })).text;
}

export async function runValidationRepairLoop(params: {
  readonly rounds: number;
  readonly shouldContinue: () => boolean;
  readonly getValidationError: () => string | null | undefined;
  readonly clearValidationError: () => void;
  readonly restoreValidationError?: (error: string) => void;
  readonly repair: (validationError: string) => Promise<void>;
  readonly role?: AgentSessionRole;
  readonly phase?: string;
}) {
  let attemptedRounds = 0;
  for (let repair = 0; repair < params.rounds && params.shouldContinue(); repair++) {
    const validationError = params.getValidationError();
    if (!validationError) break;
    attemptedRounds = repair + 1;
    logInfo("validation_repair_round_started", {
      round: attemptedRounds,
      maxRounds: params.rounds,
      ...(params.role ? { role: params.role } : {}),
      ...(params.phase ? { phase: params.phase } : {}),
      errorCode: "validation_failed",
      reason: validationError.slice(0, 160),
    });
    params.clearValidationError();
    await params.repair(validationError);
    if (params.shouldContinue() && !params.getValidationError()) {
      params.restoreValidationError?.(validationError);
    }
  }
  const remainingError = params.getValidationError();
  if (
    attemptedRounds >= params.rounds &&
    params.rounds > 0 &&
    params.shouldContinue() &&
    remainingError
  ) {
    logWarn("validation_repair_exhausted", {
      rounds: attemptedRounds,
      maxRounds: params.rounds,
      ...(params.role ? { role: params.role } : {}),
      ...(params.phase ? { phase: params.phase } : {}),
      errorCode: "validation_failed",
      reason: remainingError.slice(0, 160),
    });
  }
}

export type SubmitSpec<P> = {
  readonly state: { lastValidationError: string | null; payload?: P | null };
  readonly shouldContinue: () => boolean;
  readonly userContent: string;
  readonly investigation: PiSessionSendOptions;
  readonly finalize: PiSessionSendOptions;
  readonly nudge: string;
  readonly nudgeRounds: number;
  readonly repairRounds: number;
  readonly repairPrompt: (validationError: string) => string;
  readonly preserveTextOnNudgeError?: boolean;
};

export async function runFeatureAgent<P>(
  spec: SubmitSpec<P>,
  rt: {
    readonly session: Parameters<typeof createFeaturePiSession>[0];
    readonly createSession?: typeof createFeaturePiSession;
  },
): Promise<{ readonly lastText: string; readonly lastEnd?: TurnEnd }> {
  const session = await (rt.createSession ?? createFeaturePiSession)(rt.session);
  let lastText = "";
  let lastEnd: TurnEnd | undefined;
  const track = (turn: AgentRunnerTurn) => {
    lastEnd = turn.end;
    return turn;
  };
  const repair = () =>
    runValidationRepairLoop({
      rounds: spec.repairRounds,
      shouldContinue: spec.shouldContinue,
      getValidationError: () => spec.state.lastValidationError,
      clearValidationError: () => {
        spec.state.lastValidationError = null;
      },
      restoreValidationError: (error) => {
        spec.state.lastValidationError = error;
      },
      repair: async (error) => {
        lastText = track(
          await session.send(spec.repairPrompt(error), {
            ...spec.finalize,
            traceValidationRepair: true,
          }),
        ).text;
      },
      role: rt.session.role,
      phase: spec.finalize.phase,
    });
  try {
    if (spec.shouldContinue()) {
      lastText = track(await session.send(spec.userContent, spec.investigation)).text;
    }
    for (let nudge = 0; nudge < spec.nudgeRounds && spec.shouldContinue(); nudge++) {
      const text = track(await session.send(spec.nudge, spec.finalize)).text;
      if (!spec.preserveTextOnNudgeError || !spec.state.lastValidationError) lastText = text;
      await repair();
    }
    if (spec.shouldContinue()) await repair();
    return lastEnd === undefined ? { lastText } : { lastText, lastEnd };
  } finally {
    await session.dispose();
  }
}

export async function openRunRateLimitCircuit(params: {
  readonly pool: Pool | undefined;
  readonly installationId: number;
  readonly type: "ask" | "review";
  readonly workItemId?: string;
  readonly onOpened?: (kind: RateLimitFailureClass) => void;
}): Promise<RateLimitCircuit> {
  const { pool, installationId, type } = params;
  const logIdentity = {
    installationId,
    type,
    ...(params.workItemId != null ? { workItemId: params.workItemId } : {}),
  };
  const circuit = createRateLimitCircuit({
    installationId,
    onOpened: (kind) => {
      params.onOpened?.(kind);
      openSharedRateLimitCircuitBestEffort(pool, { installationId, lastErrorKind: kind });
    },
  });
  if (pool == null || installationId <= 0) return circuit;
  try {
    const shared = await getSharedRateLimitCircuit(pool, installationId);
    if (shared != null && shared.openUntil.getTime() > Date.now()) {
      circuit.hydrateOpenFromShared(
        shared.lastErrorKind === "secondary" ? "secondary" : "primary",
        shared.openUntil,
      );
      logInfo("github_shared_rate_limit_circuit_honored", logIdentity);
    }
  } catch (error) {
    logWarn("github_shared_rate_limit_circuit_read_failed", {
      ...logIdentity,
      message: errorMessage(error),
    });
  }
  return circuit;
}
