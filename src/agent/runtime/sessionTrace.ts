import { randomUUID } from "node:crypto";
import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import {
  contentText,
  type Api,
  type AssistantMessage,
  type Model,
  type Tool as PiTool,
} from "@earendil-works/pi-ai";
import { isPlainObject } from "../../util/typeGuards.ts";
import { errorCode as getErrorCode } from "../../errors/appError.ts";
import { logWarn } from "../../evlog.ts";
import { sanitizeTelemetryString } from "../../security/redact.ts";
import {
  boundText,
  boundTraceValue,
  findingSnapshots,
  openTraceSession,
  safeJson,
  sha256Hex,
  toPostHogOutputChoices,
  TRACE_ERROR_CHARS,
  TRACE_FINDING_LIMIT,
  TRACE_LAST_TURNS,
  TRACE_MESSAGE_CHARS,
  TRACE_SYSTEM_CHARS,
  TRACE_TOOL_STATE_CHARS,
  type FindingSnapshot,
  type PostHogMessage,
  type PostHogPart,
  type TraceDraft,
  type TraceHandle,
  type TraceStatus,
} from "../../traces/recorder.ts";
import { classifyProviderFailure, exactUsageFromProviderUsage } from "../providers.ts";
import { providerStreamFailureMeta } from "./sessionStream.ts";
import type { PiSessionCreateParams, PiSessionSendOptions } from "./types.ts";

type ToolBody = {
  readonly name: string;
  readonly status: TraceStatus;
  readonly input_sha256: string;
  readonly input: unknown;
  readonly output: unknown;
};

type OpenGeneration = {
  readonly id: string;
  readonly startedAt: number;
  readonly attemptStart: number;
  readonly turnIndex: number;
  phase?: string;
  ttftMs?: number;
  reasoningMs?: number;
  firstThinking?: number;
  streamed?: AssistantMessage;
};

type OpenTool = {
  readonly id: string;
  readonly startedAt: number;
  readonly name: string;
  readonly args: unknown;
  readonly phase?: string;
  extra: Record<string, string | number | boolean | null>;
};

type OpenCompaction = {
  readonly id: string;
  readonly startedAt: number;
  readonly attemptStart: number;
  readonly system: string;
  readonly prompt: string;
  readonly phase?: string;
};

