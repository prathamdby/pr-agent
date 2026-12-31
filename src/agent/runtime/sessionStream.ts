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
import { isRecord } from "../../util/typeGuards.ts";
import {
  classifyHttpStatusErrorKind,
  classifyProviderFailure,
  type ClassifiedProviderFailure,
} from "../providers.ts";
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

export type ProviderStreamFailureMeta = {
  readonly httpStatus?: number;
  readonly providerErrorCode?: string;
  readonly providerErrorType?: string;
  readonly bodyMessage?: string;
  readonly retryAfterMs?: number;
  readonly shouldRetryHeader?: string;
  readonly abortedByTerminalHttp?: boolean;
};

const localFailures = new WeakMap<AssistantMessage, AppError>();
const streamFailureMeta = new WeakMap<AssistantMessage, ProviderStreamFailureMeta>();

export function toolCallArgumentFailure(message: AssistantMessage): AppError | undefined {
  return localFailures.get(message);
}

export function providerStreamFailureMeta(
  message: AssistantMessage,
): ProviderStreamFailureMeta | undefined {
  return streamFailureMeta.get(message);
}

function validStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function nonEmptyCode(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractDiagnosticFailureMeta(message: AssistantMessage): ProviderStreamFailureMeta {
  const raw: unknown = "diagnostics" in message ? message.diagnostics : undefined;
  if (!Array.isArray(raw)) return {};
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const entry: unknown = raw[i];
    if (!isRecord(entry) || !isRecord(entry.details)) continue;
    const details = entry.details;
    const httpStatus = validStatus(details.status);
    const nestedError = isRecord(details.error) ? details.error : undefined;
    const providerErrorCode = nonEmptyCode(details.errorCode) ?? nonEmptyCode(nestedError?.code);
    const providerErrorType = nonEmptyCode(nestedError?.type);
    if (
      httpStatus !== undefined ||
      providerErrorCode !== undefined ||
      providerErrorType !== undefined
    ) {
      return {
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(providerErrorCode !== undefined ? { providerErrorCode } : {}),
        ...(providerErrorType !== undefined ? { providerErrorType } : {}),
      };
    }
  }
  return {};
}

