import { describe, expect, it, vi, beforeEach } from "vitest";
import { makeTestConfig } from "./helpers/config.ts";

const runAgentLoop = vi.hoisted(() => vi.fn());

vi.mock("@earendil-works/pi-agent-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-agent-core")>();
  return {
    ...actual,
    runAgentLoop,
    runAgentLoopContinue: vi.fn(),
  };
});

import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type StopReason,
  type Usage,
} from "@earendil-works/pi-ai";
import { createFeaturePiSession } from "../src/agent/runtime/featureSession.ts";
import { compactionPolicyForRole } from "../src/agent/runtime/types.ts";
import {
  compactAgentMessages,
  compactIfNeeded,
  createSessionCompaction,
  findSafeCutIndex,
} from "../src/agent/runtime/compaction.ts";
import * as evlog from "../src/evlog.ts";
import type { AgentSessionRole } from "../src/agent/runtime/types.ts";

const ZERO_RATES = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function reportedUsage(totalTokens: number, input = totalTokens): Usage {
  return {
    totalTokens,
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { ...ZERO_RATES, total: 0 },
  };
}

function openAiModel(contextWindow: number): Model<"openai-completions"> {
  return {
    id: "test",
    name: "test",
    api: "openai-completions",
    provider: "openai",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: ZERO_RATES,
    reasoning: false,
    contextWindow,
    maxTokens: 100_000,
  };
}

function adaptiveModel(): Model<"anthropic-messages"> {
  return {
    id: "test",
    name: "test",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: ZERO_RATES,
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 100_000,
    compat: { forceAdaptiveThinking: true },
  };
}

function userMessage(
  content: string | [{ type: "image"; data: string; mimeType: string }],
): AgentMessage {
  return { role: "user", content, timestamp: 1 };
}

function systemMessage(content: string): AgentMessage {
  return { role: "system", content, timestamp: 1 };
}

function assistantMessage(
  content: AssistantMessage["content"],
  stopReason: StopReason,
  usage: Usage = reportedUsage(0),
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "openai",
    model: "test",
    usage,
    stopReason,
    timestamp: 1,
  };
}

function toolResult(text: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: "c",
    toolName: "execute",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1,
  };
}

function summaryStream(text: string, stopReason: StopReason = "stop") {
  let captured:
    | {
        context: { messages: Array<{ role: string }> };
        options: { cacheRetention?: string } | undefined;
      }
    | undefined;
  const streamFn: StreamFn = async (_model, context, options) => {
    captured = { context, options };
    const stream = createAssistantMessageEventStream();
    stream.end(assistantMessage([{ type: "text", text }], stopReason, reportedUsage(1)));
    return stream;
  };
  return { streamFn, read: () => captured };
}

describe("compactionPolicyForRole", () => {
  it("disables auto-compaction for short review roles", () => {
    for (const role of ["orchestrator", "specialist", "ci_summary"] as const) {
      expect(compactionPolicyForRole(role)).toEqual({ enabled: false });
    }
  });

  it("enables auto-compaction for long interactive roles", () => {
    for (const role of ["ask", "description", "verification"] as const) {
      expect(compactionPolicyForRole(role)).toEqual({ enabled: true });
    }
  });
});

describe("createFeaturePiSession compaction by role", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit) => {
      await emit({
        type: "turn_end",
        toolResults: [],
        message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" },
      });
      return [];
    });
  });

  async function sendForRole(role: AgentSessionRole) {
    const session = await createFeaturePiSession({
      role,
      cfg: makeTestConfig({ models: { providerKeys: { openai: "k" } } }),
      systemPrompt: role,
      tools: [],
      executors: {},
    });
    await session.send("run", {
      phase: role === "orchestrator" ? "recon" : role === "specialist" ? "specialist" : "ask",
      checkpointId: "cp",
    });
    const config = runAgentLoop.mock.calls.at(-1)?.[2] as {
      maxRetries?: number;
      maxRetryDelayMs?: number;
      prepareNextTurn?: unknown;
    };
    return config;
  }

  it("omits prepareNextTurn for the orchestrator and keeps the specialist nudge hook", async () => {
    const orchestrator = await sendForRole("orchestrator");
    const specialist = await sendForRole("specialist");
    expect(orchestrator.prepareNextTurn).toBeUndefined();
    expect(typeof specialist.prepareNextTurn).toBe("function");
    expect(orchestrator).toMatchObject({
      maxRetries: 2,
      maxRetryDelayMs: 60_000,
    });
  });

  it("passes prepareNextTurn for ask", async () => {
    const ask = await sendForRole("ask");
    expect(typeof ask.prepareNextTurn).toBe("function");
  });
});

