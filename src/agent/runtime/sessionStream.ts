import {
  contentText,
  createAssistantMessageEventStream,
  getCurrentTools,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type Tool,
  type ToolCall,
  type Usage,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { AppError, errorCode, errorMessage } from "../../errors/appError.ts";
import { logWarn } from "../../evlog.ts";
import { specialistSharedPrefix } from "../../prompts/shared.ts";
import { SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS } from "../../settings/index.ts";
import {
  comparePromptCacheSections,
  promptCacheSections,
  splitAnthropicSystemBlocks,
  systemPromptStartsWithSpecialistPrefix,
  type PromptCacheBreak,
  type PromptCacheRetention,
  type PromptCacheSections,
} from "./promptCachePolicy.ts";

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const TEXT_ONLY_PLACEHOLDER_TOOL: Tool = {
  name: "text_reply_only",
  description: "Unavailable. Never call this tool. Answer with plain text.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

type ToolCallArgumentRunaway = {
  readonly toolName: string;
  readonly argumentChars: number;
  readonly whitespaceChars: number;
  readonly longestWhitespaceRun: number;
};

type ArgumentSize = {
  chars: number;
  whitespace: number;
  run: number;
  longestRun: number;
};

const localFailures = new WeakMap<AssistantMessage, AppError>();

export function toolCallArgumentFailure(message: AssistantMessage): AppError | undefined {
  return localFailures.get(message);
}

function argumentSize(
  delta: string,
  size: ArgumentSize = { chars: 0, whitespace: 0, run: 0, longestRun: 0 },
): ArgumentSize {
  size.chars += delta.length;
  for (const char of delta) {
    if (char === " " || char === "\n" || char === "\r" || char === "\t") {
      size.whitespace += 1;
      size.run += 1;
      if (size.run > size.longestRun) size.longestRun = size.run;
    } else {
      size.run = 0;
    }
  }
  return size;
}

export function guardToolCallArguments(params: {
  readonly stream: AssistantMessageEventStream;
  readonly toolNames: ReadonlySet<string>;
  readonly stop: (error: AppError) => void;
  readonly failure: (error: unknown, usage?: Usage) => AssistantMessage;
  readonly onRunaway: (runaway: ToolCallArgumentRunaway) => void;
}): AssistantMessageEventStream {
  const guarded = createAssistantMessageEventStream();
  const sizes = new Map<number, ArgumentSize>();
  const fail = (message: AssistantMessage) => {
    guarded.push({
      type: "error",
      reason: message.stopReason === "aborted" ? "aborted" : "error",
      error: message,
    });
    guarded.end(message);
  };
  const registeredName = (tool: ToolCall | undefined) =>
    tool && params.toolNames.has(tool.name) ? tool.name : undefined;
  const cutOff = (toolName: string | undefined, size: ArgumentSize, usage: Usage) => {
    const overBy = size.chars - SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS;
    const error = new AppError({
      domain: "provider",
      kind: "tool_call_arguments_exceeded",
      message: `Tool call arguments exceeded ${SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS} characters (got ${size.chars}, over by ${overBy})`,
    });
    const message = params.failure(error, { ...usage, cost: { ...usage.cost } });
    localFailures.set(message, error);
    params.stop(error);
    params.onRunaway({
      toolName: toolName ?? "unknown",
      argumentChars: size.chars,
      whitespaceChars: size.whitespace,
      longestWhitespaceRun: size.longestRun,
    });
    fail(message);
  };
  const checkFinal = (tool: ToolCall, usage: Usage) => {
    const args = JSON.stringify(tool.arguments);
    if (args.length <= SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS) return false;
    cutOff(registeredName(tool), argumentSize(args), usage);
    return true;
  };
  const forward = async () => {
    for await (const event of params.stream) {
      if (event.type === "toolcall_delta") {
        const size = argumentSize(event.delta, sizes.get(event.contentIndex));
        sizes.set(event.contentIndex, size);
        if (size.chars > SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS) {
          const block = event.partial.content[event.contentIndex];
          cutOff(
            registeredName(block?.type === "toolCall" ? block : undefined),
            size,
            event.partial.usage,
          );
          return;
        }
      } else if (event.type === "toolcall_end") {
        sizes.delete(event.contentIndex);
        if (checkFinal(event.toolCall, event.partial.usage)) return;
      } else if (event.type === "done") {
        for (const part of event.message.content) {
          if (part.type === "toolCall" && checkFinal(part, event.message.usage)) return;
        }
      }
      guarded.push(event);
    }
    guarded.end(await params.stream.result());
  };
  void forward().catch((error: unknown) => {
    logWarn("pi_session_stream_forward_failed", {
      errorName: error instanceof Error ? error.name : undefined,
      errorCode: errorCode(error),
      message: errorMessage(error),
    });
    fail(params.failure(error));
  });
  return guarded;
}

export type ProviderRetryEvent = {
  readonly attempt: number;
  readonly errorKind: string;
  readonly httpStatus?: number;
  readonly delayMs: number;
  readonly backoffMs: number;
  readonly reason: string;
};

export type SessionStreamDefaults = {
  readonly cacheRetention: PromptCacheRetention;
  readonly sessionId: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxRetryDelayMs: number;
  readonly recordCacheBreak?: (observed: PromptCacheBreak) => void;
  readonly onRetry?: (event: ProviderRetryEvent) => void;
};

export type SessionStream = {
  readonly streamFn: StreamFn;
  readonly getLastOptions: () => SimpleStreamOptions | undefined;
  readonly getAttempts: () => number;
};

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

export function classifyHttpRetryError(status: number): string {
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status === 409) return "conflict";
  if (status === 503 || status === 529) return "overloaded";
  if (status >= 500) return "server_error";
  return "http_error";
}

function headerValue(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

function parseRetryAfterMs(
  headers: Readonly<Record<string, string>> | undefined,
): number | undefined {
  const retryAfterMs = headerValue(headers, "retry-after-ms");
  if (retryAfterMs) {
    const value = Number.parseFloat(retryAfterMs);
    if (Number.isFinite(value)) return Math.max(0, value);
  }
  const retryAfter = headerValue(headers, "retry-after");
  if (retryAfter) {
    const seconds = Number.parseFloat(retryAfter);
    const delayMs = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000;
    if (Number.isFinite(delayMs)) return Math.max(0, delayMs);
  }
  return undefined;
}

function estimateProviderBackoffMs(retryIndex: number, retryAfterMs: number | undefined): number {
  if (retryAfterMs !== undefined) return retryAfterMs;
  return Math.min(0.5 * 2 ** retryIndex, 8) * 1000;
}

function failureMessage(
  model: Model<Api>,
  stopReason: "error" | "aborted",
  reason: string,
  usage = EMPTY_USAGE,
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason,
    errorMessage: reason,
    timestamp: Date.now(),
  };
}

function requestSystemText(context: Context): string {
  if (typeof context.systemPrompt === "string" && context.systemPrompt.length > 0) {
    return context.systemPrompt;
  }
  for (const message of context.messages) {
    if (message.role === "system") return contentText(message.content);
  }
  return "";
}

function declareAtLeastOneTool(context: Context): Context {
  const { messages } = normalizeContext(context);
  if (getCurrentTools(messages).length > 0) return context;
  const [first, ...rest] = messages;
  if (first?.role !== "system") return { messages, tools: [TEXT_ONLY_PLACEHOLDER_TOOL] };
  return {
    messages: [
      { ...first, toolsAdded: [...(first.toolsAdded ?? []), TEXT_ONLY_PLACEHOLDER_TOOL] },
      ...rest,
    ],
  };
}

export function createSessionStreamFn(
  models: Models,
  defaults: SessionStreamDefaults,
): SessionStream {
  let lastOptions: SimpleStreamOptions | undefined;
  let attempts = 0;
  let previousSections: PromptCacheSections | null = null;
  const streamFn: StreamFn = (model, context: Context, options) => {
    attempts += 1;
    const systemText = requestSystemText(context);
    if (defaults.recordCacheBreak) {
      const sections = promptCacheSections({
        systemText,
        tools: context.tools,
        history: context.messages.filter((message) => message.role !== "system"),
      });
      if (previousSections) {
        defaults.recordCacheBreak(comparePromptCacheSections(previousSections, sections));
      }
      previousSections = sections;
    }
    const merged: SimpleStreamOptions = {
      ...defaults,
      ...options,
      cacheRetention: options?.cacheRetention === "none" ? "none" : defaults.cacheRetention,
      sessionId: options?.sessionId ?? defaults.sessionId,
    };
    const installedOnResponse = merged.onResponse;
    let transportErrorCount = 0;
    merged.onResponse = async (response, responseModel) => {
      const shouldRetryHeader = headerValue(response.headers, "x-should-retry")?.toLowerCase();
      const statusRetryable =
        shouldRetryHeader === "true"
          ? true
          : shouldRetryHeader === "false"
            ? false
            : isRetryableHttpStatus(response.status);
      if (response.status >= 400 && (statusRetryable || isRetryableHttpStatus(response.status))) {
        const retryIndex = transportErrorCount;
        transportErrorCount += 1;
        const attempt = transportErrorCount;
        const maxRetries = merged.maxRetries ?? defaults.maxRetries;
        const maxRetryDelayMs = merged.maxRetryDelayMs ?? defaults.maxRetryDelayMs;
        const retryAfterMs = parseRetryAfterMs(response.headers);
        const delayMs = estimateProviderBackoffMs(retryIndex, retryAfterMs);
        const errorKind = classifyHttpRetryError(response.status);
        const exceedsMaxDelay =
          retryAfterMs !== undefined && maxRetryDelayMs > 0 && retryAfterMs > maxRetryDelayMs;
        const willRetry = statusRetryable && attempt <= maxRetries && !exceedsMaxDelay;
        if (willRetry) {
          logWarn("pi_session_provider_retry", {
            layer: "transport",
            provider: responseModel.provider,
            model: responseModel.id,
            attempt,
            maxRetries,
            httpStatus: response.status,
            errorKind,
            delayMs,
            backoffMs: delayMs,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          });
          defaults.onRetry?.({
            attempt,
            errorKind,
            httpStatus: response.status,
            delayMs,
            backoffMs: delayMs,
            reason: errorKind,
          });
        } else {
          logWarn("pi_session_provider_http_error", {
            layer: "transport",
            provider: responseModel.provider,
            model: responseModel.id,
            attempt,
            maxRetries,
            httpStatus: response.status,
            errorKind,
            willRetry: false,
            ...(exceedsMaxDelay ? { exceedsMaxDelay: true, retryAfterMs } : {}),
          });
        }
      }
      await installedOnResponse?.(response, responseModel);
    };
    if (model.api === "anthropic-messages" && systemPromptStartsWithSpecialistPrefix(systemText)) {
      const installed = merged.onPayload;
      merged.onPayload = async (payload, payloadModel) => {
        const split = splitAnthropicSystemBlocks(payload, specialistSharedPrefix);
        if (!installed) return split;
        const next = await installed(split, payloadModel);
        return next === undefined ? split : next;
      };
    }
    const runawayStop = new AbortController();
    merged.signal = merged.signal
      ? AbortSignal.any([merged.signal, runawayStop.signal])
      : runawayStop.signal;
    lastOptions = merged;
    try {
      const request = declareAtLeastOneTool(context);
      return guardToolCallArguments({
        stream: models.streamSimple(model, request, merged),
        toolNames: new Set(
          getCurrentTools(normalizeContext(request).messages).map((tool) => tool.name),
        ),
        stop: (error) => {
          runawayStop.abort(error);
        },
        failure: (error, usage) =>
          failureMessage(
            model,
            merged.signal?.aborted ? "aborted" : "error",
            errorMessage(error),
            usage,
          ),
        onRunaway: (runaway) => {
          logWarn("tool_call_arguments_exceeded", {
            provider: model.provider,
            model: model.id,
            ...runaway,
          });
        },
      });
    } catch (error) {
      const stopReason = merged.signal.aborted ? "aborted" : "error";
      logWarn("pi_session_stream_failed", {
        provider: model.provider,
        model: model.id,
        stopReason,
        errorName: error instanceof Error ? error.name : undefined,
        errorCode: errorCode(error),
        message: errorMessage(error),
      });
      const message = failureMessage(model, stopReason, errorMessage(error));
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "error", reason: stopReason, error: message });
      stream.end(message);
      return stream;
    }
  };
  return {
    streamFn,
    getLastOptions: () => lastOptions,
    getAttempts: () => attempts,
  };
}