function extractThrownErrorMeta(error: unknown): ProviderStreamFailureMeta {
  if (!isRecord(error)) return {};
  const direct = validStatus(error.status) ?? validStatus(error.statusCode);
  const responseStatus = isRecord(error.response) ? validStatus(error.response.status) : undefined;
  const httpStatus = direct ?? responseStatus;
  const providerErrorCode = nonEmptyCode(error.code);
  const providerErrorType = nonEmptyCode(error.type);
  return {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(providerErrorCode !== undefined ? { providerErrorCode } : {}),
    ...(providerErrorType !== undefined ? { providerErrorType } : {}),
  };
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
  readonly onFailureMessage?: (message: AssistantMessage) => void;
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
      } else if (event.type === "error") {
        params.onFailureMessage?.(event.error);
      }
      guarded.push(event);
    }
    const finalMessage = await params.stream.result();
    if (finalMessage.stopReason === "error" || finalMessage.stopReason === "aborted") {
      params.onFailureMessage?.(finalMessage);
    }
    guarded.end(finalMessage);
  };
  void forward().catch((error: unknown) => {
    logWarn("pi_session_stream_forward_failed", {
      errorName: error instanceof Error ? error.name : undefined,
      errorCode: errorCode(error),
      message: errorMessage(error),
    });
    const message = params.failure(error);
    params.onFailureMessage?.(message);
    fail(message);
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
    const baseFetch = merged.fetch ?? globalThis.fetch;
    const runawayStop = new AbortController();
    const terminalHttpStop = new AbortController();
    let transportErrorCount = 0;
    let lastErrorResponse:
      | {
          readonly status: number;
          readonly retryAfterMs?: number;
          readonly shouldRetryHeader?: string;
          readonly bodyMessage?: string;
          readonly classified?: ClassifiedProviderFailure;
        }
      | undefined;
    merged.fetch = async (input, init) => {
      const response = await baseFetch(input, init);
      if (response.status < 400) {
        lastErrorResponse = undefined;
      } else {
        try {
          const bodyMessage = (await response.clone().text()).slice(0, 16_384).trim();
          const classified =
            bodyMessage.length > 0
              ? classifyProviderFailure({
                  httpStatus: response.status,
                  message: bodyMessage,
                  provider: model.provider,
                  model: model.id,
                })
              : undefined;
          lastErrorResponse = {
            status: response.status,
            ...(bodyMessage.length > 0 ? { bodyMessage } : {}),
            ...(classified !== undefined ? { classified } : {}),
          };
        } catch {
          lastErrorResponse = { status: response.status };
        }
      }
      return response;
    };
    merged.onResponse = async (response, responseModel) => {
      if (response.status < 400) {
        lastErrorResponse = undefined;
      } else {
        const prior = lastErrorResponse?.status === response.status ? lastErrorResponse : undefined;
        const shouldRetryHeader = headerValue(response.headers, "x-should-retry")?.toLowerCase();
        const retryAfterMs = parseRetryAfterMs(response.headers);
        const priorClassified = prior?.classified;
        lastErrorResponse = {
          status: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(shouldRetryHeader !== undefined ? { shouldRetryHeader } : {}),
          ...(prior?.bodyMessage !== undefined ? { bodyMessage: prior.bodyMessage } : {}),
          ...(priorClassified !== undefined ? { classified: priorClassified } : {}),
        };
        const bodyTerminal =
          priorClassified?.appErrorKind === "billing_exhausted" ||
          priorClassified?.appErrorKind === "auth_failed";
        const hardStopStatus =
          response.status === 401 ||
          response.status === 402 ||
          response.status === 403 ||
          bodyTerminal;
        const statusRetryable = hardStopStatus
          ? false
          : shouldRetryHeader === "true"
            ? true
            : shouldRetryHeader === "false"
              ? false
              : isRetryableHttpStatus(response.status);
        const retryIndex = transportErrorCount;
        transportErrorCount += 1;
        const attempt = transportErrorCount;
        const maxRetries = merged.maxRetries ?? defaults.maxRetries;
        const maxRetryDelayMs = merged.maxRetryDelayMs ?? defaults.maxRetryDelayMs;
        const delayMs = estimateProviderBackoffMs(retryIndex, retryAfterMs);
        const errorKind =
          priorClassified !== undefined && priorClassified.errorKind !== "unknown"
            ? priorClassified.errorKind
            : classifyHttpStatusErrorKind(response.status);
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
        const sdkWouldRetry =
          maxRetries > 0 &&
          (shouldRetryHeader === "true" ||
            (shouldRetryHeader !== "false" && isRetryableHttpStatus(response.status)) ||
            responseModel.api === "openai-codex-responses");
        if (hardStopStatus && sdkWouldRetry) {
          terminalHttpStop.abort();
        }
      }
      await installedOnResponse?.(response, responseModel);
    };
    const attachFailureMeta = (message: AssistantMessage, thrown?: unknown) => {
      if (streamFailureMeta.has(message)) return;
      const diag = extractDiagnosticFailureMeta(message);
      const fromThrown = thrown !== undefined ? extractThrownErrorMeta(thrown) : {};
      const httpStatus = lastErrorResponse?.status ?? diag.httpStatus ?? fromThrown.httpStatus;
      const providerErrorCode =
        diag.providerErrorCode ??
        lastErrorResponse?.classified?.providerErrorCode ??
        fromThrown.providerErrorCode;
      const providerErrorType = diag.providerErrorType ?? fromThrown.providerErrorType;
      const bodyMessage = lastErrorResponse?.bodyMessage;
      const retryAfterMs = lastErrorResponse?.retryAfterMs;
      const shouldRetryHeader = lastErrorResponse?.shouldRetryHeader;
      const abortedByTerminalHttp = terminalHttpStop.signal.aborted;
      if (
        httpStatus === undefined &&
        providerErrorCode === undefined &&
        providerErrorType === undefined &&
        bodyMessage === undefined &&
        retryAfterMs === undefined &&
        shouldRetryHeader === undefined &&
        !abortedByTerminalHttp
      ) {
        return;
      }
      streamFailureMeta.set(message, {
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(providerErrorCode !== undefined ? { providerErrorCode } : {}),
        ...(providerErrorType !== undefined ? { providerErrorType } : {}),
        ...(bodyMessage !== undefined ? { bodyMessage } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(shouldRetryHeader !== undefined ? { shouldRetryHeader } : {}),
        ...(abortedByTerminalHttp ? { abortedByTerminalHttp: true } : {}),
      });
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
    const signalParts: AbortSignal[] = [runawayStop.signal, terminalHttpStop.signal];
    if (merged.signal) signalParts.unshift(merged.signal);
    merged.signal = AbortSignal.any(signalParts);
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
        onFailureMessage: (message) => {
          attachFailureMeta(message);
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
      attachFailureMeta(message, error);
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
