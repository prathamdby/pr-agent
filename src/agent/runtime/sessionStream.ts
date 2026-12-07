import {
  contentText,
  createAssistantMessageEventStream,
  getCurrentTools,
  normalizeContext,
  type AssistantMessage,
  type Context,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type Usage,
  type Api,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { errorMessage } from "../../errors/errorMessage.ts";
import { logWarn } from "../../evlog.ts";
import { specialistSharedPrefix } from "../../prompts/shared/prefix.ts";
import {
  comparePromptCacheSections,
  promptCacheSections,
  splitAnthropicSystemBlocks,
  systemPromptStartsWithSpecialistPrefix,
  type PromptCacheBreak,
  type PromptCacheRetention,
  type PromptCacheSections,
} from "./promptCachePolicy.ts";
import { guardToolCallArguments } from "./toolCallArgumentGuard.ts";

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export type SessionStreamDefaults = {
  readonly cacheRetention: PromptCacheRetention;
  readonly sessionId: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxRetryDelayMs: number;
  readonly recordCacheBreak?: (observed: PromptCacheBreak) => void;
};

export type SessionStream = {
  readonly streamFn: StreamFn;
  readonly getLastOptions: () => SimpleStreamOptions | undefined;
  readonly getAttempts: () => number;
};

function failureMessage(
  model: Model<Api>,
  stopReason: "error" | "aborted",
  reason: string,
  usage = EMPTY_USAGE,
) {
  return ((pinnedReturn: AssistantMessage) => pinnedReturn)({
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason,
    errorMessage: reason,
    timestamp: Date.now(),
  });
}

function requestSystemText(context: Context) {
  if (typeof context.systemPrompt === "string" && context.systemPrompt.length > 0) {
    return ((pinnedReturn: string) => pinnedReturn)(context.systemPrompt);
  }
  for (const message of context.messages) {
    if (message.role === "system")
      return ((pinnedReturn: string) => pinnedReturn)(contentText(message.content));
  }
  return ((pinnedReturn: string) => pinnedReturn)("");
}

function encodeFailureStream(model: Model<Api>, stopReason: "error" | "aborted", error: unknown) {
  const message = failureMessage(model, stopReason, errorMessage(error));
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "error", reason: stopReason, error: message });
  stream.end(message);
  return ((pinnedReturn: ReturnType<typeof createAssistantMessageEventStream>) => pinnedReturn)(
    stream,
  );
}

export function createSessionStreamFn(models: Models, defaults: SessionStreamDefaults) {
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
      return guardToolCallArguments({
        stream: models.streamSimple(model, context, merged),
        toolNames: new Set(
          getCurrentTools(normalizeContext(context).messages).map((tool) => tool.name),
        ),
        stop: (error) => runawayStop.abort(error),
        failure: (error, usage) =>
          failureMessage(
            model,
            merged.signal?.aborted ? "aborted" : "error",
            errorMessage(error),
            usage,
          ),
        onRunaway: (runaway) =>
          logWarn("tool_call_arguments_exceeded", {
            provider: model.provider,
            model: model.id,
            ...runaway,
          }),
      });
    } catch (error) {
      const aborted = merged.signal.aborted;
      return encodeFailureStream(model, aborted ? "aborted" : "error", error);
    }
  };
  return ((pinnedReturn: SessionStream) => pinnedReturn)({
    streamFn,
    getLastOptions: () => lastOptions,
    getAttempts: () => attempts,
  });
}
