import { randomUUID } from "node:crypto";
import {
  runAgentLoop,
  runAgentLoopContinue,
  type AgentContext,
  type AgentEvent,
  type AgentLoopConfig,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  type BeforeToolCallResult,
  type FinishTurn,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import {
  contentText,
  getSupportedThinkingLevels,
  isContextOverflow,
  isRetryableAssistantError,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type Tool as PiTool,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { cleanupSessionResources } from "@earendil-works/pi-ai/session-resources";
import {
  AppError,
  errorCode,
  errorMessage,
  isAppError,
  type AppErrorCode,
} from "../../errors/appError.ts";
import { classifyFailure, classifiedFailureLogFields } from "../../errors/classifiedFailure.ts";
import { logInfo, logWarn } from "../../evlog.ts";
import { SPECIALIST_REPEATED_EXECUTE_NUDGE } from "../../prompts/shared.ts";
import {
  assertPhaseToolAllowed,
  ORCHESTRATOR_PHASE_TOOLS,
  type OrchestratorPhaseTool,
} from "../../review/orchestrator/orchestratorTypes.ts";
import {
  isToolFeedbackError,
  recordPromptCacheBreak,
  recordReviewMetric,
} from "../../review/run/reviewRunMetrics.ts";
import {
  SESSION_TURN_RETRY_BASE_DELAY_MS,
  SESSION_TURN_RETRY_MAX,
  TIMEOUT_WARN_RATIO,
} from "../../settings/index.ts";
import { isRecord } from "../../util/typeGuards.ts";
import {
  classifyHttpStatusErrorKind,
  classifyProviderFailure,
  combineAbortSignals,
  createProviderAppError,
  exactUsageFromProviderUsage,
  mergeExactUsage,
  promptMetadataFromText,
  providerErrorHttpStatus,
  type AgentRunnerToolExecutor,
  type TurnEnd,
} from "../providers.ts";
import { createSanitizedEventSink } from "./agentEvents.ts";
import { createCodemodeAgentTool } from "./codemode.ts";
import { createSessionCompaction, dropTrailingErrorAssistant } from "./compaction.ts";
import { createSessionModels } from "./modelsCatalog.ts";
import {
  cacheIdentityFromAssignment,
  sessionCacheIdFromIdentity,
  sessionRecordsPromptCacheBreak,
  specialistSharedCacheId,
  systemPromptStartsWithSpecialistPrefix,
} from "./promptCachePolicy.ts";
import {
  createSessionStreamFn,
  isRetryableHttpStatus,
  providerStreamFailureMeta,
  toolCallArgumentFailure,
  type ProviderRetryEvent,
} from "./sessionStream.ts";
import { createSessionTrace } from "./sessionTrace.ts";
import {
  ORCHESTRATOR_SESSION_PHASES,
  resolveThinkingLevel,
  toolExecutionMode,
  type AgentSessionRole,
  type PiSession,
  type PiSessionCreateParams,
  type PiSessionSendOptions,
} from "./types.ts";

export {
  DEFAULT_THINKING_POLICY,
  DEFAULT_TOOL_POLICY,
  compactionPolicyForRole,
  type PiSession,
  type PiSessionCreateParams,
} from "./types.ts";
export {
  DEFAULT_PROMPT_CACHE_POLICY,
  SESSION_CACHE_ID_MAX_LENGTH,
  cacheIdentityFromAssignment,
  sessionCacheIdFromIdentity,
  specialistSharedCacheId,
  type AgentSessionCacheIdentity,
  type PromptCachePolicy,
  type PromptCacheRetention,
} from "./promptCachePolicy.ts";

const TERMINAL_SUBMIT_TOOLS: ReadonlySet<string> = new Set([
  "submit_findings_report",
  "submit_specialist_brief",
  "publish_summary",
  "submitDescription",
  "submitVerification",
]);

const SPECIALIST_REPEAT_NUDGE_AT = 3;
const SPECIALIST_REPEAT_STOP_AT = 6;

type RepeatToolEvent = {
  readonly kind: "nudge" | "stop" | "warning";
  readonly tool: string;
  readonly repeatCount: number;
  readonly threshold: number;
  readonly stopThreshold?: number;
};

function safeToolArgsKey(args: unknown): string {
  try {
    return JSON.stringify(args);
  } catch {
    return "[unserializable]";
  }
}

type RepeatToolStreak = {
  readonly result: string;
  readonly count: number;
  readonly nudged: boolean;
  readonly warned: boolean;
};

type RepeatToolSnapshot = {
  readonly streaks: ReadonlyMap<string, RepeatToolStreak>;
  readonly pendingKeys: readonly string[];
};

function createRepeatToolGuard(
  opts: {
    readonly enforce: boolean;
    readonly onEvent: (event: RepeatToolEvent) => void;
  },
  initial?: RepeatToolSnapshot,
) {
  const streaks = new Map<string, RepeatToolStreak>(initial?.streaks);
  let pendingKeys: string[] = initial ? [...initial.pendingKeys] : [];

  return {
    observe(
      refused: boolean,
      calls: readonly { readonly id: string; readonly name: string; readonly arguments: unknown }[],
      results: readonly { readonly toolCallId: string; readonly text: string }[],
    ): "stop" | "continue" {
      if (refused) {
        pendingKeys = [];
        return "continue";
      }
      const textById = new Map(results.map((r) => [r.toolCallId, r.text]));
      const nudgeKeys: string[] = [];
      let stop = false;
      for (const call of calls) {
        const result = textById.get(call.id);
        if (result === undefined) continue;
        const key = `${call.name}\0${safeToolArgsKey(call.arguments)}`;
        const prior = streaks.get(key);
        const sameStreak = prior != null && prior.result === result;
        const count = sameStreak ? prior.count + 1 : 1;
        const nudged = sameStreak && prior.nudged;
        const warned = sameStreak && prior.warned;
        let nextWarned = warned;
        if (opts.enforce) {
          if (!nudged && count >= SPECIALIST_REPEAT_NUDGE_AT && count < SPECIALIST_REPEAT_STOP_AT) {
            nudgeKeys.push(key);
            if (!warned) {
              nextWarned = true;
              opts.onEvent({
                kind: "nudge",
                tool: call.name,
                repeatCount: count,
                threshold: SPECIALIST_REPEAT_NUDGE_AT,
                stopThreshold: SPECIALIST_REPEAT_STOP_AT,
              });
            }
          }
          if (count >= SPECIALIST_REPEAT_STOP_AT) {
            stop = true;
            opts.onEvent({
              kind: "stop",
              tool: call.name,
              repeatCount: count,
              threshold: SPECIALIST_REPEAT_STOP_AT,
            });
          }
        } else if (!warned && count >= SPECIALIST_REPEAT_NUDGE_AT) {
          nextWarned = true;
          opts.onEvent({
            kind: "warning",
            tool: call.name,
            repeatCount: count,
            threshold: SPECIALIST_REPEAT_NUDGE_AT,
          });
        }
        streaks.set(key, { result, count, nudged, warned: nextWarned });
      }
      pendingKeys = opts.enforce && !stop ? nudgeKeys : [];
      return opts.enforce && stop ? "stop" : "continue";
    },
    takeNudges(): readonly string[] {
      if (!opts.enforce) return [];
      const keys = pendingKeys;
      pendingKeys = [];
      for (const key of keys) {
        const streak = streaks.get(key);
        if (streak) streaks.set(key, { ...streak, nudged: true });
      }
      return keys.length > 0 ? [SPECIALIST_REPEATED_EXECUTE_NUDGE] : [];
    },
    snapshot(): RepeatToolSnapshot {
      return {
        streaks: new Map(streaks),
        pendingKeys: [...pendingKeys],
      };
    },
  };
}

function toolResultToText(result: unknown): string {
  if (result === undefined) return "";
  return typeof result === "string" ? result : JSON.stringify(result);
}

function asToolArgs(args: unknown): Record<string, unknown> {
  return isRecord(args) ? args : {};
}

function parseStringifiedJsonForSchema(
  schema: unknown,
  value: unknown,
): { readonly value: unknown; readonly repair?: string } {
  if (typeof value !== "string" || !isRecord(schema)) return { value };
  if (schema.type !== "array" && schema.type !== "object") return { value };
  try {
    const parsed: unknown = JSON.parse(value);
    if (schema.type === "array" && Array.isArray(parsed)) {
      return { value: parsed, repair: "stringified_json_array" };
    }
    if (schema.type === "object" && isRecord(parsed)) {
      return { value: parsed, repair: "stringified_json_object" };
    }
  } catch {}
  return { value };
}

function prepareToolArgs(
  toolName: string,
  parameters: unknown,
  args: unknown,
): Record<string, unknown> {
  const record = asToolArgs(args);
  if (!isRecord(parameters) || !isRecord(parameters.properties)) return record;
  let repaired: Record<string, unknown> | undefined;
  const repairs: string[] = [];
  for (const [name, schema] of Object.entries(parameters.properties)) {
    if (!Object.hasOwn(record, name)) continue;
    const value = record[name];
    const parsed = parseStringifiedJsonForSchema(schema, value);
    if (parsed.repair === undefined) continue;
    repaired ??= { ...record };
    repaired[name] = parsed.value;
    repairs.push(parsed.repair);
  }
  if (repaired === undefined) return record;
  logInfo("tool_input_repaired", { tool: toolName, repairs });
  safeRecordMetric({ kind: "tool_input_repaired", tool: toolName, repairs });
  return repaired;
}

function safeRecordMetric(event: Parameters<typeof recordReviewMetric>[0]) {
  try {
    recordReviewMetric(event);
  } catch (error) {
    logWarn("review_metric_record_failed", {
      metricKind: event.kind,
      message: errorMessage(error),
    });
  }
}

export function toCoreTools(
  tools: readonly PiTool[],
  executors: Record<string, AgentRunnerToolExecutor>,
  hostSignal: AbortSignal | undefined,
  refreshBeforeTool?: (toolName: string) => Promise<void>,
): AgentTool[] {
  return tools.map((tool) => {
    const executor = executors[tool.name];
    const executionMode = toolExecutionMode(tool.name);
    return {
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      prepareArguments: (args) => prepareToolArgs(tool.name, tool.parameters, args),
      ...(executionMode ? { executionMode } : {}),
      execute: async (toolCallId, params, loopSignal) => {
        const startedAt = Date.now();
        if (!executor) {
          safeRecordMetric({
            kind: "tool_call",
            name: tool.name,
            ok: false,
            durationMs: Date.now() - startedAt,
            errorMessage: `No executor registered for tool ${tool.name}`,
          });
          throw new AppError({
            domain: "provider",
            kind: "missing_tool_executor",
            message: `No executor registered for tool ${tool.name}`,
            context: { toolName: tool.name },
          });
        }
        try {
          if (refreshBeforeTool) await refreshBeforeTool(tool.name);
          const result = await executor(asToolArgs(params), {
            signal: combineAbortSignals([loopSignal, hostSignal]),
            toolCallId,
          });
          if (
            TERMINAL_SUBMIT_TOOLS.has(tool.name) &&
            isRecord(result) &&
            (result.accepted === false || result.ok === false) &&
            typeof result.error === "string"
          ) {
            throw new AppError({
              domain: "tool",
              kind: "submit_rejected",
              message: toolResultToText(result),
              context: { toolName: tool.name },
            });
          }
          const text = toolResultToText(result);
          safeRecordMetric({
            kind: "tool_call",
            name: tool.name,
            ok: true,
            durationMs: Date.now() - startedAt,
            resultBytes: Buffer.byteLength(text, "utf8"),
            resultCharacters: text.length,
          });
          const accepted =
            TERMINAL_SUBMIT_TOOLS.has(tool.name) &&
            isRecord(result) &&
            (result.accepted === true || result.ok === true);
          const payload: AgentToolResult<unknown> = {
            content: [{ type: "text", text }],
            details: result && typeof result === "object" ? result : {},
            ...(accepted ? { terminate: true } : {}),
          };
          return payload;
        } catch (error) {
          safeRecordMetric({
            kind: "tool_call",
            name: tool.name,
            ok: false,
            ...(isToolFeedbackError(error) ? { feedback: true } : {}),
            durationMs: Date.now() - startedAt,
            errorMessage: errorMessage(error),
            error,
          });
          throw error;
        }
      },
    };
  });
}

type SendActivityMeta = {
  readonly role: AgentSessionRole;
  readonly phase: string;
  readonly provider: string;
  readonly model: string;
  readonly checkpointId: string;
};

function createSendActivity(
  timeoutMs: number,
  sendAbort: AbortController,
  wallClockTimeoutMs?: number,
  meta?: SendActivityMeta,
) {
  const idleEnabled = typeof timeoutMs === "number" && timeoutMs > 0;
  const wallEnabled = typeof wallClockTimeoutMs === "number" && wallClockTimeoutMs > 0;
  const enabled = idleEnabled || wallEnabled;
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const wallTimers: Array<ReturnType<typeof setTimeout>> = [];
  const warnTimers: Array<ReturnType<typeof setTimeout>> = [];
  let rejectOnTimeout: ((error: Error) => void) | undefined;
  let lastActivityAt = Date.now();
  const startedAt = Date.now();
  let rejectedKind: "idle" | "wall" | null = null;
  let wallWarned = false;
  let idleWarned = false;
  const markActivity = () => {
    lastActivityAt = Date.now();
  };
  const timeoutError = () =>
    rejectedKind === "wall"
      ? new AppError({
          domain: "pi",
          kind: "prompt_wall_clock_timeout",
          message: `Provider prompt wall-clock timeout: exceeded ${wallClockTimeoutMs}ms`,
        })
      : new AppError({
          domain: "pi",
          kind: "prompt_idle_timeout",
          message: `Provider prompt timeout: no activity for ${timeoutMs}ms`,
        });
  const clearWarnTimer = (timer: ReturnType<typeof setTimeout> | undefined) => {
    if (timer === undefined) return;
    clearTimeout(timer);
    const index = warnTimers.indexOf(timer);
    if (index >= 0) warnTimers.splice(index, 1);
  };
  return {
    markActivity,
    get rejected() {
      return rejectedKind !== null;
    },
    assertNotTimedOut() {
      if (rejectedKind !== null) throw timeoutError();
    },
    async run(work: Promise<void>) {
      void work.catch(() => undefined);
      if (!enabled) {
        await work;
        return;
      }
      let interval: ReturnType<typeof setInterval> | undefined;
      let wallTimer: ReturnType<typeof setTimeout> | undefined;
      let wallWarnTimer: ReturnType<typeof setTimeout> | undefined;
      let idleWarnTimer: ReturnType<typeof setTimeout> | undefined;
      const scheduleIdleWarn = () => {
        if (!idleEnabled || idleWarned || rejectedKind !== null) return;
        const warnAt = Math.max(1, Math.floor(timeoutMs * TIMEOUT_WARN_RATIO));
        const delayMs = Math.max(0, warnAt - (Date.now() - lastActivityAt));
        clearWarnTimer(idleWarnTimer);
        idleWarnTimer = setTimeout(() => {
          clearWarnTimer(idleWarnTimer);
          idleWarnTimer = undefined;
          if (rejectedKind !== null || idleWarned) return;
          const idleElapsed = Date.now() - lastActivityAt;
          if (idleElapsed >= warnAt) {
            idleWarned = true;
            logWarn("pi_session_timeout_approaching", {
              kind: "idle",
              elapsedMs: idleElapsed,
              timeoutMs,
              remainingMs: Math.max(0, timeoutMs - idleElapsed),
              ...meta,
            });
            return;
          }
          scheduleIdleWarn();
        }, delayMs);
        warnTimers.push(idleWarnTimer);
      };
      const watchdog = new Promise<never>((_, reject) => {
        rejectOnTimeout = reject;
        markActivity();
        if (wallEnabled) {
          const remainingWallMs = Math.max(0, wallClockTimeoutMs - (Date.now() - startedAt));
          if (!wallWarned) {
            const wallWarnAt = Math.max(1, Math.floor(wallClockTimeoutMs * TIMEOUT_WARN_RATIO));
            const wallWarnDelayMs = Math.max(0, wallWarnAt - (Date.now() - startedAt));
            wallWarnTimer = setTimeout(() => {
              clearWarnTimer(wallWarnTimer);
              wallWarnTimer = undefined;
              if (rejectedKind !== null || wallWarned) return;
              wallWarned = true;
              const elapsedMs = Date.now() - startedAt;
              logWarn("pi_session_timeout_approaching", {
                kind: "wall_clock",
                elapsedMs,
                timeoutMs: wallClockTimeoutMs,
                remainingMs: Math.max(0, wallClockTimeoutMs - elapsedMs),
                ...meta,
              });
            }, wallWarnDelayMs);
            warnTimers.push(wallWarnTimer);
          }
          wallTimer = setTimeout(() => {
            if (rejectedKind === null) {
              rejectedKind = "wall";
              sendAbort.abort();
              rejectOnTimeout?.(timeoutError());
            }
          }, remainingWallMs);
          wallTimers.push(wallTimer);
        }
        if (idleEnabled) {
          scheduleIdleWarn();
          interval = setInterval(
            () => {
              if (Date.now() - lastActivityAt >= timeoutMs && rejectedKind === null) {
                rejectedKind = "idle";
                sendAbort.abort();
                rejectOnTimeout?.(timeoutError());
              }
            },
            Math.max(1, Math.min(timeoutMs, 1000)),
          );
          timers.push(interval);
        }
      });
      try {
        await Promise.race([work, watchdog]);
      } finally {
        clearWarnTimer(wallWarnTimer);
        clearWarnTimer(idleWarnTimer);
        if (interval !== undefined) {
          clearInterval(interval);
          const index = timers.indexOf(interval);
          if (index >= 0) timers.splice(index, 1);
        }
        if (wallTimer !== undefined) {
          clearTimeout(wallTimer);
          const index = wallTimers.indexOf(wallTimer);
          if (index >= 0) wallTimers.splice(index, 1);
        }
      }
    },
    dispose() {
      for (const timer of timers) clearInterval(timer);
      timers.length = 0;
      for (const timer of wallTimers) clearTimeout(timer);
      wallTimers.length = 0;
      for (const timer of warnTimers) clearTimeout(timer);
      warnTimers.length = 0;
    },
  };
}

function sleepForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type BudgetToolResult = Pick<ToolResultMessage, "toolName" | "isError">;

export function createTurnToolBudget(
  opts: Pick<
    PiSessionSendOptions,
    "maxToolRounds" | "reservedTerminalTool" | "reservedTerminalAttempts"
  >,
) {
  const reserved = opts.reservedTerminalTool;
  const maxReservedAttempts = Math.max(1, opts.reservedTerminalAttempts ?? 2);
  let investigationTurns = 0;
  let reservedSuccesses = 0;
  let reservedAttempts = 0;
  let stopped = false;
  const terminalOnly = () =>
    reserved != null && opts.maxToolRounds != null && investigationTurns >= opts.maxToolRounds;
  const hasReserved = (results: readonly BudgetToolResult[]) =>
    reserved != null && results.some((r) => r.toolName === reserved);
  const succeededReserved = (results: readonly BudgetToolResult[]) =>
    reserved != null && results.some((r) => r.toolName === reserved && !r.isError);
  const awaitingReserved = () => terminalOnly() && reservedSuccesses === 0;

  const finishTurn: FinishTurn = ({ toolResults }) => {
    if (opts.maxToolRounds == null || toolResults.length === 0) return undefined;
    if (succeededReserved(toolResults)) return { action: "end" };
    if (hasReserved(toolResults) || awaitingReserved()) {
      return reservedSuccesses > 0 || reservedAttempts + 1 >= maxReservedAttempts
        ? { action: "end" }
        : undefined;
    }
    if (stopped || investigationTurns + 1 >= opts.maxToolRounds) {
      return reserved != null && reservedSuccesses === 0 ? undefined : { action: "end" };
    }
    return undefined;
  };

  function beforeToolCall(toolName: string): BeforeToolCallResult | undefined {
    if (opts.maxToolRounds == null || reserved == null) return undefined;
    if (toolName === reserved) {
      if (reservedSuccesses > 0) {
        return { block: true, reason: `Reserved terminal ${reserved} already used this turn.` };
      }
      if (reservedAttempts >= maxReservedAttempts) {
        return { block: true, reason: `Reserved terminal ${reserved} attempt budget exhausted.` };
      }
      return undefined;
    }
    if (terminalOnly()) {
      return { block: true, reason: `Tool budget exhausted: only ${reserved} is allowed.` };
    }
    return undefined;
  }

  function observeTurn(toolResults: readonly BudgetToolResult[]) {
    if (toolResults.length === 0) return;
    if (succeededReserved(toolResults)) {
      reservedAttempts += 1;
      reservedSuccesses += 1;
      if (toolResults.some((r) => r.toolName !== reserved)) investigationTurns += 1;
    } else if (hasReserved(toolResults) || awaitingReserved()) {
      reservedAttempts += 1;
      if (toolResults.some((r) => r.toolName !== reserved)) investigationTurns += 1;
      if (
        opts.maxToolRounds != null &&
        (reservedSuccesses > 0 || reservedAttempts >= maxReservedAttempts)
      ) {
        stopped = true;
      }
    } else {
      investigationTurns += 1;
      if (
        opts.maxToolRounds != null &&
        investigationTurns >= opts.maxToolRounds &&
        (reserved == null || reservedSuccesses > 0)
      ) {
        stopped = true;
      }
    }
  }

  return {
    finishTurn,
    beforeToolCall,
    observeTurn,
    get terminalOnly() {
      return terminalOnly();
    },
    get stopped() {
      return stopped;
    },
  };
}

function isProviderRefusal(message: AssistantMessage | undefined): boolean {
  return message?.rawStopReason === "refusal";
}

function lastAssistant(messages: readonly AgentMessage[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === "assistant") return message;
  }
  return undefined;
}

function absorbProducedMessages(
  target: AgentMessage[],
  produced: readonly AgentMessage[],
  userMessage: AgentMessage,
  newContentStart: number,
) {
  const insertAt = Math.min(Math.max(newContentStart, 0), target.length);
  if (produced.length > 0) target.splice(insertAt, target.length - insertAt, ...produced);
  const userIndex = target.indexOf(userMessage);
  if (userIndex === -1) {
    target.splice(insertAt, 0, userMessage);
  } else if (userIndex > insertAt) {
    target.splice(userIndex, 1);
    target.splice(Math.min(insertAt, target.length), 0, userMessage);
  }
}

function extractRetryableStatusFromText(message: string): number | undefined {
  for (const match of message.matchAll(/\b([45]\d{2})\b/g)) {
    const status = Number(match[1]);
    if (isRetryableHttpStatus(status)) return status;
  }
  return undefined;
}

function assistantProviderFailure(assistant: AssistantMessage, model: Model<Api>) {
  const meta = providerStreamFailureMeta(assistant);
  const message =
    (meta?.abortedByTerminalHttp ? meta.bodyMessage : undefined) ||
    assistant.errorMessage?.trim() ||
    meta?.bodyMessage ||
    (meta?.httpStatus !== undefined
      ? `HTTP ${meta.httpStatus}`
      : assistant.stopReason === "aborted"
        ? "Provider aborted the response stream"
        : "Provider request failed");
  return {
    meta,
    message,
    classified: classifyProviderFailure({
      httpStatus: meta?.httpStatus,
      providerErrorCode: meta?.providerErrorCode,
      providerErrorType: meta?.providerErrorType,
      message,
      provider: model.provider,
      model: model.id,
    }),
  };
}

function toProviderAppError(assistant: AssistantMessage, model: Model<Api>): AppError {
  const argumentFailure = toolCallArgumentFailure(assistant);
  if (argumentFailure) return argumentFailure;
  const { meta, message } = assistantProviderFailure(assistant, model);
  return createProviderAppError({
    httpStatus: meta?.httpStatus,
    providerErrorCode: meta?.providerErrorCode,
    providerErrorType: meta?.providerErrorType,
    message,
    provider: model.provider,
    model: model.id,
  });
}

async function runSessionTurn(
  prompt: string,
  rt: {
    readonly context: AgentContext;
    readonly config: AgentLoopConfig;
    readonly streamFn: StreamFn;
    readonly signal: AbortSignal;
    readonly handleEvent: (event: AgentEvent) => void;
    readonly activity: ReturnType<typeof createSendActivity>;
    readonly compaction: ReturnType<typeof createSessionCompaction>;
    readonly shouldContinue: () => boolean;
    readonly isActive: () => boolean;
    readonly consumeWindowCompactedMessages: () => AgentMessage[] | undefined;
    readonly onRetry: (event: ProviderRetryEvent) => void;
  },
): Promise<{ loopError: unknown }> {
  const messages = rt.context.messages;
  const transcriptStart = messages.length;
  const userMessage: AgentMessage = { role: "user", content: prompt, timestamp: Date.now() };
  const syncWorkingTranscript = (produced: readonly AgentMessage[], start: number) => {
    if (!rt.isActive()) return;
    const compactedMessages = rt.consumeWindowCompactedMessages();
    if (compactedMessages !== undefined) {
      messages.splice(0, messages.length, ...compactedMessages);
      return;
    }
    absorbProducedMessages(messages, produced, userMessage, start);
  };
  const continueLoop = async () => {
    const start = messages.length;
    const produced = await runAgentLoopContinue(
      rt.context,
      rt.config,
      rt.handleEvent,
      rt.signal,
      rt.streamFn,
    );
    syncWorkingTranscript(produced, start);
  };
  let loopError: unknown;
  let turnRetries = 0;
  try {
    await rt.activity.run(
      (async () => {
        const produced = await runAgentLoop(
          [userMessage],
          rt.context,
          rt.config,
          rt.handleEvent,
          rt.signal,
          rt.streamFn,
        );
        syncWorkingTranscript(produced, transcriptStart);
      })(),
    );
  } catch (error) {
    loopError = error;
  }
  while (rt.shouldContinue()) {
    const assistant = lastAssistant(messages);
    if (!assistant || assistant.stopReason !== "error" || isProviderRefusal(assistant)) break;
    const argumentFailure = toolCallArgumentFailure(assistant);
    const providerFailure =
      argumentFailure === undefined
        ? assistantProviderFailure(assistant, rt.config.model)
        : undefined;
    if (
      providerFailure !== undefined &&
      (providerFailure.classified.appErrorKind === "billing_exhausted" ||
        providerFailure.classified.appErrorKind === "auth_failed")
    ) {
      break;
    }
    if (!argumentFailure && isContextOverflow(assistant, rt.config.model.contextWindow)) {
      if (!(await rt.compaction.recoverOverflow(messages))) break;
      try {
        await rt.activity.run(continueLoop());
        loopError = undefined;
      } catch (error) {
        loopError = error;
        break;
      }
      continue;
    }
    if (
      (argumentFailure === undefined && !isRetryableAssistantError(assistant)) ||
      turnRetries >= SESSION_TURN_RETRY_MAX
    ) {
      break;
    }
    dropTrailingErrorAssistant(messages);
    turnRetries += 1;
    const delayMs = SESSION_TURN_RETRY_BASE_DELAY_MS * 2 ** (turnRetries - 1);
    const httpStatus =
      providerFailure?.classified.httpStatus ??
      extractRetryableStatusFromText(assistant.errorMessage ?? "");
    const errorKind =
      providerFailure !== undefined && providerFailure.classified.errorKind !== "unknown"
        ? providerFailure.classified.errorKind
        : httpStatus !== undefined
          ? classifyHttpStatusErrorKind(httpStatus)
          : "provider_error";
    rt.onRetry({
      attempt: turnRetries,
      errorKind,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      delayMs,
      backoffMs: delayMs,
      reason: errorKind,
    });
    try {
      await sleepForRetry(delayMs, rt.signal);
      await rt.activity.run(continueLoop());
      loopError = undefined;
    } catch (error) {
      loopError = error;
      break;
    }
  }
  return { loopError };
}

function isOrchestratorPhaseTool(name: string): name is OrchestratorPhaseTool {
  return (ORCHESTRATOR_PHASE_TOOLS as readonly string[]).includes(name);
}

const LLM_MESSAGE_ROLES: ReadonlySet<string> = new Set([
  "system",
  "user",
  "assistant",
  "toolResult",
]);

function convertToLlm(messages: AgentMessage[]): Message[] {
  return messages.filter((m): m is Message => LLM_MESSAGE_ROLES.has(m.role));
}

function usagePayload(u: ReturnType<typeof exactUsageFromProviderUsage>) {
  return u != null
    ? {
        ...(u.inputTokens != null ? { inputTokens: u.inputTokens } : {}),
        ...(u.outputTokens != null ? { outputTokens: u.outputTokens } : {}),
        ...(u.cacheReadTokens != null ? { cacheReadTokens: u.cacheReadTokens } : {}),
        ...(u.cacheWriteTokens != null ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
        ...(u.cacheWrite1hTokens != null ? { cacheWrite1hTokens: u.cacheWrite1hTokens } : {}),
        ...(u.totalTokens != null ? { totalTokens: u.totalTokens } : {}),
      }
    : {};
}

const activeSessionCacheIds = new Map<string, number>();

function retainSessionCacheId(sessionCacheId: string): void {
  activeSessionCacheIds.set(sessionCacheId, (activeSessionCacheIds.get(sessionCacheId) ?? 0) + 1);
}

function releaseSessionCacheId(sessionCacheId: string): void {
  const remaining = (activeSessionCacheIds.get(sessionCacheId) ?? 1) - 1;
  if (remaining > 0) {
    activeSessionCacheIds.set(sessionCacheId, remaining);
    return;
  }
  activeSessionCacheIds.delete(sessionCacheId);
  try {
    cleanupSessionResources(sessionCacheId);
  } catch (error) {
    logWarn("pi_session_cache_cleanup_failed", {
      sessionCacheId,
      message: errorMessage(error),
    });
  }
}

export async function createPiSession(params: PiSessionCreateParams): Promise<PiSession> {
  const sessionId = randomUUID();
  let traceSpanId: string | undefined;
  const emitForGeneration = (generationId?: string) =>
    createSanitizedEventSink((event) => {
      try {
        params.eventSink({
          ...event,
          sessionId,
          ...(traceSpanId ? { traceSpanId } : {}),
          ...(generationId != null ? { generationId } : {}),
          ...(params.specialistId != null ? { specialistId: params.specialistId } : {}),
        });
      } catch (error) {
        logWarn("pi_session_event_sink_failed", {
          role: params.role,
          eventKind: event.kind,
          message: errorMessage(error),
        });
      }
    });
  const emitSession = emitForGeneration();
  const sessionAbort = new AbortController();
  let committedMessages: AgentMessage[] = [
    { role: "system", content: params.systemPrompt, timestamp: Date.now() },
  ];
  const isSpecialist = params.role === "specialist";
  const cacheIdentity = cacheIdentityFromAssignment(
    params.role,
    params.primary,
    params.specialistId,
  );
  const sessionCacheId = systemPromptStartsWithSpecialistPrefix(params.systemPrompt)
    ? specialistSharedCacheId(cacheIdentity)
    : sessionCacheIdFromIdentity(cacheIdentity);

  const { models } = await createSessionModels(params.cfg);
  const model = models.getModel(params.primary.provider, params.primary.model);
  if (!model) {
    throw new AppError({
      domain: "provider",
      kind: "model_not_found",
      message: params.cfg.models.jsonPath
        ? `Model not found: ${params.primary.provider}/${params.primary.model} (models.json: ${params.cfg.models.jsonPath})`
        : `Model not found: ${params.primary.provider}/${params.primary.model}`,
      context: {
        piProvider: params.primary.provider,
        piModel: params.primary.model,
        ...(params.cfg.models.jsonPath ? { modelsJsonPath: params.cfg.models.jsonPath } : {}),
      },
    });
  }

  const repeatGuardOptions = {
    enforce: isSpecialist,
    onEvent: (event: RepeatToolEvent) => {
      const eventName =
        event.kind === "nudge"
          ? "agent_repeat_tool_call_nudge"
          : event.kind === "stop"
            ? "agent_repeat_tool_call_stop"
            : "agent_repeat_tool_call_warning";
      logWarn(eventName, {
        role: params.role,
        tool: event.tool,
        repeatCount: event.repeatCount,
        threshold: event.threshold,
        ...(event.stopThreshold !== undefined ? { stopThreshold: event.stopThreshold } : {}),
        enforced: isSpecialist,
        provider: model.provider,
        model: model.id,
      });
    },
  };
  let committedRepeatState: RepeatToolSnapshot =
    createRepeatToolGuard(repeatGuardOptions).snapshot();

  let activeRetryHandler: ((event: ProviderRetryEvent) => void) | undefined;
  const { streamFn, getAttempts } = createSessionStreamFn(models, {
    cacheRetention: params.promptCachePolicy.retention,
    sessionId: sessionCacheId,
    timeoutMs: params.cfg.provider.promptTimeoutMs,
    maxRetries: params.cfg.provider.retryMax,
    maxRetryDelayMs: params.cfg.provider.maxRetryDelayMs,
    onRetry: (event) => {
      activeRetryHandler?.(event);
    },
    ...(sessionRecordsPromptCacheBreak(params.role)
      ? {
          recordCacheBreak: (observed) => {
            recordPromptCacheBreak({
              section: observed.section,
              byte: observed.byte,
              session: params.role,
            });
          },
        }
      : {}),
  });
  retainSessionCacheId(sessionCacheId);
  const codemodeHandle = createCodemodeAgentTool({
    tools: params.tools,
    executors: params.executors,
    hostSignal: params.hostSignal,
    refreshBeforeTool: params.refreshBeforeTool,
    timeoutMs: params.cfg.provider.promptTimeoutMs,
    ...(params.installationId !== undefined
      ? { tenantKey: `installation:${params.installationId}` }
      : {}),
  });
  const traceTools = codemodeHandle ? [...params.tools, codemodeHandle.piTool] : params.tools;
  const trace = createSessionTrace(params, model, sessionId, getAttempts, traceTools);
  const tools = [
    ...toCoreTools(params.tools, params.executors, params.hostSignal, params.refreshBeforeTool),
    ...(codemodeHandle ? [codemodeHandle.agentTool] : []),
  ];

  let abortPromise: Promise<void> | undefined;
  const abort = (): Promise<void> => {
    abortPromise ??= (async () => {
      sessionAbort.abort();
      await codemodeHandle?.closeActive();
      emitSession({
        kind: "cancellation",
        role: params.role,
        provider: model.provider,
        model: model.id,
        reason: "abort",
      });
    })();
    return abortPromise;
  };
  let disposed = false;
  let sendInFlight = false;

  return {
    role: params.role,
    primary: params.primary,
    async send(prompt, opts) {
      if (disposed) {
        throw new AppError({
          domain: "runtime",
          kind: "session_disposed",
          message: "Agent runner session disposed",
        });
      }
      if (sendInFlight) {
        throw new AppError({
          domain: "runtime",
          kind: "session_send_in_progress",
          message: "Agent runner session already has a send in progress",
        });
      }
      if (abortPromise) {
        throw new AppError({
          domain: "agent",
          kind: "session_aborted",
          message: "Agent runner session aborted",
        });
      }
      sendInFlight = true;
      let sendSettled = false;
      traceSpanId = undefined;
      trace.beginSend(opts);
      const emit = emitForGeneration(randomUUID());
      const sendAbort = new AbortController();
      const loopSignal = combineAbortSignals([
        sessionAbort.signal,
        sendAbort.signal,
        params.hostSignal,
      ]);
      const phaseRef = { current: opts.phase };
      const turnFlags = { protocolInvalid: false, refused: false, repeatStopped: false };
      const isSessionAborted = () => abortPromise != null;
      const isDisposed = () => disposed;
      const budget = createTurnToolBudget(opts);
      const workingMessages = committedMessages.slice();
      const workingRepeatGuard = createRepeatToolGuard(repeatGuardOptions, committedRepeatState);
      let windowCompacted = false;
      let lastCompactedTurnMessages: AgentMessage[] | undefined;
      let finalText = "";
      let terminalProviderError: AppError | undefined;
      let aggregatedUsage: ReturnType<typeof exactUsageFromProviderUsage> | undefined;
      const activity = createSendActivity(
        opts.deadlineMs ?? params.cfg.provider.promptTimeoutMs,
        sendAbort,
        opts.wallClockTimeoutMs,
        {
          role: params.role,
          phase: opts.phase,
          provider: model.provider,
          model: model.id,
          checkpointId: opts.checkpointId,
        },
      );
      const isActive = () =>
        !sendSettled && !activity.rejected && !isDisposed() && !isSessionAborted();
      const emitRetryEvent = (event: ProviderRetryEvent) => {
        if (!isActive()) return;
        emit({
          kind: "retry",
          role: params.role,
          checkpointId: opts.checkpointId,
          provider: model.provider,
          model: model.id,
          attempt: event.attempt,
          reason: event.errorKind,
        });
      };
      activeRetryHandler = emitRetryEvent;
      const compaction = createSessionCompaction(params.compactionPolicy, {
        model,
        streamFn,
        signal: loopSignal,
        thinkingCeiling: params.thinkingPolicy.ceiling,
        isActive,
        onCompactionProgress: () => {
          activity.markActivity();
        },
        onCompaction: (reason) => {
          if (reason === "window") windowCompacted = true;
          emit({
            kind: "compaction",
            role: params.role,
            provider: model.provider,
            model: model.id,
            reason,
          });
        },
        trace,
      });

      const thinking = resolveThinkingLevel({
        policy: params.thinkingPolicy,
        phase: opts.phase,
        modelSupportedLevels: getSupportedThinkingLevels(model),
        ...(params.role === "orchestrator" && model.api === "anthropic-messages"
          ? { holdAcrossPhases: ORCHESTRATOR_SESSION_PHASES }
          : {}),
      });
      const reservedTools =
        opts.reservedTerminalTool == null
          ? tools
          : tools.filter((tool) => tool.name === opts.reservedTerminalTool);
      const context: AgentContext = {
        messages: workingMessages,
        get tools() {
          return budget.terminalOnly ? reservedTools : tools;
        },
      };
      const config: AgentLoopConfig = {
        model,
        convertToLlm,
        getApiKey: async (provider) => {
          try {
            const auth = await models.getAuth(provider);
            trace.addSecret(auth?.auth.apiKey);
            return auth?.auth.apiKey;
          } catch (error) {
            logWarn("pi_session_auth_lookup_failed", {
              role: params.role,
              provider,
              model: model.id,
              errorName: error instanceof Error ? error.name : undefined,
              errorCode: errorCode(error),
              message: errorMessage(error),
            });
            return undefined;
          }
        },
        cacheRetention: params.promptCachePolicy.retention,
        sessionId: sessionCacheId,
        timeoutMs:
          opts.wallClockTimeoutMs != null && opts.wallClockTimeoutMs > 0
            ? Math.min(params.cfg.provider.promptTimeoutMs, opts.wallClockTimeoutMs)
            : params.cfg.provider.promptTimeoutMs,
        maxRetries: params.cfg.provider.retryMax,
        maxRetryDelayMs: params.cfg.provider.maxRetryDelayMs,
        ...(thinking === "off" ? {} : { reasoning: thinking }),
        finishTurn: async (turn) => {
          if (!isActive()) return { action: "end" };
          if (windowCompacted) {
            lastCompactedTurnMessages = turn.context.messages.slice();
          }
          const budgetDecision = await budget.finishTurn(turn);
          const calls = turn.message.content.flatMap((part) =>
            part.type === "toolCall"
              ? [{ id: part.id, name: part.name, arguments: part.arguments }]
              : [],
          );
          const results = turn.toolResults.map((result) => ({
            toolCallId: result.toolCallId,
            text: contentText(result.content),
          }));
          const action = workingRepeatGuard.observe(
            turn.message.rawStopReason === "refusal",
            calls,
            results,
          );
          if (action === "stop") {
            turnFlags.repeatStopped = true;
            return { action: "end" };
          }
          return budgetDecision ?? undefined;
        },
        ...(compaction.prepareNextTurn || isSpecialist || reservedTools !== tools
          ? {
              prepareNextTurn: async (
                turn: Parameters<NonNullable<AgentLoopConfig["prepareNextTurn"]>>[0],
              ) => {
                if (!isActive()) return undefined;
                const prepared = await compaction.prepareNextTurn?.(turn);
                if (!isActive()) return undefined;
                const nextContext = prepared?.context ?? turn.context;
                const nextTools = context.tools;
                const next =
                  nextContext.tools === nextTools
                    ? prepared
                    : { ...prepared, context: { ...nextContext, tools: nextTools } };
                const nudges = isSpecialist ? workingRepeatGuard.takeNudges() : [];
                if (nudges.length === 0) return next;
                const messages: AgentMessage[] = nudges.map((content) => ({
                  role: "user",
                  content,
                  timestamp: Date.now(),
                }));
                return {
                  ...next,
                  messages: [...(next?.messages ?? []), ...messages],
                };
              },
            }
          : {}),
        beforeToolCall: async ({ assistantMessage, toolCall }) => {
          if (!isActive()) {
            return {
              block: true,
              reason: "Session send is no longer active.",
              terminate: true,
            };
          }
          const calls = assistantMessage.content.filter((part) => part.type === "toolCall");
          const ids = calls.map((call) => call.id);
          if (new Set(ids).size !== ids.length) {
            turnFlags.protocolInvalid = true;
            return {
              block: true,
              reason: "Duplicate tool call id in one assistant message.",
              terminate: true,
            };
          }
          if (isOrchestratorPhaseTool(toolCall.name)) {
            const gate = assertPhaseToolAllowed(phaseRef.current, toolCall.name);
            if (!gate.ok) return { block: true, reason: gate.error };
          }
          return budget.beforeToolCall(toolCall.name);
        },
      };

      const handleEvent = (event: AgentEvent) => {
        if (!isActive()) return;
        trace.event(event);
        if (
          event.type === "message_start" ||
          event.type === "message_update" ||
          event.type === "message_end" ||
          event.type === "tool_execution_start" ||
          event.type === "tool_execution_update" ||
          event.type === "tool_execution_end" ||
          event.type === "turn_end"
        ) {
          activity.markActivity();
        }
        if (event.type === "tool_execution_start") {
          emit({
            kind: "tool",
            role: params.role,
            phase: opts.phase,
            toolName: event.toolName,
            checkpointId: opts.checkpointId,
            provider: model.provider,
            model: model.id,
          });
        }
        if (event.type !== "turn_end") return;
        if (event.message.role === "assistant") {
          const assistant = event.message;
          if (!workingMessages.includes(assistant)) workingMessages.push(assistant);
          if (isProviderRefusal(assistant)) turnFlags.refused = true;
          if (
            assistant.stopReason === "error" &&
            (assistant.errorMessage?.trim() ||
              providerStreamFailureMeta(assistant)?.httpStatus !== undefined)
          ) {
            terminalProviderError = toProviderAppError(assistant, model);
          } else if (
            assistant.stopReason === "aborted" &&
            !isSessionAborted() &&
            !loopSignal.aborted
          ) {
            terminalProviderError = toProviderAppError(assistant, model);
          } else if (assistant.stopReason !== "error") {
            terminalProviderError = undefined;
          }
          const turnUsage = exactUsageFromProviderUsage(assistant.usage);
          aggregatedUsage = mergeExactUsage(aggregatedUsage, turnUsage);
          emit({
            kind: "usage",
            role: params.role,
            phase: opts.phase,
            provider: model.provider,
            model: model.id,
            ...usagePayload(turnUsage),
          });
        }
        if (event.toolResults.length === 0 && event.message.role === "assistant") {
          finalText = contentText(event.message.content).trim();
        }
        budget.observeTurn(event.toolResults);
      };

      emit({
        kind: "turn",
        role: params.role,
        phase: opts.phase,
        checkpointId: opts.checkpointId,
        provider: model.provider,
        model: model.id,
      });

      const sendStartedAt = Date.now();
      try {
        const { loopError } = await runSessionTurn(prompt, {
          context,
          config,
          streamFn,
          signal: loopSignal,
          handleEvent,
          activity,
          compaction,
          isActive,
          consumeWindowCompactedMessages: () => {
            if (!windowCompacted) return undefined;
            const snapshot = lastCompactedTurnMessages;
            windowCompacted = false;
            lastCompactedTurnMessages = undefined;
            return snapshot;
          },
          shouldContinue: () =>
            isActive() && !turnFlags.protocolInvalid && !budget.stopped && !turnFlags.repeatStopped,
          onRetry: (event) => {
            if (!isActive()) return;
            logWarn("pi_session_provider_retry", {
              layer: "turn",
              role: params.role,
              phase: opts.phase,
              provider: model.provider,
              model: model.id,
              attempt: event.attempt,
              maxRetries: SESSION_TURN_RETRY_MAX,
              errorKind: event.errorKind,
              ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
              delayMs: event.delayMs,
              backoffMs: event.backoffMs,
            });
            emitRetryEvent(event);
          },
        });

        if (isSessionAborted()) {
          throw new AppError({
            domain: "agent",
            kind: "session_aborted",
            message: "Agent runner session aborted",
          });
        }
        if (isDisposed()) {
          throw new AppError({
            domain: "runtime",
            kind: "session_disposed",
            message: "Agent runner session disposed",
          });
        }
        activity.assertNotTimedOut();
        if (turnFlags.protocolInvalid) {
          throw new AppError({
            domain: "provider",
            kind: "protocol_invalid",
            message: "Duplicate tool call id in one assistant message",
          });
        }
        if (loopSignal.aborted && !budget.stopped) {
          throw new AppError({
            domain: "agent",
            kind: "session_aborted",
            message: "Agent runner session aborted",
          });
        }
        if (turnFlags.refused) {
          throw new AppError({
            domain: "provider",
            kind: "refusal",
            message: "Provider declined the request (stop_reason: refusal)",
          });
        }
        if (terminalProviderError !== undefined && !budget.stopped) {
          throw terminalProviderError;
        }
        if (loopError !== undefined && !budget.stopped) {
          if (isAppError(loopError)) throw loopError;
          throw createProviderAppError({
            httpStatus: providerErrorHttpStatus(loopError),
            message: errorMessage(loopError),
            provider: model.provider,
            model: model.id,
            cause: loopError,
          });
        }
        dropTrailingErrorAssistant(workingMessages);
        committedMessages = workingMessages;
        committedRepeatState = workingRepeatGuard.snapshot();
        const promptMeta = promptMetadataFromText(prompt);
        const durationMs = Date.now() - sendStartedAt;
        let end: TurnEnd = "completed";
        if (budget.stopped || turnFlags.repeatStopped) end = "tool_budget";
        else if (lastAssistant(committedMessages)?.stopReason === "length") end = "output_limit";
        traceSpanId = trace.endSend(end);
        emit({
          kind: "completion",
          role: params.role,
          phase: opts.phase,
          checkpointId: opts.checkpointId,
          provider: model.provider,
          model: model.id,
          ok: true,
          end,
          durationMs,
          ...usagePayload(aggregatedUsage),
        });
        return aggregatedUsage
          ? { text: finalText, end, prompt: promptMeta, usage: aggregatedUsage }
          : { text: finalText, end, prompt: promptMeta };
      } catch (error) {
        const classified = classifyFailure(error, {
          phase: opts.phase,
          provider: model.provider,
          model: model.id,
        });
        traceSpanId = trace.endSend(
          "failed",
          error instanceof AppError ? error.code : "runtime.session_send_failed",
          error instanceof Error ? error.message : undefined,
        );
        const durationMs = Date.now() - sendStartedAt;
        logWarn("pi_session_send_failed", {
          ...classifiedFailureLogFields(classified),
          role: params.role,
          checkpointId: opts.checkpointId,
          durationMs,
        });
        emit({
          kind: "failure",
          role: params.role,
          phase: opts.phase,
          checkpointId: opts.checkpointId,
          provider: model.provider,
          model: model.id,
          ok: false,
          failureCode:
            error instanceof AppError
              ? error.code
              : ("runtime.session_send_failed" satisfies AppErrorCode),
          failureDomain: classified.failureDomain,
          errorKind: classified.errorKind,
          ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
          durationMs,
          ...usagePayload(aggregatedUsage),
        });
        throw error;
      } finally {
        sendSettled = true;
        sendInFlight = false;
        if (activeRetryHandler === emitRetryEvent) activeRetryHandler = undefined;
        safeRecordMetric({ kind: "session_send_span", sendMs: Date.now() - sendStartedAt });
        activity.dispose();
      }
    },
    abort,
    async dispose() {
      if (disposed) return;
      disposed = true;
      sessionAbort.abort();
      await codemodeHandle?.closeActive();
      trace.dispose();
      releaseSessionCacheId(sessionCacheId);
    },
  };
}