function createRecording(
  params: PiSessionCreateParams,
  model: Model<Api>,
  sessionId: string,
  getAttempts: () => number,
  registeredTools: readonly PiTool[] = params.tools,
) {
  const opened = openTraceSession({ provider: model.provider, model: model.id });
  if (!opened) return undefined;
  const recording: TraceHandle = opened;
  const role = params.traceRole ?? params.role;
  const specialist = params.specialistId;
  const toolDefs = registeredTools.map(({ name, description, parameters }) => ({
    type: "function" as const,
    function: {
      name,
      description: boundText(redactText(description), 1_024).text,
      parameters,
    },
  }));
  const startedAt = Date.now();
  const basis: PostHogMessage[] = [
    {
      role: "system",
      content: boundText(redactText(params.systemPrompt), TRACE_SYSTEM_CHARS).text,
    },
  ];
  const tools = new Map<string, OpenTool>();
  const partialFindings: FindingSnapshot[] = [];
  const toolCallKeys = new Map<string, number>();
  let generation: OpenGeneration | undefined;
  let lastGenerationId: string | undefined;
  let compaction: OpenCompaction | undefined;
  let opts: PiSessionSendOptions | undefined;
  let disposed = false;
  let sessionStatus: TraceStatus = "ok";
  let sessionError: string | undefined;
  let sessionErrorDetail: string | undefined;
  let lastEnd: string | undefined;
  let turns = 0;
  let toolCalls = 0;
  let toolMs = 0;
  let modelMs = 0;
  let lastActivity = startedAt;
  let lastTool: string | undefined;
  let lastToolBody: ToolBody | undefined;

  function redactText(text: string): string {
    const value = recording.redact(text);
    return typeof value === "string" ? value : "";
  }

  function errorDetail(code: string, message: string) {
    return { code, message: boundText(redactText(message), TRACE_ERROR_CHARS).text };
  }

  function noteFindings(value: unknown) {
    for (const finding of findingSnapshots(recording.redact(value))) {
      const key = `${finding.file}:${finding.startLine ?? ""}:${finding.title}`;
      if (partialFindings.some((i) => `${i.file}:${i.startLine ?? ""}:${i.title}` === key))
        continue;
      if (partialFindings.length >= TRACE_FINDING_LIMIT) return;
      partialFindings.push(finding);
    }
  }

  function openGeneration(): OpenGeneration {
    const turnIndex = turns;
    turns += 1;
    return {
      id: randomUUID(),
      startedAt: Date.now(),
      attemptStart: getAttempts(),
      turnIndex,
      ...(opts?.phase != null ? { phase: opts.phase } : {}),
    };
  }

  function messageFromUserOrSystem(
    messageRole: "user" | "system",
    content: unknown,
  ): PostHogMessage {
    const limit = messageRole === "system" ? TRACE_SYSTEM_CHARS : TRACE_MESSAGE_CHARS;
    if (typeof content === "string") {
      return { role: messageRole, content: boundText(redactText(content), limit).text };
    }
    if (!Array.isArray(content)) {
      return { role: messageRole, content: boundText(redactText(safeJson(content)), limit).text };
    }
    const parts: PostHogPart[] = [];
    for (const part of content) {
      if (isPlainObject(part) && part.type === "text" && typeof part.text === "string") {
        parts.push({ type: "text", text: boundText(redactText(part.text), limit).text });
      } else if (isPlainObject(part) && part.type === "image") {
        parts.push({ type: "text", text: "[image]" });
      }
    }
    return { role: messageRole, content: parts.length > 0 ? parts : "" };
  }

  function assistantParts(message: AssistantMessage): PostHogPart[] {
    const parts: PostHogPart[] = [];
    for (const part of message.content) {
      if (part.type === "text") {
        parts.push({
          type: "text",
          text: boundText(redactText(part.text), TRACE_MESSAGE_CHARS).text,
        });
      } else if (part.type === "thinking") {
        parts.push({
          type: "thinking",
          thinking: boundText(redactText(part.thinking), TRACE_MESSAGE_CHARS).text,
        });
      } else {
        const args = boundTraceValue(
          recording.redact(part.arguments),
          TRACE_MESSAGE_CHARS,
          TRACE_TOOL_STATE_CHARS,
        );
        noteFindings(args);
        parts.push({
          type: "function",
          id: part.id,
          function: { name: part.name, arguments: args },
        });
      }
    }
    return parts;
  }

  function turnFromAgentMessage(message: AgentMessage): PostHogMessage {
    switch (message.role) {
      case "system":
      case "user":
        return messageFromUserOrSystem(message.role, message.content);
      case "assistant":
        return { role: "assistant", content: assistantParts(message) };
      case "toolResult":
        return {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: message.toolCallId,
              content: boundText(redactText(contentText(message.content)), TRACE_MESSAGE_CHARS)
                .text,
            },
          ],
        };
      default: {
        const exhaustive: never = message;
        return exhaustive;
      }
    }
  }

  function identity(phase: string | undefined): Pick<TraceDraft, "phase" | "role" | "specialist"> {
    return {
      ...(phase != null ? { phase } : {}),
      role,
      ...(specialist != null ? { specialist } : {}),
    };
  }

  function usageFields(message: AssistantMessage) {
    const exact = exactUsageFromProviderUsage(message.usage);
    const catalogPriced = Object.values(model.cost).some(
      (c) => typeof c === "number" && Number.isFinite(c) && c > 0,
    );
    const cost = message.usage.cost.total;
    const status: TraceStatus =
      message.stopReason === "aborted"
        ? "cancelled"
        : message.stopReason === "error"
          ? "error"
          : "ok";
    const reasoning =
      isPlainObject(message.usage) && typeof message.usage.reasoning === "number"
        ? message.usage.reasoning
        : undefined;
    const detailText = status === "error" ? message.errorMessage?.trim() || message.stopReason : "";
    const meta = status === "error" ? providerStreamFailureMeta(message) : undefined;
    const error =
      status === "error"
        ? errorDetail(
            `provider.${
              classifyProviderFailure({
                httpStatus: meta?.httpStatus,
                providerErrorCode: meta?.providerErrorCode,
                providerErrorType: meta?.providerErrorType,
                message: detailText,
                provider: model.provider,
                model: model.id,
              }).appErrorKind
            }`,
            detailText,
          )
        : undefined;
    return {
      tokens: {
        ...(exact?.inputTokens != null ? { inputTokens: exact.inputTokens } : {}),
        ...(exact?.outputTokens != null ? { outputTokens: exact.outputTokens } : {}),
        ...(exact?.cacheReadTokens != null ? { cacheReadTokens: exact.cacheReadTokens } : {}),
        ...(exact?.cacheWriteTokens != null ? { cacheWriteTokens: exact.cacheWriteTokens } : {}),
        ...(exact?.cacheWrite1hTokens != null
          ? { cacheWrite1hTokens: exact.cacheWrite1hTokens }
          : {}),
        ...(exact?.totalTokens != null ? { totalTokens: exact.totalTokens } : {}),
        ...(catalogPriced && Number.isFinite(cost) && cost > 0 ? { costUsd: cost } : {}),
      },
      status,
      error,
      extra: {
        stop_reason: message.stopReason,
        raw_stop_reason: message.rawStopReason ?? null,
        effort: message.providerThinkingLevel ?? null,
        empty_final_text: message.stopReason !== "toolUse" && !contentText(message.content).trim(),
        ...(reasoning != null ? { reasoning_tokens: reasoning } : {}),
      },
    };
  }

  function closeGeneration(status: TraceStatus, error?: string, output?: AssistantMessage) {
    if (!generation) return;
    const current = generation;
    generation = undefined;
    lastGenerationId = current.id;
    const measured = output ? usageFields(output) : undefined;
    const resolved = measured?.status ?? status;
    const now = Date.now();
    const latencyMs = now - current.startedAt;
    modelMs += latencyMs;
    if (output) lastActivity = now;
    const choices = output ? assistantParts(output) : [];
    const streamed =
      choices.length === 0 && resolved !== "ok" && current.streamed
        ? assistantParts(current.streamed)
        : [];
    const partial = streamed.length > 0;
    const shown = partial ? streamed : choices;
    recording.emit({
      event: "$ai_generation",
      spanId: current.id,
      parentId: sessionId,
      spanName: "generation",
      provider: model.provider,
      model: model.id,
      status: resolved,
      latencyMs,
      ...(current.ttftMs != null ? { ttftMs: current.ttftMs } : {}),
      ...(current.reasoningMs != null ? { reasoningMs: current.reasoningMs } : {}),
      ...(resolved === "error"
        ? {
            isError: true,
            error:
              measured?.error ??
              errorDetail(error ?? "interrupted", sessionErrorDetail ?? error ?? "interrupted"),
          }
        : {}),
      ...identity(current.phase),
      ...measured?.tokens,
      input: basis.map((turn) => ({ role: turn.role, content: turn.content })),
      outputChoices: toPostHogOutputChoices(shown),
      tools: toolDefs,
      extra: {
        ...measured?.extra,
        provider_attempts: getAttempts() - current.attemptStart,
        retry_folded: params.cfg.provider.retryMax > 0,
        checkpoint_id: opts?.checkpointId ?? null,
        turn_index: current.turnIndex,
        ...(partial ? { partial: true } : {}),
        ...(error != null ? { error_code: error } : {}),
      },
    });
    if (output) basis.push({ role: "assistant", content: shown.length > 0 ? shown : choices });
    else if (partial) basis.push({ role: "assistant", content: streamed });
  }

  function finishTool(tool: OpenTool, status: TraceStatus, result: unknown, error?: string) {
    const now = Date.now();
    toolMs += now - tool.startedAt;
    const output = result === undefined ? { status, ...(error != null ? { error } : {}) } : result;
    const hostCalls =
      isPlainObject(result) &&
      isPlainObject(result.details) &&
      Array.isArray(result.details.hostCalls)
        ? result.details.hostCalls
        : undefined;
    const redactedArgs = recording.redact(tool.args);
    const body: ToolBody = {
      name: tool.name,
      status,
      input_sha256: sha256Hex(safeJson(redactedArgs)),
      input: boundTraceValue(redactedArgs, TRACE_MESSAGE_CHARS, TRACE_TOOL_STATE_CHARS),
      output: boundTraceValue(
        recording.redact(output),
        TRACE_MESSAGE_CHARS,
        TRACE_TOOL_STATE_CHARS,
      ),
    };
    lastToolBody = body;
    recording.emit({
      event: "$ai_span",
      spanId: tool.id,
      parentId: lastGenerationId ?? sessionId,
      spanName: `tool:${tool.name}`,
      provider: model.provider,
      model: model.id,
      status,
      latencyMs: now - tool.startedAt,
      ...(status === "error"
        ? { isError: true, error: errorDetail("tool_error", error ?? "tool_error") }
        : {}),
      ...identity(tool.phase),
      inputState: body.input,
      outputState: body.output,
      ...(hostCalls !== undefined ? { hostCalls } : {}),
      extra: { ...tool.extra, input_sha256: body.input_sha256 },
    });
  }

  function finishCompaction(message: AssistantMessage | undefined, status: TraceStatus) {
    if (!compaction) return;
    const current = compaction;
    compaction = undefined;
    const measured = message ? usageFields(message) : undefined;
    const resolved =
      measured?.status === "error" || measured?.status === "cancelled" ? measured.status : status;
    recording.emit({
      event: "$ai_generation",
      spanId: current.id,
      parentId: sessionId,
      spanName: "compaction",
      provider: model.provider,
      model: model.id,
      status: resolved,
      latencyMs: Date.now() - current.startedAt,
      ...(resolved === "error"
        ? {
            isError: true,
            error: measured?.error ?? errorDetail("compaction_failed", "compaction_failed"),
          }
        : {}),
      ...identity(current.phase),
      ...measured?.tokens,
      input: [
        { role: "system", content: boundText(redactText(current.system), TRACE_SYSTEM_CHARS).text },
        { role: "user", content: boundText(redactText(current.prompt), TRACE_MESSAGE_CHARS).text },
      ],
      ...(message ? { outputChoices: toPostHogOutputChoices(assistantParts(message)) } : {}),
      tools: toolDefs,
      extra: {
        ...measured?.extra,
        provider_attempts: getAttempts() - current.attemptStart,
        retry_folded: params.cfg.provider.retryMax > 0,
      },
    });
  }

  return {
    addSecret: (secret: string | undefined) => {
      recording.addSecret(secret);
    },
    beginSend: (send: PiSessionSendOptions) => {
      opts = send;
    },
    event: (event: AgentEvent) => {
      if (disposed) return;
      if (event.type === "turn_start") generation = openGeneration();
      if (event.type === "message_start") {
        const message = event.message;
        if (
          (message.role === "user" || message.role === "system") &&
          !(
            message.role === "system" &&
            message.content === params.systemPrompt &&
            basis[0]?.role === "system"
          )
        ) {
          basis.push(messageFromUserOrSystem(message.role, message.content));
        }
        if (message.role === "assistant") generation ??= openGeneration();
      }
      if (event.type === "message_update" && generation) {
        const type = event.assistantMessageEvent.type;
        const now = Date.now();
        lastActivity = now;
        if (event.message.role === "assistant") generation.streamed = event.message;
        if (type === "text_delta" || type === "thinking_delta" || type === "toolcall_delta") {
          generation.ttftMs ??= now - generation.startedAt;
        }
        if (type === "thinking_delta") {
          generation.firstThinking ??= now;
          generation.reasoningMs = now - generation.firstThinking;
        }
      }
      if (event.type === "message_end") {
        if (event.message.role === "assistant") {
          closeGeneration("ok", undefined, event.message);
        } else if (event.message.role === "toolResult") {
          noteFindings(event.message.content);
          basis.push(turnFromAgentMessage(event.message));
        }
      }
      if (event.type === "tool_execution_start") {
        const known = registeredTools.find((d) => d.name === event.toolName)?.name;
        const tool: OpenTool = {
          id: randomUUID(),
          startedAt: Date.now(),
          name: known ?? "unknown_tool",
          args: event.args,
          ...(opts?.phase != null ? { phase: opts.phase } : {}),
          extra: {},
        };
        if (isPlainObject(event.args) && Array.isArray(event.args.findings)) {
          tool.extra.findings_count = event.args.findings.length;
        }
        noteFindings(event.args);
        tools.set(event.toolCallId, tool);
        toolCalls += 1;
        lastTool = tool.name;
        lastActivity = tool.startedAt;
        const key = `${tool.name}:${sha256Hex(safeJson(recording.redact(event.args)))}`;
        toolCallKeys.set(key, (toolCallKeys.get(key) ?? 0) + 1);
      }
      if (event.type === "tool_execution_end") {
        const tool = tools.get(event.toolCallId);
        if (!tool) return;
        const failure = toolFailure(event.result, event.isError);
        lastActivity = Date.now();
        finishTool(tool, failure.status, event.result, failure.error);
        tools.delete(event.toolCallId);
      }
    },
    endSend: (end: string, errorCode?: string, errorDetailText?: string): string | undefined => {
      lastEnd = end;
      if (errorDetailText) sessionErrorDetail = errorDetailText;
      const status: TraceStatus | undefined = errorCode
        ? errorCode === "agent.session_aborted"
          ? "cancelled"
          : "error"
        : undefined;
      if (generation) closeGeneration(status ?? "error", errorCode ?? "interrupted");
      if (errorCode && status) {
        sessionStatus = status;
        sessionError = errorCode;
        recording.fail(status, errorCode);
      }
      return lastGenerationId;
    },
    beginCompaction: (system: string, prompt: string) => {
      compaction = {
        id: randomUUID(),
        startedAt: Date.now(),
        attemptStart: getAttempts(),
        system,
        prompt,
        ...(opts?.phase != null ? { phase: opts.phase } : {}),
      };
    },
    endCompaction: (message: AssistantMessage | undefined) => {
      finishCompaction(message, message ? "ok" : "error");
    },
    compacted: (messages: readonly AgentMessage[]) => {
      basis.length = 0;
      for (const message of messages) basis.push(turnFromAgentMessage(message));
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (generation) closeGeneration("cancelled");
      if (compaction) finishCompaction(undefined, "cancelled");
      for (const tool of tools.values()) finishTool(tool, "cancelled", undefined);
      tools.clear();
      const now = Date.now();
      let repeatToolCalls = 0;
      for (const count of toolCallKeys.values()) repeatToolCalls += count - 1;
      recording.emit({
        event: "$ai_span",
        spanId: sessionId,
        parentId: recording.executionSpanId,
        spanName: "session",
        provider: model.provider,
        model: model.id,
        status: sessionStatus,
        latencyMs: now - startedAt,
        ...(sessionStatus === "error"
          ? {
              isError: true,
              error: errorDetail(
                sessionError ?? "error",
                sessionErrorDetail ?? sessionError ?? "error",
              ),
            }
          : {}),
        ...identity(opts?.phase),
        ...(sessionStatus !== "ok"
          ? {
              inputState: {
                last_turns: basis.slice(-TRACE_LAST_TURNS),
                partial_findings: partialFindings,
              },
              outputState: {
                why: {
                  status: sessionStatus,
                  code: sessionError ?? null,
                  message:
                    sessionErrorDetail != null
                      ? errorDetail(sessionError ?? "error", sessionErrorDetail).message
                      : (sessionError ?? null),
                  last_end: lastEnd ?? null,
                },
                ...(lastToolBody != null ? { last_tool: lastToolBody } : {}),
              },
            }
          : {}),
        extra: {
          turns,
          tool_calls: toolCalls,
          repeat_tool_calls: repeatToolCalls,
          tool_ms_total: toolMs,
          model_ms_total: modelMs,
          ms_since_last_activity: now - lastActivity,
          last_tool: lastTool ?? null,
          last_end: lastEnd ?? null,
          error_code: sessionError ?? null,
          ...(sessionErrorDetail != null
            ? { error_message: boundText(redactText(sessionErrorDetail), 200).text }
            : {}),
        },
      });
      recording.closeOwnedExecution();
    },
  };
}

