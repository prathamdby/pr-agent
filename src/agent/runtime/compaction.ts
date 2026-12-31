import type { AgentLoopConfig, AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
  contentText,
  getSupportedThinkingLevels,
  normalizeContext,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import { errorCode, errorMessage } from "../../errors/appError.ts";
import { classifyFailure, classifiedFailureLogFields } from "../../errors/classifiedFailure.ts";
import { logWarn } from "../../evlog.ts";
import { createProviderAppError, isNonRetryableProviderError } from "../providers.ts";
import { providerStreamFailureMeta } from "./sessionStream.ts";
import {
  CONTEXT_SATURATION_WARN_RATIO,
  SESSION_OVERFLOW_COMPACT_MAX,
} from "../../settings/index.ts";
import {
  SUMMARIZATION_SYSTEM_PROMPT,
  renderCompactedWorkingMemory,
  renderCompactionUserPrompt,
} from "../../prompts/featurePrompts.ts";
import type { SessionTrace } from "./sessionTrace.ts";
import { clampThinkingLevel, type CompactionPolicy, type ThinkingLevel } from "./types.ts";

const COMPACTION_RESERVE_TOKENS = 16_384;
const COMPACTION_KEEP_RECENT_TOKENS = 20_000;

export function compactionThresholds(contextWindow: number): {
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
} {
  const reserveTokens =
    contextWindow > COMPACTION_RESERVE_TOKENS
      ? COMPACTION_RESERVE_TOKENS
      : Math.floor(contextWindow * 0.25);
  const available = Math.max(1, contextWindow - reserveTokens);
  const keepRecentTokens =
    available >= COMPACTION_KEEP_RECENT_TOKENS
      ? COMPACTION_KEEP_RECENT_TOKENS
      : Math.max(1, Math.floor(available * 0.5));
  return { reserveTokens, keepRecentTokens };
}
const ESTIMATED_IMAGE_CHARS = 4_800;

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) || "undefined";
  } catch {
    return "[unserializable]";
  }
}

function contextTokens(usage: {
  readonly totalTokens: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}): number {
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

function assistantUsage(message: AgentMessage) {
  if (message.role !== "assistant" || !("usage" in message)) return undefined;
  if (message.stopReason === "aborted" || message.stopReason === "error") return undefined;
  if (contextTokens(message.usage) <= 0) return undefined;
  return message.usage;
}

function estimateTokens(message: AgentMessage): number {
  if (message.role === "user" || message.role === "toolResult") {
    const content = message.content;
    if (typeof content === "string") return Math.ceil(content.length / 4);
    let chars = 0;
    for (const block of content) {
      if (block.type === "text" && block.text) chars += block.text.length;
      else if (block.type === "image") chars += ESTIMATED_IMAGE_CHARS;
    }
    return Math.ceil(chars / 4);
  }
  if (message.role !== "assistant") return 0;
  let chars = 0;
  for (const block of message.content) {
    if (block.type === "text") chars += block.text.length;
    else if (block.type === "thinking") chars += block.thinking.length;
    else chars += block.name.length + safeJsonStringify(block.arguments).length;
  }
  return Math.ceil(chars / 4);
}

function estimateContextTokens(messages: readonly AgentMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const usage = message ? assistantUsage(message) : undefined;
    if (usage) {
      let trailing = 0;
      for (const m of messages.slice(index + 1)) trailing += estimateTokens(m);
      return contextTokens(usage) + trailing;
    }
  }
  return messages.reduce((total, message) => total + estimateTokens(message), 0);
}

function serializeForSummary(messages: readonly AgentMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text =
        typeof message.content === "string" ? message.content : contentText(message.content);
      lines.push(`User: ${text}`);
    } else if (message.role === "assistant") {
      const text = contentText(message.content);
      if (text) lines.push(`Assistant: ${text}`);
    } else if (message.role === "toolResult") {
      lines.push(`Tool ${message.toolName}: ${contentText(message.content)}`);
    }
  }
  return lines.join("\n");
}

export function findSafeCutIndex(
  messages: readonly AgentMessage[],
  keepRecentTokens: number,
): number {
  if (messages.length === 0) return 0;
  let tokens = 0;
  let index = messages.length;
  while (index > 0) {
    const previous = messages[index - 1];
    if (!previous) break;
    const nextTokens = tokens + estimateTokens(previous);
    if (tokens > 0 && nextTokens > keepRecentTokens) break;
    tokens = nextTokens;
    index -= 1;
  }
  while (index < messages.length && messages[index]?.role === "toolResult") {
    index -= 1;
    if (index < 0) return 0;
  }
  return Math.max(0, index);
}

