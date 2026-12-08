import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type ToolCall,
  type Usage,
} from "@earendil-works/pi-ai";
import { AppError } from "../../errors/appError.ts";
import {
  SESSION_CODE_MODE_ARGUMENT_MAX_CHARS,
  SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS,
} from "../../settings/index.ts";
import { CODE_MODE_EXECUTE_NAME } from "../codemode/types.ts";
import { isRecord } from "../../util/typeGuards.ts";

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

function isWhitespace(char: string) {
  return char === " " || char === "\n" || char === "\r" || char === "\t";
}

function measure(size: ArgumentSize, delta: string) {
  size.chars += delta.length;
  for (const char of delta) {
    if (isWhitespace(char)) {
      size.whitespace += 1;
      size.run += 1;
      if (size.run > size.longestRun) size.longestRun = size.run;
    } else {
      size.run = 0;
    }
  }
}

export function toolCallArgumentFailure(message: AssistantMessage) {
  return ((pinnedReturn: AppError | undefined) => pinnedReturn)(localFailures.get(message));
}

function argumentSize(
  delta: string,
  size: ArgumentSize = { chars: 0, whitespace: 0, run: 0, longestRun: 0 },
) {
  measure(size, delta);
  return ((pinnedReturn: ArgumentSize) => pinnedReturn)(size);
}

function argumentLimit(toolName: string | undefined) {
  return ((pinnedReturn: number) => pinnedReturn)(
    toolName === CODE_MODE_EXECUTE_NAME
      ? SESSION_CODE_MODE_ARGUMENT_MAX_CHARS
      : SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS,
  );
}

export function guardToolCallArguments(params: {
  readonly stream: AssistantMessageEventStream;
  readonly toolNames: ReadonlySet<string>;
  readonly stop: (error: AppError) => void;
  readonly failure: (error: unknown, usage?: Usage) => AssistantMessage;
  readonly onRunaway: (runaway: ToolCallArgumentRunaway) => void;
}) {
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
  const reject = (error: AppError, usage: Usage, runaway?: ToolCallArgumentRunaway) => {
    const message = params.failure(error, { ...usage, cost: { ...usage.cost } });
    localFailures.set(message, error);
    params.stop(error);
    if (runaway) params.onRunaway(runaway);
    fail(message);
  };
  const cutOff = (toolName: string | undefined, size: ArgumentSize, usage: Usage) => {
    reject(
      new AppError({
        domain: "provider",
        kind: "tool_call_arguments_exceeded",
        message: `Tool call arguments exceeded ${argumentLimit(toolName)} characters`,
      }),
      usage,
      {
        toolName: toolName ?? "unknown",
        argumentChars: size.chars,
        whitespaceChars: size.whitespace,
        longestWhitespaceRun: size.longestRun,
      },
    );
  };
  const checkFinal = (tool: ToolCall, usage: Usage) => {
    const args = encodeFinalArguments(tool.arguments);
    if (args === undefined) {
      reject(
        new AppError({
          domain: "provider",
          kind: "request_failed",
          message: "Final tool call arguments must be a JSON object.",
        }),
        usage,
      );
      return true;
    }
    const name = registeredName(tool);
    if (args.length <= argumentLimit(name)) return false;
    cutOff(name, argumentSize(args), usage);
    return true;
  };
  const forward = async () => {
    for await (const event of params.stream) {
      if (event.type === "toolcall_delta") {
        const size = argumentSize(event.delta, sizes.get(event.contentIndex));
        sizes.set(event.contentIndex, size);
        const block = event.partial.content[event.contentIndex];
        const name = registeredName(block?.type === "toolCall" ? block : undefined);
        if (size.chars > argumentLimit(name)) {
          cutOff(name, size, event.partial.usage);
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
    fail(params.failure(error));
  });
  return ((pinnedReturn: AssistantMessageEventStream) => pinnedReturn)(guarded);
}

function encodeFinalArguments(value: unknown) {
  if (!isRecord(value)) return undefined;
  try {
    const encoded = JSON.stringify(value);
    return encoded?.startsWith("{") ? encoded : undefined;
  } catch {
    return undefined;
  }
}