function toolFailure(result: unknown, isError: boolean) {
  let error = isError ? plainError(result) : undefined;
  if (
    error == null &&
    isPlainObject(result) &&
    isPlainObject(result.details) &&
    result.details.ok === false
  ) {
    error = typeof result.details.error === "string" ? result.details.error : "tool_error";
  }
  const parts: readonly unknown[] =
    isPlainObject(result) && Array.isArray(result.content) ? result.content : [];
  for (const part of parts) {
    error = toolResultRejection(part) ?? error;
  }
  if (error == null && isError) error = firstText(parts) ?? "tool_error";
  const status: TraceStatus = error != null ? "error" : "ok";
  return error != null ? { status, error } : { status };
}

function firstText(parts: readonly unknown[]) {
  for (const part of parts) {
    if (isPlainObject(part) && typeof part.text === "string" && part.text.trim().length > 0) {
      return part.text;
    }
  }
  return undefined;
}

function toolResultRejection(part: unknown) {
  if (!isPlainObject(part) || typeof part.text !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(part.text);
    if (!isPlainObject(value) || (value.accepted !== false && value.ok !== false)) return undefined;
    if (typeof value.error === "string") return value.error;
    if (typeof value.message === "string") return value.message;
    return value.accepted === false ? "schema_validation" : "tool_result_error";
  } catch {
    return undefined;
  }
}

