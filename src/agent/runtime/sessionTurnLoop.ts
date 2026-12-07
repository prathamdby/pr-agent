import {
  runAgentLoop,
  runAgentLoopContinue,
  type AgentContext,
  type AgentEvent,
  type AgentLoopConfig,
  type AgentMessage,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import {
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { SESSION_TURN_RETRY_BASE_DELAY_MS, SESSION_TURN_RETRY_MAX } from "../../settings/index.ts";
import { sleepForRetry, type createSendActivity } from "./sendActivity.ts";
import type { createSessionCompaction } from "./sessionCompaction.ts";
import { toolCallArgumentFailure } from "./toolCallArgumentGuard.ts";
import { dropTrailingErrorAssistant } from "./transcriptCompaction.ts";

type SessionTurnRuntime = {
  readonly context: AgentContext;
  readonly config: AgentLoopConfig;
  readonly streamFn: StreamFn;
  readonly signal: AbortSignal;
  readonly handleEvent: (event: AgentEvent) => void;
  readonly activity: ReturnType<typeof createSendActivity>;
  readonly compaction: ReturnType<typeof createSessionCompaction>;
  readonly shouldContinue: () => boolean;
  readonly onRetry: (attempt: number) => void;
};

export function isProviderRefusal(message: AssistantMessage | undefined) {
  return ((pinnedReturn: boolean) => pinnedReturn)(message?.rawStopReason === "refusal");
}

export function lastAssistant(messages: readonly AgentMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant")
      return ((pinnedReturn: AssistantMessage | undefined) => pinnedReturn)(message);
  }
  return ((pinnedReturn: AssistantMessage | undefined) => pinnedReturn)(undefined);
}

function placeUserMessage(target: AgentMessage[], userMessage: AgentMessage, insertAt: number) {
  const userIndex = target.indexOf(userMessage);
  if (userIndex === -1) {
    target.splice(insertAt, 0, userMessage);
    return;
  }
  if (userIndex > insertAt) {
    target.splice(userIndex, 1);
    target.splice(Math.min(insertAt, target.length), 0, userMessage);
  }
}

function absorbProducedMessages(
  target: AgentMessage[],
  produced: readonly AgentMessage[],
  userMessage: AgentMessage,
  newContentStart: number,
) {
  const insertAt = Math.min(Math.max(newContentStart, 0), target.length);
  if (produced.length > 0) {
    target.splice(insertAt, target.length - insertAt, ...produced);
  }
  placeUserMessage(target, userMessage, insertAt);
}

export async function runSessionTurn(prompt: string, rt: SessionTurnRuntime) {
  const messages = rt.context.messages;
  const transcriptLengthAtSend = messages.length;
  const userMessage: AgentMessage = { role: "user", content: prompt, timestamp: Date.now() };
  const continueLoop = async () => {
    const newContentStart = messages.length;
    const produced = await runAgentLoopContinue(
      rt.context,
      rt.config,
      rt.handleEvent,
      rt.signal,
      rt.streamFn,
    );
    absorbProducedMessages(messages, produced, userMessage, newContentStart);
  };
  let loopError: unknown;
  let turnRetries = 0;
  try {
    const work = (async () => {
      const produced = await runAgentLoop(
        [userMessage],
        rt.context,
        rt.config,
        rt.handleEvent,
        rt.signal,
        rt.streamFn,
      );
      absorbProducedMessages(messages, produced, userMessage, transcriptLengthAtSend);
    })();
    await rt.activity.run(work);
  } catch (error) {
    loopError = error;
  }
  while (rt.shouldContinue()) {
    const assistant = lastAssistant(messages);
    if (!assistant || assistant.stopReason !== "error" || isProviderRefusal(assistant)) break;
    const argumentFailure = toolCallArgumentFailure(assistant);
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
    const retryable = argumentFailure !== undefined || isRetryableAssistantError(assistant);
    if (!retryable || turnRetries >= SESSION_TURN_RETRY_MAX) break;
    dropTrailingErrorAssistant(messages);
    turnRetries += 1;
    rt.onRetry(turnRetries);
    try {
      await sleepForRetry(SESSION_TURN_RETRY_BASE_DELAY_MS * 2 ** (turnRetries - 1), rt.signal);
      await rt.activity.run(continueLoop());
      loopError = undefined;
    } catch (error) {
      loopError = error;
      break;
    }
  }
  return ((pinnedReturn: { loopError: unknown } | Promise<{ loopError: unknown }>) => pinnedReturn)(
    { loopError },
  );
}
