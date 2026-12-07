import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";

export const TOOL_CALL_ARGUMENTS_EXCEEDED = "Tool call arguments exceeded";

export type ToolCallArgumentRunaway = {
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

export function isToolCallArgumentRunaway(message: AssistantMessage) {
  return (
    message.stopReason === "error" &&
    message.errorMessage?.startsWith(TOOL_CALL_ARGUMENTS_EXCEEDED) === true
  );
}

export function guardToolCallArguments(params: {
  readonly stream: AssistantMessageEventStream;
  readonly maxArgumentChars: number;
  readonly stop: () => void;
  readonly failure: (reason: string) => AssistantMessage;
  readonly onRunaway: (runaway: ToolCallArgumentRunaway) => void;
}) {
  const guarded = createAssistantMessageEventStream();
  const sizes = new Map<number, ArgumentSize>();
  const fail = (reason: string) => {
    const message = params.failure(reason);
    guarded.push({ type: "error", reason: "error", error: message });
    guarded.end(message);
  };
  const forward = async () => {
    for await (const event of params.stream) {
      if (event.type === "toolcall_delta") {
        const size = sizes.get(event.contentIndex) ?? {
          chars: 0,
          whitespace: 0,
          run: 0,
          longestRun: 0,
        };
        measure(size, event.delta);
        sizes.set(event.contentIndex, size);
        if (size.chars > params.maxArgumentChars) {
          const block = event.partial.content[event.contentIndex];
          const toolName = block?.type === "toolCall" ? block.name : "unknown";
          params.stop();
          params.onRunaway({
            toolName,
            argumentChars: size.chars,
            whitespaceChars: size.whitespace,
            longestWhitespaceRun: size.longestRun,
          });
          fail(
            `${TOOL_CALL_ARGUMENTS_EXCEEDED} ${params.maxArgumentChars} characters in ${toolName}`,
          );
          return;
        }
      }
      guarded.push(event);
    }
    guarded.end(await params.stream.result());
  };
  void forward().catch((error: unknown) => {
    fail(error instanceof Error ? error.message : String(error));
  });
  return ((pinnedReturn: AssistantMessageEventStream) => pinnedReturn)(guarded);
}