async function summarizeMessages(
  messages: readonly AgentMessage[],
  model: Model<Api>,
  streamFn: StreamFn,
  signal: AbortSignal | undefined,
  thinkingCeiling: ThinkingLevel,
  trace?: SessionTrace,
  onStreamEvent?: () => void,
): Promise<string | undefined> {
  const conversationText = serializeForSummary(messages);
  if (conversationText.length === 0) return undefined;
  const reasoning = clampThinkingLevel("low", thinkingCeiling);
  const promptText = renderCompactionUserPrompt(conversationText);
  const maxTokens = Math.min(
    Math.floor(0.8 * COMPACTION_RESERVE_TOKENS),
    model.maxTokens > 0 ? model.maxTokens : 16_384,
  );
  try {
    trace?.beginCompaction(SUMMARIZATION_SYSTEM_PROMPT, promptText);
    const stream = await streamFn(
      model,
      normalizeContext({
        systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: promptText }],
            timestamp: Date.now(),
          },
        ],
      }),
      {
        maxTokens,
        cacheRetention: "none",
        signal,
        ...(reasoning !== "off" && getSupportedThinkingLevels(model).includes(reasoning)
          ? { reasoning }
          : {}),
      },
    );
    if (onStreamEvent) {
      void (async () => {
        for await (const streamEvent of stream) {
          void streamEvent;
          onStreamEvent();
        }
      })().catch((error: unknown) => {
        logWarn("session_compaction_stream_failed", {
          provider: model.provider,
          model: model.id,
          errorName: error instanceof Error ? error.name : undefined,
          errorCode: errorCode(error),
          message: errorMessage(error),
        });
      });
    }
    const response = await stream.result();
    trace?.endCompaction(response);
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      const meta = providerStreamFailureMeta(response);
      const appError =
        response.stopReason === "error" || meta?.abortedByTerminalHttp
          ? createProviderAppError({
              httpStatus: meta?.httpStatus,
              providerErrorCode: meta?.providerErrorCode,
              providerErrorType: meta?.providerErrorType,
              message:
                response.errorMessage?.trim() ||
                (meta?.httpStatus !== undefined
                  ? `HTTP ${meta.httpStatus}`
                  : "Provider compaction failed"),
              provider: model.provider,
              model: model.id,
            })
          : undefined;
      logWarn("session_compaction_summarize_failed", {
        provider: model.provider,
        model: model.id,
        stopReason: response.stopReason,
        ...(appError !== undefined
          ? classifiedFailureLogFields(
              classifyFailure(appError, { provider: model.provider, model: model.id }),
            )
          : response.errorMessage
            ? { message: response.errorMessage }
            : {}),
      });
      if (appError !== undefined && isNonRetryableProviderError(appError)) {
        throw appError;
      }
      return undefined;
    }
    const text = contentText(response.content).trim();
    if (text.length === 0) {
      logWarn("session_compaction_summarize_empty", {
        provider: model.provider,
        model: model.id,
      });
      return undefined;
    }
    return text;
  } catch (error) {
    trace?.endCompaction(undefined);
    if (isNonRetryableProviderError(error)) throw error;
    logWarn("session_compaction_summarize_failed", {
      provider: model.provider,
      model: model.id,
      errorName: error instanceof Error ? error.name : undefined,
      errorCode: errorCode(error),
      message: errorMessage(error),
    });
    return undefined;
  }
}

function thinkingBoundToPrefix(model: Model<Api>): boolean {
  const compat = model.compat;
  return (
    model.api === "anthropic-messages" &&
    compat != null &&
    "forceAdaptiveThinking" in compat &&
    compat.forceAdaptiveThinking === true
  );
}

function withoutThinking(message: AgentMessage): AgentMessage {
  if (message.role !== "assistant" || !message.content.some((part) => part.type === "thinking")) {
    return message;
  }
  return { ...message, content: message.content.filter((part) => part.type !== "thinking") };
}

export async function compactAgentMessages(params: {
  readonly trace?: SessionTrace;
  readonly messages: readonly AgentMessage[];
  readonly model: Model<Api>;
  readonly streamFn: StreamFn;
  readonly signal?: AbortSignal;
  readonly thinkingCeiling: ThinkingLevel;
  readonly onStreamEvent?: () => void;
}): Promise<AgentMessage[] | undefined> {
  let restStart = 0;
  while (restStart < params.messages.length && params.messages[restStart]?.role === "system") {
    restStart += 1;
  }
  const leadingSystem = params.messages.slice(0, restStart);
  const rest = params.messages.slice(restStart);
  const { keepRecentTokens } = compactionThresholds(params.model.contextWindow);
  const cut = findSafeCutIndex(rest, keepRecentTokens);
  if (cut <= 0) return undefined;
  const retained = thinkingBoundToPrefix(params.model)
    ? rest.slice(cut).map(withoutThinking)
    : rest.slice(cut);
  const summary = await summarizeMessages(
    rest.slice(0, cut),
    params.model,
    params.streamFn,
    params.signal,
    params.thinkingCeiling,
    params.trace,
    params.onStreamEvent,
  );
  if (!summary) return undefined;
  const summaryMessage: AgentMessage = {
    role: "user",
    content: renderCompactedWorkingMemory(summary),
    timestamp: Date.now(),
  };
  return [...leadingSystem, summaryMessage, ...retained];
}