function plainError(result: unknown): string | undefined {
  if (!isPlainObject(result)) return undefined;
  if (typeof result.error === "string") return result.error;
  if (typeof result.message === "string") return result.message;
  return undefined;
}

export type SessionTrace = NonNullable<ReturnType<typeof createRecording>>;

function observe<T>(eventKind: string, run: () => T): T | undefined {
  try {
    return run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = getErrorCode(error);
    logWarn("agent_trace_observer_failed", {
      eventKind,
      errorMessage: sanitizeTelemetryString(message),
      ...(code !== undefined ? { errorCode: code } : {}),
    });
    return undefined;
  }
}

function protect<Args extends unknown[], Result>(
  eventKind: string,
  record: (...args: Args) => Result,
) {
  return (...args: Args) => observe(eventKind, () => record(...args));
}

const noTrace: SessionTrace = {
  addSecret: () => undefined,
  beginSend: () => undefined,
  event: () => undefined,
  endSend: () => undefined,
  beginCompaction: () => undefined,
  endCompaction: () => undefined,
  compacted: () => undefined,
  dispose: () => undefined,
};

export function createSessionTrace(
  params: PiSessionCreateParams,
  model: Model<Api>,
  sessionId: string,
  getAttempts: () => number,
  registeredTools: readonly PiTool[] = params.tools,
): SessionTrace {
  const recording = observe("create", () =>
    createRecording(params, model, sessionId, getAttempts, registeredTools),
  );
  if (!recording) return noTrace;
  return {
    addSecret: protect("addSecret", recording.addSecret),
    beginSend: protect("beginSend", recording.beginSend),
    event: protect("event", recording.event),
    endSend: protect("endSend", recording.endSend),
    beginCompaction: protect("beginCompaction", recording.beginCompaction),
    endCompaction: protect("endCompaction", recording.endCompaction),
    compacted: protect("compacted", recording.compacted),
    dispose: protect("dispose", recording.dispose),
  };
}