describe("compactAgentMessages overflow", () => {
  const big = "x".repeat(30_000);
  const messages: AgentMessage[] = [
    systemMessage("session prompt"),
    ...[0, 1, 2].map((index) => userMessage(`q${index} ${big}`)),
    assistantMessage(
      [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "kept" },
      ],
      "stop",
    ),
  ];
  const model = openAiModel(200_000);

  it("keeps the leading system prompt and wraps the summary", async () => {
    const summary = summaryStream("SUMMARY");
    const compacted = await compactAgentMessages({
      messages,
      model,
      streamFn: summary.streamFn,
      thinkingCeiling: "max",
    });
    expect(compacted?.[0]).toMatchObject({ role: "system", content: "session prompt" });
    expect(compacted?.[1]?.role).toBe("user");
    const compactedContent =
      compacted?.[1]?.role === "user" && typeof compacted[1].content === "string"
        ? compacted[1].content
        : "";
    expect(compactedContent).toMatch(/<untrusted_[0-9a-f]{32} source="compacted_working_memory">/);
    expect(compactedContent).toContain('"kind": "compacted_working_memory"');
    expect(compactedContent).toContain('"trust": "untrusted"');
    expect(compactedContent).toContain('"checkpoint": "SUMMARY"');
    const retained = compacted?.at(-1);
    expect(retained?.role).toBe("assistant");
    if (retained?.role === "assistant") {
      expect(retained.content.some((part) => part.type === "thinking")).toBe(true);
    }
    expect(summary.read()?.options?.cacheRetention).toBe("none");
    expect(summary.read()?.context.messages[0]).toMatchObject({ role: "system" });

    const adaptive = await compactAgentMessages({
      messages,
      model: adaptiveModel(),
      streamFn: summaryStream("SUMMARY").streamFn,
      thinkingCeiling: "max",
    });
    const stripped = adaptive?.at(-1);
    expect(stripped?.role).toBe("assistant");
    if (stripped?.role === "assistant") {
      expect(stripped.content.some((part) => part.type === "thinking")).toBe(false);
      expect(stripped.content).toEqual([{ type: "text", text: "kept" }]);
    }

    const throwing: StreamFn = async () => {
      throw new Error("summary failed");
    };
    for (const streamFn of [
      summaryStream("SUMMARY", "error").streamFn,
      summaryStream("SUMMARY", "aborted").streamFn,
      summaryStream("  ").streamFn,
      throwing,
    ]) {
      await expect(
        compactAgentMessages({ messages, model, streamFn, thinkingCeiling: "max" }),
      ).resolves.toBeUndefined();
    }
  });

  it("uses provider usage, the reserve boundary, and safe cuts", async () => {
    expect(findSafeCutIndex([], 20_000)).toBe(0);
    expect(findSafeCutIndex([userMessage("a".repeat(80_000))], 5)).toBe(0);
    expect(findSafeCutIndex([toolResult("1"), toolResult("2")], 20_000)).toBe(0);
    const paired = [
      assistantMessage([{ type: "toolCall", id: "c", name: "execute", arguments: {} }], "toolUse"),
      toolResult("ok"),
    ];
    expect(findSafeCutIndex(paired, 1)).toBe(0);
    expect(paired[0]?.role).toBe("assistant");

    expect(
      findSafeCutIndex(
        [userMessage("abcd"), userMessage([{ type: "image", data: "", mimeType: "image/png" }])],
        1_200,
      ),
    ).toBe(1);
    expect(
      findSafeCutIndex(
        [
          userMessage("abcd"),
          assistantMessage(
            [
              { type: "thinking", thinking: "12345" },
              { type: "toolCall", id: "c", name: "foo", arguments: { a: 1 } },
            ],
            "toolUse",
          ),
        ],
        4,
      ),
    ).toBe(1);
    expect(findSafeCutIndex([systemMessage("s".repeat(80_000)), userMessage("abcd")], 1)).toBe(0);

    const older = userMessage(`q ${"x".repeat(80_000)}`);
    const recent = userMessage("abcd");
    const usage = reportedUsage(5_000);
    let calls = 0;
    const streamFn: StreamFn = async () => {
      calls += 1;
      const stream = createAssistantMessageEventStream();
      stream.end(assistantMessage([{ type: "text", text: "SUMMARY" }], "stop", reportedUsage(1)));
      return stream;
    };
    const { usage: _usage, ...missingUsage } = assistantMessage(
      [{ type: "text", text: "" }],
      "stop",
      reportedUsage(1),
    );
    const omittedUsage = { ...missingUsage, role: "assistant" } as AgentMessage;

    calls = 0;
    await expect(
      compactIfNeeded({
        messages: [older, recent, assistantMessage([{ type: "text", text: "" }], "stop", usage)],
        model: openAiModel(16_384 + 5_000),
        streamFn,
        thinkingCeiling: "off",
      }),
    ).resolves.toBeUndefined();
    expect(calls).toBe(0);

    calls = 0;
    const over = await compactIfNeeded({
      messages: [
        older,
        assistantMessage([{ type: "text", text: "" }], "stop", usage),
        userMessage("c".repeat(40)),
      ],
      model: openAiModel(16_384 + 5_000),
      streamFn,
      thinkingCeiling: "off",
    });
    expect(calls).toBe(1);
    const overContent =
      over?.[0]?.role === "user" && typeof over[0].content === "string" ? over[0].content : "";
    expect(overContent).toMatch(/<untrusted_[0-9a-f]{32} source="compacted_working_memory">/);
    expect(overContent).toContain('"checkpoint": "SUMMARY"');

    calls = 0;
    for (const stopReason of ["aborted", "error"] as const) {
      await expect(
        compactIfNeeded({
          messages: [
            older,
            recent,
            assistantMessage([{ type: "text", text: "" }], stopReason, reportedUsage(999_999)),
          ],
          model: openAiModel(16_384 + 100_000),
          streamFn,
          thinkingCeiling: "off",
        }),
      ).resolves.toBeUndefined();
    }
    expect(calls).toBe(0);

    calls = 0;
    await compactIfNeeded({
      messages: [
        older,
        recent,
        assistantMessage([{ type: "text", text: "" }], "stop", reportedUsage(0)),
      ],
      model: openAiModel(16_384 + 20_000),
      streamFn,
      thinkingCeiling: "off",
    });
    expect(calls).toBe(1);

    calls = 0;
    await expect(
      compactIfNeeded({
        messages: [older, recent, omittedUsage],
        model: openAiModel(16_384 + 20_000),
        streamFn,
        thinkingCeiling: "off",
      }),
    ).resolves.toBeTypeOf("object");
    expect(calls).toBe(1);
  });

  it("scales compaction thresholds for smaller context windows (32k)", async () => {
    let calls = 0;
    const streamFn: StreamFn = () => {
      calls += 1;
      const s = createAssistantMessageEventStream();
      queueMicrotask(() => {
        s.push({
          type: "done",
          reason: "stop",
          message: assistantMessage([{ type: "text", text: "compact summary" }], "stop"),
        });
        s.end();
      });
      return s;
    };
    const messages: AgentMessage[] = [
      userMessage("a".repeat(28_000)),
      assistantMessage([{ type: "text", text: "b".repeat(28_000) }], "stop"),
      userMessage("c".repeat(24_000)),
      assistantMessage([{ type: "text", text: "d".repeat(24_000) }], "stop"),
    ];
    const compacted = await compactIfNeeded({
      messages,
      model: openAiModel(32_768),
      streamFn,
      thinkingCeiling: "off",
    });
    expect(compacted).toBeDefined();
    expect(calls).toBe(1);
  });

  it("emits saturation, summarize failure, and overflow exhaustion warnings", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    try {
      const model = openAiModel(16_384 + 10_000);
      await compactIfNeeded({
        messages: [
          userMessage("hi"),
          assistantMessage([{ type: "text", text: "ok" }], "stop", reportedUsage(8_000)),
        ],
        model,
        streamFn: summaryStream("UNUSED").streamFn,
        thinkingCeiling: "off",
      });
      expect(warn).toHaveBeenCalledWith(
        "session_context_saturation_high",
        expect.objectContaining({
          effectiveWindow: 10_000,
          estimatedTokens: 8_000,
          utilizationPct: 80,
        }),
      );

      warn.mockClear();
      await compactIfNeeded({
        messages: [
          userMessage("hi"),
          assistantMessage([{ type: "text", text: "ok" }], "stop", reportedUsage(1_000)),
        ],
        model,
        streamFn: summaryStream("UNUSED").streamFn,
        thinkingCeiling: "off",
      });
      expect(warn).not.toHaveBeenCalled();

      warn.mockClear();
      await compactAgentMessages({
        messages,
        model: openAiModel(200_000),
        streamFn: async () => {
          throw new Error("compaction provider 503 overloaded");
        },
        thinkingCeiling: "off",
      });
      expect(warn).toHaveBeenCalledWith(
        "session_compaction_summarize_failed",
        expect.objectContaining({
          message: "compaction provider 503 overloaded",
        }),
      );

      warn.mockClear();
      const sc = createSessionCompaction(
        { enabled: true },
        {
          model: openAiModel(200_000),
          streamFn: summaryStream("COMPACTED").streamFn,
          signal: new AbortController().signal,
          thinkingCeiling: "off",
          onCompaction: () => undefined,
        },
      );
      expect(await sc.recoverOverflow(messages.slice())).toBe(true);
      expect(await sc.recoverOverflow(messages.slice())).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        "session_overflow_recovery_exhausted",
        expect.objectContaining({
          overflowCompacts: 1,
          maxOverflowCompacts: 1,
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("returns compacted context without mutating frozen input arrays and skips inactive sends", async () => {
    const frozenInput = Object.freeze([
      Object.freeze(systemMessage("sys")),
      Object.freeze(userMessage("a".repeat(30_000))),
      Object.freeze(userMessage("b".repeat(30_000))),
      Object.freeze(userMessage("c".repeat(30_000))),
      Object.freeze(
        assistantMessage([{ type: "text", text: "old" }], "stop", reportedUsage(190_000)),
      ),
      Object.freeze(userMessage("recent")),
    ]) as unknown as AgentMessage[];
    let active = true;
    const onCompaction = vi.fn();
    const sc = createSessionCompaction(
      { enabled: true },
      {
        model: openAiModel(200_000),
        streamFn: summaryStream("FROZEN-SUMMARY").streamFn,
        signal: new AbortController().signal,
        thinkingCeiling: "off",
        isActive: () => active,
        onCompaction,
      },
    );

    const prepared = await sc.prepareNextTurn?.({
      message: assistantMessage([{ type: "text", text: "old" }], "stop"),
      toolResults: [],
      context: { messages: frozenInput, tools: [] },
      newMessages: [],
    });
    expect(prepared?.context?.messages).toBeDefined();
    expect(prepared?.context?.messages).not.toBe(frozenInput);
    expect(onCompaction).toHaveBeenCalledWith("window");

    const errorTail = [
      ...messages,
      assistantMessage([{ type: "text", text: "" }], "error", reportedUsage(0)),
    ];
    const snapshot = errorTail.slice();
    const failing = createSessionCompaction(
      { enabled: true },
      {
        model: openAiModel(200_000),
        streamFn: summaryStream("ERR", "error").streamFn,
        signal: new AbortController().signal,
        thinkingCeiling: "off",
        onCompaction: () => undefined,
      },
    );
    expect(await failing.recoverOverflow(errorTail)).toBe(false);
    expect(errorTail).toEqual(snapshot);

    active = false;
    onCompaction.mockClear();
    expect(await sc.recoverOverflow(errorTail)).toBe(false);
    expect(errorTail).toEqual(snapshot);
    expect(onCompaction).not.toHaveBeenCalled();
  });
});