export type ContextSaturationInfo = {
  readonly estimatedTokens: number;
  readonly effectiveWindow: number;
  readonly contextWindow: number;
  readonly reserveTokens: number;
  readonly utilizationPct: number;
};

export async function compactIfNeeded(params: {
  readonly trace?: SessionTrace;
  readonly messages: readonly AgentMessage[];
  readonly model: Model<Api>;
  readonly streamFn: StreamFn;
  readonly signal?: AbortSignal;
  readonly thinkingCeiling: ThinkingLevel;
  readonly onStreamEvent?: () => void;
  readonly onSaturationHigh?: (info: ContextSaturationInfo) => void;
}): Promise<AgentMessage[] | undefined> {
  const { reserveTokens } = compactionThresholds(params.model.contextWindow);
  const effectiveWindow = Math.max(1, params.model.contextWindow - reserveTokens);
  const estimatedTokens = estimateContextTokens(params.messages);
  if (estimatedTokens <= params.model.contextWindow - reserveTokens) {
    if (estimatedTokens >= Math.ceil(effectiveWindow * CONTEXT_SATURATION_WARN_RATIO)) {
      const info: ContextSaturationInfo = {
        estimatedTokens,
        effectiveWindow,
        contextWindow: params.model.contextWindow,
        reserveTokens,
        utilizationPct: Math.round((estimatedTokens / effectiveWindow) * 100),
      };
      if (params.onSaturationHigh) {
        params.onSaturationHigh(info);
      } else {
        logWarn("session_context_saturation_high", {
          provider: params.model.provider,
          model: params.model.id,
          ...info,
        });
      }
    }
    return undefined;
  }
  return compactAgentMessages(params);
}

export function dropTrailingErrorAssistant(messages: AgentMessage[]) {
  const last = messages[messages.length - 1];
  if (
    last?.role === "assistant" &&
    "stopReason" in last &&
    (last.stopReason === "error" || last.stopReason === "aborted")
  ) {
    messages.pop();
  }
}

export function createSessionCompaction(
  policy: CompactionPolicy,
  rt: {
    readonly model: AgentLoopConfig["model"];
    readonly streamFn: StreamFn;
    readonly signal: AbortSignal;
    readonly thinkingCeiling: ThinkingLevel;
    readonly onCompaction: (reason: "window" | "overflow") => void;
    readonly onCompactionProgress?: () => void;
    readonly isActive?: () => boolean;
    readonly trace?: SessionTrace;
  },
) {
  let overflowCompacts = 0;
  let saturationWarned = false;
  const active = () => (rt.isActive ? rt.isActive() : true);
  const compactOpts = (messages: readonly AgentMessage[]) => ({
    messages,
    model: rt.model,
    streamFn: rt.streamFn,
    signal: rt.signal,
    thinkingCeiling: rt.thinkingCeiling,
    trace: rt.trace,
    ...(rt.onCompactionProgress
      ? {
          onStreamEvent: () => {
            if (active()) rt.onCompactionProgress?.();
          },
        }
      : {}),
  });
  const prepareNextTurn: NonNullable<AgentLoopConfig["prepareNextTurn"]> = async ({ context }) => {
    if (!active()) return undefined;
    const compacted = await compactIfNeeded({
      ...compactOpts(context.messages),
      onSaturationHigh: (info) => {
        if (saturationWarned || !active()) return;
        saturationWarned = true;
        logWarn("session_context_saturation_high", {
          provider: rt.model.provider,
          model: rt.model.id,
          ...info,
        });
      },
    });
    if (!compacted || !active()) return undefined;
    saturationWarned = false;
    rt.onCompaction("window");
    const nextMessages = compacted.slice();
    rt.trace?.compacted(nextMessages);
    return { context: { ...context, messages: nextMessages } };
  };
  return {
    prepareNextTurn: policy.enabled ? prepareNextTurn : undefined,
    async recoverOverflow(messages: AgentMessage[]): Promise<boolean> {
      if (!active()) return false;
      if (overflowCompacts >= SESSION_OVERFLOW_COMPACT_MAX) {
        logWarn("session_overflow_recovery_exhausted", {
          provider: rt.model.provider,
          model: rt.model.id,
          overflowCompacts,
          maxOverflowCompacts: SESSION_OVERFLOW_COMPACT_MAX,
        });
        return false;
      }
      const candidate = messages.slice();
      dropTrailingErrorAssistant(candidate);
      const compacted = await compactAgentMessages(compactOpts(candidate));
      if (!compacted || !active()) return false;
      overflowCompacts += 1;
      saturationWarned = false;
      rt.onCompaction("overflow");
      messages.splice(0, messages.length, ...compacted);
      rt.trace?.compacted(compacted);
      return true;
    },
  };
}
