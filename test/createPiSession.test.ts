import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isRecord } from "../src/util/typeGuards.ts";
import type { Socket } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestConfig } from "./helpers/config.ts";

type LoopEmit = (event: {
  type: string;
  toolName?: string;
  toolResults?: unknown[];
  message?: {
    role: "assistant";
    stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted";
    errorMessage?: string;
    usage?: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      totalTokens: number;
      cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    };
    content: Array<
      | { type: "text"; text: string }
      | { type: "thinking"; thinking: string }
      | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
    >;
  };
}) => void | Promise<void>;

function makeToolResult(toolCallId: string, toolName: string) {
  return {
    role: "toolResult" as const,
    toolCallId,
    toolName,
    content: [{ type: "text" as const, text: "ok" }],
    isError: false,
    timestamp: Date.now(),
  };
}

function makeAssistant(
  text: string,
  extras: {
    stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted";
    errorMessage?: string;
    usage?: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      totalTokens: number;
      cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    };
    content?: Array<
      | { type: "text"; text: string }
      | { type: "thinking"; thinking: string }
      | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
    >;
  } = {},
) {
  return {
    role: "assistant" as const,
    content: extras.content ?? [{ type: "text" as const, text }],
    stopReason: extras.stopReason,
    errorMessage: extras.errorMessage,
    usage: extras.usage,
  };
}

function makeProviderErrorTurn(
  errorMessage: string,
  extras: { usage?: NonNullable<ReturnType<typeof makeAssistant>["usage"]> } = {},
) {
  return {
    type: "turn_end" as const,
    toolResults: [] as unknown[],
    message: makeAssistant("", {
      stopReason: "error",
      errorMessage,
      ...extras,
    }),
  };
}

const runAgentLoop = vi.hoisted(() => vi.fn());
const runAgentLoopContinue = vi.hoisted(() => vi.fn());

vi.mock("@earendil-works/pi-agent-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-agent-core")>();
  return {
    ...actual,
    runAgentLoop,
    runAgentLoopContinue,
  };
});

import type { Tool as PiTool } from "@earendil-works/pi-ai";
import type { AgentRunnerToolExecutor } from "../src/agent/providers.ts";
import {
  compactionPolicyForRole,
  createPiSession,
  DEFAULT_PROMPT_CACHE_POLICY,
  DEFAULT_THINKING_POLICY,
  DEFAULT_TOOL_POLICY,
  sessionCacheIdFromIdentity,
  specialistSharedCacheId,
} from "../src/agent/runtime/piSession.ts";
import * as coreToolsModule from "../src/agent/runtime/piSession.ts";
import { createSessionStreamFn } from "../src/agent/runtime/sessionStream.ts";
import { createBoundPolicyJudge } from "../src/review/publish/reviewPublish.ts";
import { buildSubmitFindingsReportPiTool } from "../src/review/orchestrator/orchestratorTools.ts";
import * as evlog from "../src/evlog.ts";
import type { ThinkingPolicy } from "../src/agent/runtime/types.ts";
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type AssistantMessage,
  type AssistantMessageEvent,
} from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { specialistSharedPrefix } from "../src/prompts/shared.ts";
import { isAppError } from "../src/errors/appError.ts";
import type { Config } from "../src/settings/index.ts";

const cfg = makeTestConfig({
  models: { providerKeys: { openai: "test-key" } },
  concurrency: { review: 1, ask: 3 },
});

const ASK_SEND_OPTS = { phase: "ask" as const, checkpointId: "test" };

async function createPiRunnerSession(params: {
  cfg: Config;
  cwd?: string;
  systemPrompt: string;
  tools: readonly PiTool[];
  executors: Record<string, AgentRunnerToolExecutor>;
  eventSink?: (event: {
    kind: string;
    failureCode?: string;
    end?: string;
    reason?: string;
    toolName?: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    totalTokens?: number;
  }) => void;
  role?: "ask" | "orchestrator" | "specialist";
  specialistId?: string;
  hostSignal?: AbortSignal;
  thinkingPolicy?: ThinkingPolicy;
}) {
  return createPiSession({
    role: params.role ?? "ask",
    ...(params.specialistId ? { specialistId: params.specialistId } : {}),
    primary: { provider: params.cfg.models.provider, model: params.cfg.models.model },
    thinkingPolicy: params.thinkingPolicy ?? DEFAULT_THINKING_POLICY,
    compactionPolicy: compactionPolicyForRole(params.role ?? "ask"),
    promptCachePolicy: DEFAULT_PROMPT_CACHE_POLICY,
    toolPolicy: DEFAULT_TOOL_POLICY,
    systemPrompt: params.systemPrompt,
    eventSink: params.eventSink ?? (() => undefined),
    cfg: params.cfg,
    tools: params.tools,
    executors: params.executors,
    ...(params.hostSignal ? { hostSignal: params.hostSignal } : {}),
  });
}

function lastLoopConfig() {
  const call = runAgentLoop.mock.calls.at(-1);
  if (!call) throw new Error("expected runAgentLoop call");
  return call[2] as {
    model: { id: string; provider: string; api: string };
    sessionId?: string;
    cacheRetention?: string;
    timeoutMs?: number;
    maxRetries?: number;
    maxRetryDelayMs?: number;
    prepareNextTurn?: unknown;
  };
}

function lastLoopContext() {
  const call = runAgentLoop.mock.calls.at(-1);
  if (!call) throw new Error("expected runAgentLoop call");
  return call[1] as {
    tools: Array<{
      name: string;
      executionMode?: string;
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
      ) => Promise<unknown>;
    }>;
  };
}

function lastLoopSignal() {
  const call = runAgentLoop.mock.calls.at(-1);
  if (!call) throw new Error("expected runAgentLoop call");
  return call[4] as AbortSignal | undefined;
}

function mockSuccessfulLoop(text = "ok") {
  runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
    await emit({
      type: "turn_end",
      toolResults: [],
      message: makeAssistant(text, { stopReason: "stop" }),
    });
    return [];
  });
}

describe("createPiSession models.json", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pr-agent-session-models-"));
    dirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSuccessfulLoop();
  });

  it("resolves a custom catalog model when modelsJsonPath is set", async () => {
    const path = join(tempDir(), "models.json");
    writeFileSync(
      path,
      JSON.stringify({
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            apiKey: "ollama",
            models: [{ id: "llama3.1:8b" }],
          },
        },
      }),
    );
    const session = await createPiRunnerSession({
      cfg: makeTestConfig({
        models: {
          jsonPath: path,
          provider: "ollama",
          model: "llama3.1:8b",
          api: "openai-completions",
          providerKeys: { openai: "test-key" },
        },
      }),
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await session.send("question", ASK_SEND_OPTS);
    expect(lastLoopConfig().model).toMatchObject({
      id: "llama3.1:8b",
      provider: "ollama",
      api: "openai-completions",
    });
  });

  it("resolves the built-in model when modelsJsonPath is null", async () => {
    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await session.send("question", ASK_SEND_OPTS);
    expect(lastLoopConfig().model).toMatchObject({
      id: "gpt-4o-mini",
      provider: "openai",
      api: "openai-responses",
    });
  });

  it("throws when models.json schema is invalid", async () => {
    const path = join(tempDir(), "models.json");
    writeFileSync(path, JSON.stringify({ providers: "nope" }));
    await expect(
      createPiRunnerSession({
        cfg: makeTestConfig({
          models: {
            jsonPath: path,
            provider: "ollama",
            model: "llama3.1:8b",
            providerKeys: { openai: "test-key" },
          },
        }),
        systemPrompt: "test",
        tools: [],
        executors: {},
      }),
    ).rejects.toThrow(/Invalid models\.json schema/);
  });
});

describe("createPiSession.send", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSuccessfulLoop();
  });

  it("returns terminal answer-turn text and ignores commentary from tool-using turns", async () => {
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit({
        type: "turn_end",
        toolResults: [{}],
        message: makeAssistant("I'll examine the PR.Now let me check files."),
      });
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("End-user summary and testing checklist."),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    const result = await runnerSession.send("question", ASK_SEND_OPTS);
    expect(result.text).toBe("End-user summary and testing checklist.");
    expect(result.end).toBe("completed");
    expect(result.prompt).toEqual({
      inputCharacters: "question".length,
      inputBytes: Buffer.byteLength("question", "utf8"),
    });
    expect(result.usage).toBeUndefined();
  });

  it("shares one underlying abort across concurrent callers", async () => {
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    const firstAbort = runnerSession.abort();
    const secondAbort = runnerSession.abort();
    await expect(Promise.all([firstAbort, secondAbort])).resolves.toEqual([undefined, undefined]);
  });

  it("returns exact usage when mocked turn events include provider token data", async () => {
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("Final answer.", {
          usage: {
            input: 20,
            output: 8,
            cacheRead: 5,
            cacheWrite: 0,
            totalTokens: 28,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    const result = await runnerSession.send("question", ASK_SEND_OPTS);
    expect(result.usage).toEqual({
      estimated: false,
      inputTokens: 20,
      outputTokens: 8,
      cacheReadTokens: 5,
      cacheWriteTokens: 0,
      totalTokens: 28,
    });
  });

  it("returns empty text when the tool-round budget stops before a terminal answer", async () => {
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit({
        type: "turn_end",
        toolResults: [{}],
        message: makeAssistant("I'll examine the PR."),
      });
      await emit({
        type: "turn_end",
        toolResults: [{}],
        message: makeAssistant("Let me check more files."),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    const result = await runnerSession.send("question", { ...ASK_SEND_OPTS, maxToolRounds: 2 });
    expect(result.text).toBe("");
    expect(result.end).toBe("tool_budget");
  });

  it("reports output_limit when the final assistant message stops on length", async () => {
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("Partial answer that was cut", { stopReason: "length" }),
      });
      return [];
    });
    const events: Array<{ kind: string; end?: string }> = [];
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
      eventSink: (event) => events.push(event),
    });
    const result = await runnerSession.send("question", ASK_SEND_OPTS);
    expect(result).toMatchObject({ text: "Partial answer that was cut", end: "output_limit" });
    expect(events.find((event) => event.kind === "completion")).toMatchObject({
      end: "output_limit",
    });
  });

  it("returns only text parts from a terminal turn with mixed content", async () => {
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("Visible answer.", {
          content: [
            { type: "thinking", thinking: "internal reasoning" },
            { type: "text", text: "Visible answer." },
            { type: "toolCall", id: "tc1", name: "listPullRequestFiles", arguments: {} },
          ],
        }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    const result = await runnerSession.send("question", ASK_SEND_OPTS);
    expect(result.text).toBe("Visible answer.");
  });

  it("serializes object tool results as compact JSON", async () => {
    const [tool] = coreToolsModule.toCoreTools(
      [{ name: "object", description: "object", parameters: { type: "object" } }],
      { object: async () => ({ answer: 42, nested: { ok: true } }) },
      undefined,
    );
    await expect(tool!.execute("tool-call-id", {}, undefined)).resolves.toMatchObject({
      content: [{ type: "text", text: '{"answer":42,"nested":{"ok":true}}' }],
    });
  });

  it("aborts and rejects when a prompt exceeds the configured timeout", async () => {
    runAgentLoop.mockImplementation(
      (_prompts, _context, _config, _emit: LoopEmit, signal?: AbortSignal) =>
        new Promise<never>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const runnerSession = await createPiRunnerSession({
      cfg: { ...cfg, provider: { ...cfg.provider, promptTimeoutMs: 20 } },
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await expect(runnerSession.send("question", ASK_SEND_OPTS)).rejects.toThrow(/timeout/i);
  });

  it("does not abort while the provider keeps streaming activity within the idle window", async () => {
    let loopEmit: LoopEmit | undefined;
    let resolveLoop: (() => void) | undefined;
    runAgentLoop.mockImplementation((_prompts, _context, _config, emit: LoopEmit) => {
      loopEmit = emit;
      return new Promise<never[]>((resolve) => {
        resolveLoop = () => resolve([]);
      });
    });
    const runnerSession = await createPiRunnerSession({
      cfg: { ...cfg, provider: { ...cfg.provider, promptTimeoutMs: 100 } },
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      const sendPromise = runnerSession.send("question", ASK_SEND_OPTS);
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(80);
        await loopEmit?.({ type: "message_update" });
      }
      await loopEmit?.({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("Final answer."),
      });
      resolveLoop?.();
      await expect(sendPromise).resolves.toEqual({
        text: "Final answer.",
        end: "completed",
        prompt: { inputCharacters: 8, inputBytes: 8 },
      });
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    } finally {
      setIntervalSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("terminates a send aborted while waiting on the loop signal", async () => {
    const retrySleepFired = vi.fn();
    runAgentLoop.mockImplementation(
      (_prompts, _context, _config, _emit: LoopEmit, signal?: AbortSignal) =>
        new Promise<never[]>((_, reject) => {
          const rejectOnAbort = () =>
            reject(Object.assign(new Error("Request aborted"), { name: "AbortError" }));
          signal?.addEventListener("abort", rejectOnAbort, { once: true });
          const retryTimer = setTimeout(() => {
            retrySleepFired();
          }, 2000);
          signal?.addEventListener("abort", () => clearTimeout(retryTimer), { once: true });
        }),
    );
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    vi.useFakeTimers();
    try {
      const sendPromise = runnerSession.send("question", ASK_SEND_OPTS);
      await vi.advanceTimersByTimeAsync(1000);
      expect(retrySleepFired).not.toHaveBeenCalled();
      await runnerSession.abort();
      await expect(sendPromise).rejects.toMatchObject({ code: "agent.session_aborted" });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(retrySleepFired).not.toHaveBeenCalled();
      expect(lastLoopSignal()?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createPiSession terminal provider outcomes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSuccessfulLoop();
  });

  it("rejects a resolved prompt that ends on an assistant error", async () => {
    const events: Array<{ kind: string; failureCode?: string }> = [];
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit(makeProviderErrorTurn("429 Too Many Requests: rate limit exceeded"));
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
      eventSink: (event) => events.push(event),
    });
    await expect(runnerSession.send("question", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.rate_limited",
      message: "429 Too Many Requests: rate limit exceeded",
    });
    expect(events.map((event) => event.kind)).toContain("failure");
    expect(events.map((event) => event.kind)).not.toContain("completion");
    expect(events.find((event) => event.kind === "failure")?.failureCode).toBe(
      "provider.rate_limited",
    );
    expect(JSON.stringify(events)).not.toMatch(/\b429\b/);
  });

  it("returns text after a 502 turn and a successful turn retry", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const events: Array<{ kind: string; attempt?: number; reason?: string }> = [];
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit(makeProviderErrorTurn("502 Bad Gateway"));
      return [];
    });
    runAgentLoopContinue.mockImplementation(async (_context, _config, emit: LoopEmit) => {
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("recovered answer", { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
      eventSink: (event) => events.push(event),
    });
    vi.useFakeTimers();
    try {
      const send = runnerSession.send("question", ASK_SEND_OPTS);
      await vi.advanceTimersByTimeAsync(250);
      await expect(send).resolves.toMatchObject({ text: "recovered answer" });
      expect(runAgentLoopContinue).toHaveBeenCalledTimes(1);
      expect(events.filter((event) => event.kind === "retry")).toEqual([
        expect.objectContaining({ kind: "retry", attempt: 1, reason: "server_error" }),
      ]);
      expect(warn).toHaveBeenCalledWith(
        "pi_session_provider_retry",
        expect.objectContaining({ layer: "turn", errorKind: "server_error", httpStatus: 502 }),
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("does not retry provider text that resembles a local tool argument cutoff", async () => {
    const message = "Tool call arguments exceeded 65536 characters in inspect_example";
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit(makeProviderErrorTurn(message));
      return [];
    });
    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    try {
      await expect(session.send("question", ASK_SEND_OPTS)).rejects.toMatchObject({
        code: "provider.request_failed",
        message,
      });
      expect(runAgentLoopContinue).not.toHaveBeenCalled();
    } finally {
      await session.dispose();
    }
  });

  it("rejects after exhausted retry error turns", async () => {
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit(makeProviderErrorTurn("502 Bad Gateway"));
      return [];
    });
    runAgentLoopContinue.mockImplementation(async (_context, _config, emit: LoopEmit) => {
      await emit(makeProviderErrorTurn("502 Bad Gateway"));
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await expect(runnerSession.send("question", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.request_failed",
      message: "502 Bad Gateway",
    });
  });

  it("wraps a directly rejected loop promise", async () => {
    runAgentLoop.mockImplementation(async () => {
      throw new Error("401 Unauthorized invalid api key");
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await expect(runnerSession.send("question", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.auth_failed",
      message: "401 Unauthorized invalid api key",
    });
  });

  it("prefers public cancellation over a retained error turn", async () => {
    let resolveLoop: (() => void) | undefined;
    let loopEmit: LoopEmit | undefined;
    runAgentLoop.mockImplementation((_prompts, _context, _config, emit: LoopEmit) => {
      loopEmit = emit;
      return new Promise<never[]>((resolve) => {
        resolveLoop = () => resolve([]);
      });
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    const sendPromise = runnerSession.send("question", ASK_SEND_OPTS);
    await loopEmit?.(makeProviderErrorTurn("502 Bad Gateway"));
    await runnerSession.abort();
    resolveLoop?.();
    const error = await sendPromise.catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "agent.session_aborted" });
  });

  it("keeps tool results between the assistant turns that produced them", async () => {
    const rolesAtLoopStart: string[][] = [];
    runAgentLoop.mockImplementation(async (prompts, context, _config, emit: LoopEmit) => {
      const messages = (context as { messages: Array<{ role: string }> }).messages;
      rolesAtLoopStart.push(messages.map((message) => message.role));
      if (runAgentLoop.mock.calls.length === 1) {
        const user = (prompts as Array<{ role: string }>)[0];
        const first = makeAssistant("I'll look.", {
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "c1", name: "readFile", arguments: {} }],
        });
        const toolResult = makeToolResult("c1", "readFile");
        const second = makeAssistant("done", { stopReason: "stop" });
        await emit({
          type: "turn_end",
          toolResults: [{}],
          message: first,
        });
        await emit({
          type: "turn_end",
          toolResults: [],
          message: second,
        });
        return [user, first, toolResult, second];
      }
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("later", { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await runnerSession.send("first", ASK_SEND_OPTS);
    await runnerSession.send("second", ASK_SEND_OPTS);
    expect(rolesAtLoopStart[1]).toEqual(["system", "user", "assistant", "toolResult", "assistant"]);
  });

  it("inserts each send prompt after prior assistant turns", async () => {
    const rolesAtLoopStart: string[][] = [];
    runAgentLoop.mockImplementation(async (_prompts, context, _config, emit: LoopEmit) => {
      const messages = (context as { messages: Array<{ role: string }> }).messages;
      rolesAtLoopStart.push(messages.map((message) => message.role));
      const n = runAgentLoop.mock.calls.length;
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant(`a${n}`, { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await runnerSession.send("first", ASK_SEND_OPTS);
    await runnerSession.send("second", ASK_SEND_OPTS);
    await runnerSession.send("third", ASK_SEND_OPTS);
    expect(rolesAtLoopStart[1]).toEqual(["system", "user", "assistant"]);
    expect(rolesAtLoopStart[2]).toEqual(["system", "user", "assistant", "user", "assistant"]);
  });

  it("seeds the system prompt as the leading system message", async () => {
    let seen: Array<{ role: string; content?: unknown }> | undefined;
    runAgentLoop.mockImplementation(async (_prompts, context, _config, emit: LoopEmit) => {
      seen = (context as { messages: Array<{ role: string; content?: unknown }> }).messages;
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("ok", { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await runnerSession.send("question", ASK_SEND_OPTS);
    expect(seen?.[0]).toMatchObject({ role: "system", content: "test" });
  });

  it("keeps the system prompt when converting the transcript for the provider", async () => {
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("ok", { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await runnerSession.send("question", ASK_SEND_OPTS);
    const config = runAgentLoop.mock.calls.at(-1)?.[2] as {
      convertToLlm: (messages: never) => Array<{ role: string }>;
    };
    const converted = config.convertToLlm([
      { role: "system", content: "sys", timestamp: Date.now() },
      { role: "user", content: "hi", timestamp: Date.now() },
      makeAssistant("answer", { stopReason: "stop" }),
      makeToolResult("c1", "readFile"),
    ] as never);
    expect(converted.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "toolResult",
    ]);
  });

  it("resets provider error state between successive sends", async () => {
    let sendCount = 0;
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      sendCount += 1;
      if (sendCount === 1) {
        await emit(makeProviderErrorTurn("502 Bad Gateway"));
        return [];
      }
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("second send ok", { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await expect(runnerSession.send("first", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.request_failed",
    });
    await expect(runnerSession.send("second", ASK_SEND_OPTS)).resolves.toMatchObject({
      text: "second send ok",
    });
  });

  it("rejects an unexpected provider aborted stopReason and drops it before the next send", async () => {
    let sendCount = 0;
    let secondSendRoles: string[] = [];
    runAgentLoop.mockImplementation(async (_prompts, context, _config, emit: LoopEmit) => {
      sendCount += 1;
      if (sendCount === 1) {
        await emit({
          type: "turn_end",
          toolResults: [],
          message: makeAssistant("", { stopReason: "aborted", errorMessage: "upstream reset" }),
        });
        return [];
      }
      secondSendRoles = context.messages.map((m: { role: string }) => m.role);
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("clean after abort", { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await expect(runnerSession.send("hello", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.request_failed",
    });
    await expect(runnerSession.send("retry", ASK_SEND_OPTS)).resolves.toMatchObject({
      text: "clean after abort",
    });
    expect(secondSendRoles).not.toContain("assistant");
  });

  it("rolls back orphaned multi-tool-call assistant messages when the loop throws mid-turn", async () => {
    let sendCount = 0;
    let secondSendMessages: Array<{ role: string }> = [];
    runAgentLoop.mockImplementation(async (_prompts, context, _config, emit: LoopEmit) => {
      sendCount += 1;
      if (sendCount === 1) {
        const assistant = {
          ...makeAssistant("", { stopReason: "toolUse" }),
          content: [
            { type: "toolCall" as const, id: "c1", name: "readWorkspaceFile", arguments: {} },
            { type: "toolCall" as const, id: "c2", name: "readWorkspaceFile", arguments: {} },
          ],
        };
        await emit({
          type: "turn_end",
          toolResults: [
            makeToolResult("c1", "readWorkspaceFile"),
            makeToolResult("c2", "readWorkspaceFile"),
          ],
          message: assistant,
        });
        throw new Error("mid-turn transport failure");
      }
      secondSendMessages = context.messages.map((m: { role: string }) => ({ role: m.role }));
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("clean recovery", { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await expect(runnerSession.send("first", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.request_failed",
    });
    await expect(runnerSession.send("second", ASK_SEND_OPTS)).resolves.toMatchObject({
      text: "clean recovery",
    });
    expect(secondSendMessages).toEqual([{ role: "system" }]);
  });

  it("restores the pre-send message snapshot without holes when compaction shortens history before a throw", async () => {
    let sendCount = 0;
    let thirdSendMessages: Array<{ role: string } | undefined> = [];
    runAgentLoop.mockImplementation(async (_prompts, context, _config, emit: LoopEmit) => {
      sendCount += 1;
      if (sendCount === 1) {
        const a1 = makeAssistant("ok1", { stopReason: "stop" });
        await emit({ type: "turn_end", toolResults: [], message: a1 });
        return [a1];
      }
      if (sendCount === 2) {
        context.messages.splice(0, context.messages.length, {
          role: "system",
          content: "compacted",
          timestamp: 2,
        });
        throw new Error("transport reset after compaction");
      }
      thirdSendMessages = [...context.messages] as Array<{ role: string } | undefined>;
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("ok3", { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await runnerSession.send("first", ASK_SEND_OPTS);
    await expect(runnerSession.send("second", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.request_failed",
    });
    await runnerSession.send("third", ASK_SEND_OPTS);
    expect(thirdSendMessages.every((m) => m !== undefined)).toBe(true);
    expect(thirdSendMessages.map((m) => m?.role)).toEqual(["system", "user", "assistant"]);
  });

  it("drops trailing error assistant message after a non-retryable failure", async () => {
    let sendCount = 0;
    let secondSendRoles: string[] = [];
    runAgentLoop.mockImplementation(async (_prompts, context, _config, emit: LoopEmit) => {
      sendCount += 1;
      if (sendCount === 1) {
        await emit(makeProviderErrorTurn("400 invalid_request_error"));
        return [];
      }
      secondSendRoles = context.messages.map((m: { role: string }) => m.role);
      await emit({
        type: "turn_end",
        toolResults: [],
        message: makeAssistant("recovered", { stopReason: "stop" }),
      });
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await expect(runnerSession.send("first", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.request_failed",
    });
    await expect(runnerSession.send("second", ASK_SEND_OPTS)).resolves.toMatchObject({
      text: "recovered",
    });
    expect(secondSendRoles).toEqual(["system"]);
  });

  it("keeps usage from error turns when the send later fails", async () => {
    const events: Array<{ kind: string }> = [];
    runAgentLoop.mockImplementation(async (_prompts, _context, _config, emit: LoopEmit) => {
      await emit(
        makeProviderErrorTurn("502 Bad Gateway", {
          usage: {
            input: 11,
            output: 3,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 14,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        }),
      );
      return [];
    });
    const runnerSession = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
      eventSink: (event) => events.push({ kind: event.kind }),
    });
    const error = await runnerSession
      .send("question", ASK_SEND_OPTS)
      .catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "provider.request_failed" });
    expect(events.map((event) => event.kind)).toContain("usage");
  });

  it("discards working history across rejected sends and ignores late callbacks after timeout", async () => {
    let callIndex = 0;
    let triggerLateTurnEnd: (() => Promise<void>) | undefined;
    const seenRequests: Array<Array<{ role: string; content: unknown }>> = [];
    runAgentLoop.mockImplementation(async (prompts, context, config, emit: LoopEmit) => {
      callIndex += 1;
      const messages = (context as { messages: Array<{ role: string; content: unknown }> })
        .messages;
      seenRequests.push(messages.map((m) => ({ role: m.role, content: m.content })));
      if (callIndex === 1) {
        const user = (prompts as Array<{ role: string; content: unknown }>)[0]!;
        const assistant = Object.freeze(makeAssistant("committed-answer", { stopReason: "stop" }));
        await emit({ type: "turn_end", toolResults: [], message: assistant });
        return [Object.freeze(user), assistant];
      }
      if (callIndex === 2) {
        const cfgObj = config as {
          beforeToolCall: (input: {
            assistantMessage: unknown;
            toolCall: { id: string; name: string; arguments: Record<string, unknown> };
            args: Record<string, unknown>;
            context: unknown;
          }) => Promise<{ block?: boolean; terminate?: boolean } | undefined>;
        };
        const dupAssistant = makeAssistant("", {
          stopReason: "toolUse",
          content: [
            { type: "toolCall", id: "dup", name: "readFile", arguments: {} },
            { type: "toolCall", id: "dup", name: "readFile", arguments: {} },
          ],
        });
        await cfgObj.beforeToolCall({
          assistantMessage: dupAssistant,
          toolCall: { id: "dup", name: "readFile", arguments: {} },
          args: {},
          context,
        });
        await emit({
          type: "turn_end",
          toolResults: [makeToolResult("dup", "readFile")],
          message: dupAssistant,
        });
        return [(prompts as unknown[])[0], dupAssistant, makeToolResult("dup", "readFile")];
      }
      if (callIndex === 3) {
        const refused = {
          ...makeAssistant("refused text", { stopReason: "stop" }),
          rawStopReason: "refusal",
        };
        await emit({ type: "turn_end", toolResults: [], message: refused });
        return [(prompts as unknown[])[0], refused];
      }
      if (callIndex === 4) {
        return await new Promise((resolve) => {
          triggerLateTurnEnd = async () => {
            const lateAssistant = makeAssistant("late-after-timeout", { stopReason: "stop" });
            await emit({ type: "turn_end", toolResults: [], message: lateAssistant });
            resolve([(prompts as unknown[])[0], lateAssistant]);
          };
        });
      }
      const recovered = makeAssistant("final-ok", { stopReason: "stop" });
      await emit({ type: "turn_end", toolResults: [], message: recovered });
      return [(prompts as unknown[])[0], recovered];
    });

    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "sys",
      tools: [],
      executors: {},
    });
    await expect(session.send("turn-1", ASK_SEND_OPTS)).resolves.toMatchObject({
      text: "committed-answer",
    });
    await expect(session.send("dup-send", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.protocol_invalid",
    });
    await expect(session.send("refused-send", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "provider.refusal",
    });
    await expect(
      session.send("timeout-send", { ...ASK_SEND_OPTS, deadlineMs: 15 }),
    ).rejects.toMatchObject({
      code: "pi.prompt_idle_timeout",
    });
    await triggerLateTurnEnd?.();
    await expect(session.send("turn-after-failures", ASK_SEND_OPTS)).resolves.toMatchObject({
      text: "final-ok",
    });

    const expectedCommitted = [
      { role: "system", content: "sys" },
      { role: "user", content: "turn-1" },
      { role: "assistant", content: [{ type: "text", text: "committed-answer" }] },
    ];
    expect(seenRequests[1]).toEqual(expectedCommitted);
    expect(seenRequests[2]).toEqual(expectedCommitted);
    expect(seenRequests[3]).toEqual(expectedCommitted);
    expect(seenRequests[4]).toEqual(expectedCommitted);
    await session.dispose();
  });

  it("rejects concurrent sends with a typed error without corrupting the active send", async () => {
    let releaseFirst: (() => void) | undefined;
    const seenContexts: string[][] = [];
    runAgentLoop.mockImplementation(async (prompts, context, _config, emit: LoopEmit) => {
      const messages = (context as { messages: Array<{ role: string }> }).messages;
      seenContexts.push(messages.map((m) => m.role));
      if (runAgentLoop.mock.calls.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      const assistant = makeAssistant("ok", { stopReason: "stop" });
      await emit({ type: "turn_end", toolResults: [], message: assistant });
      return [(prompts as unknown[])[0], assistant];
    });

    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "sys",
      tools: [],
      executors: {},
    });
    const first = session.send("first", ASK_SEND_OPTS);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(session.send("concurrent", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "runtime.session_send_in_progress",
    });
    releaseFirst?.();
    await expect(first).resolves.toMatchObject({ text: "ok" });
    await expect(session.send("second", ASK_SEND_OPTS)).resolves.toMatchObject({ text: "ok" });
    expect(seenContexts).toEqual([["system"], ["system", "user", "assistant"]]);
    await session.dispose();
  });

  it("rejects a pending send on dispose and discards its working transcript", async () => {
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    runAgentLoop.mockImplementation(
      async (prompts, _context, _config, emit: LoopEmit, signal?: AbortSignal) => {
        started?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        const late = makeAssistant("should-not-commit", { stopReason: "stop" });
        await emit({ type: "turn_end", toolResults: [], message: late });
        return [(prompts as unknown[])[0], late];
      },
    );

    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "sys",
      tools: [],
      executors: {},
    });
    const pending = session.send("in-flight", ASK_SEND_OPTS);
    await startedPromise;
    await session.dispose();
    await expect(pending).rejects.toMatchObject({ code: "runtime.session_disposed" });
    await expect(session.send("after-dispose", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "runtime.session_disposed",
    });
  });

  it("blocks late beforeToolCall invocations after send timeout or session disposal", async () => {
    type BeforeToolCallFn = (input: {
      assistantMessage: unknown;
      toolCall: { id: string; name: string; arguments: Record<string, unknown> };
      args: Record<string, unknown>;
      context: unknown;
    }) => Promise<{ block?: boolean; terminate?: boolean } | undefined>;
    let capturedBeforeToolCall: BeforeToolCallFn | undefined;
    let capturedContext: unknown;
    let started: (() => void) | undefined;
    let startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    runAgentLoop.mockImplementation(
      async (_prompts, context, config, _emit, signal?: AbortSignal) => {
        capturedBeforeToolCall = (config as { beforeToolCall: BeforeToolCallFn }).beforeToolCall;
        capturedContext = context;
        started?.();
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return [];
      },
    );

    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "sys",
      tools: [],
      executors: {},
    });
    await expect(
      session.send("timeout-send", { ...ASK_SEND_OPTS, deadlineMs: 15 }),
    ).rejects.toMatchObject({ code: "pi.prompt_idle_timeout" });
    const toolAssistant = makeAssistant("", {
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "late_1", name: "readFile", arguments: {} }],
    });
    await expect(
      capturedBeforeToolCall?.({
        assistantMessage: toolAssistant,
        toolCall: { id: "late_1", name: "readFile", arguments: {} },
        args: {},
        context: capturedContext,
      }),
    ).resolves.toMatchObject({ block: true, terminate: true });

    startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = session.send("dispose-send", ASK_SEND_OPTS);
    await startedPromise;
    await session.dispose();
    await expect(pending).rejects.toMatchObject({ code: "runtime.session_disposed" });
    await expect(
      capturedBeforeToolCall?.({
        assistantMessage: toolAssistant,
        toolCall: { id: "late_2", name: "readFile", arguments: {} },
        args: {},
        context: capturedContext,
      }),
    ).resolves.toMatchObject({ block: true, terminate: true });
  });

  it("discards working history on host cancellation without affecting later sends", async () => {
    let call = 0;
    const seenMessages: Array<Array<{ role: string; content: unknown }>> = [];
    runAgentLoop.mockImplementation(async (prompts, context, _config, emit: LoopEmit) => {
      call += 1;
      const messages = (context as { messages: Array<{ role: string; content: unknown }> })
        .messages;
      seenMessages.push(messages.map((m) => ({ role: m.role, content: m.content })));
      const assistant = makeAssistant(`reply-${call}`, { stopReason: "stop" });
      await emit({ type: "turn_end", toolResults: [], message: assistant });
      return [(prompts as unknown[])[0], assistant];
    });

    const host = new AbortController();
    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "sys",
      tools: [],
      executors: {},
      hostSignal: host.signal,
    });
    await session.send("committed", ASK_SEND_OPTS);
    host.abort();
    await expect(session.send("cancelled", ASK_SEND_OPTS)).rejects.toMatchObject({
      code: "agent.session_aborted",
    });
    expect(seenMessages[1]).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "committed" },
      { role: "assistant", content: [{ type: "text", text: "reply-1" }] },
    ]);
    await session.dispose();
  });
});

describe("createPiSession prompt cache identity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSuccessfulLoop();
  });

  it("uses a stable session id for the same role and model", async () => {
    const session = await createPiRunnerSession({
      cfg,
      cwd: "/tmp/pr-agent-cache-id",
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await session.send("question", ASK_SEND_OPTS);
    const expectedId = sessionCacheIdFromIdentity({
      role: "ask",
      provider: cfg.models.provider,
      model: cfg.models.model,
    });
    expect(lastLoopConfig().sessionId).toBe(expectedId);
    const second = await createPiRunnerSession({
      cfg,
      cwd: "/tmp/pr-agent-cache-id",
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await second.send("question", ASK_SEND_OPTS);
    expect(lastLoopConfig().sessionId).toBe(expectedId);
  });

  it("includes specialistId in the session cache identity", async () => {
    const session = await createPiSession({
      role: "specialist",
      specialistId: "correctness",
      primary: { provider: cfg.models.provider, model: cfg.models.model },
      thinkingPolicy: DEFAULT_THINKING_POLICY,
      compactionPolicy: compactionPolicyForRole("specialist"),
      promptCachePolicy: DEFAULT_PROMPT_CACHE_POLICY,
      toolPolicy: DEFAULT_TOOL_POLICY,
      systemPrompt: "specialist",
      eventSink: () => undefined,
      cfg,
      tools: [],
      executors: {},
    });
    await session.send("run", { phase: "specialist", checkpointId: "cp" });
    expect(lastLoopConfig().sessionId).toBe(
      sessionCacheIdFromIdentity({
        role: "specialist",
        specialistId: "correctness",
        provider: cfg.models.provider,
        model: cfg.models.model,
      }),
    );
  });

  it("uses the shared cache id when the system prompt starts with the specialist prefix", async () => {
    const events: Array<{ kind: string; specialistId?: string }> = [];
    const session = await createPiSession({
      role: "specialist",
      specialistId: "correctness",
      primary: { provider: cfg.models.provider, model: cfg.models.model },
      thinkingPolicy: DEFAULT_THINKING_POLICY,
      compactionPolicy: compactionPolicyForRole("specialist"),
      promptCachePolicy: DEFAULT_PROMPT_CACHE_POLICY,
      toolPolicy: DEFAULT_TOOL_POLICY,
      systemPrompt: `${specialistSharedPrefix}\n\nYou are the correctness specialist.`,
      eventSink: (event) => {
        events.push({ kind: event.kind, specialistId: event.specialistId });
      },
      cfg,
      tools: [],
      executors: {},
    });
    await session.send("run", { phase: "specialist", checkpointId: "cp" });
    expect(lastLoopConfig().sessionId).toBe(
      specialistSharedCacheId({
        role: "specialist",
        specialistId: "correctness",
        provider: cfg.models.provider,
        model: cfg.models.model,
      }),
    );
    expect(events.find((event) => event.kind === "completion")).toMatchObject({
      specialistId: "correctness",
    });
  });

  it("injects short cacheRetention on the loop config", async () => {
    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await session.send("question", ASK_SEND_OPTS);
    expect(lastLoopConfig()).toMatchObject({
      cacheRetention: "short",
      timeoutMs: cfg.provider.promptTimeoutMs,
    });
  });

  it("configures provider transport retry from validated config", async () => {
    const session = await createPiRunnerSession({
      cfg: {
        ...cfg,
        provider: { ...cfg.provider, retryMax: 4, maxRetryDelayMs: 45_000 },
      },
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await session.send("question", ASK_SEND_OPTS);
    expect(lastLoopConfig()).toMatchObject({
      maxRetries: 4,
      maxRetryDelayMs: 45_000,
    });
  });

  it("disables provider transport retry when the retry count is zero", async () => {
    const session = await createPiRunnerSession({
      cfg: { ...cfg, provider: { ...cfg.provider, retryMax: 0 } },
      systemPrompt: "test",
      tools: [],
      executors: {},
    });
    await session.send("question", ASK_SEND_OPTS);
    expect(lastLoopConfig()).toMatchObject({
      maxRetries: 0,
      maxRetryDelayMs: 60_000,
    });
  });

  it("stops a stream whose tool call arguments exceed the cap", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const streamSimple = vi.fn((_model, _context, _options: { signal?: AbortSignal }) => {
      const provider = createAssistantMessageEventStream();
      const partial = {
        ...makeAssistant("", { stopReason: "toolUse" }),
        content: [{ type: "toolCall", id: "call", name: "submit_specialist_brief", arguments: {} }],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      } as unknown as AssistantMessage;
      provider.push({ type: "start", partial });
      provider.push({ type: "toolcall_delta", contentIndex: 0, delta: '{"brief":"ok"', partial });
      for (let chunk = 0; chunk < 17; chunk += 1) {
        provider.push({
          type: "toolcall_delta",
          contentIndex: 0,
          delta: " ".repeat(4096),
          partial,
        });
      }
      return provider;
    });
    const { streamFn } = createSessionStreamFn({ streamSimple } as never, {
      cacheRetention: "short",
      sessionId: "sess",
      timeoutMs: 12,
      maxRetries: 0,
      maxRetryDelayMs: 1000,
    });
    const stream = await streamFn(
      { id: "m", provider: "openai", api: "openai-responses" } as never,
      normalizeContext({ messages: [], tools: [objectTool("submit_specialist_brief", "Submit")] }),
      {},
    );
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);
    const result = await stream.result();

    expect(streamSimple.mock.calls[0]?.[2].signal?.aborted).toBe(true);
    expect(events.filter((event) => event.type === "toolcall_delta")).toHaveLength(16);
    expect(events.at(-1)?.type).toBe("error");
    expect(result).toMatchObject({
      stopReason: "error",
      errorMessage: "Tool call arguments exceeded 65536 characters (got 65549, over by 13)",
    });
    expect(warn).toHaveBeenCalledWith("tool_call_arguments_exceeded", {
      provider: "openai",
      model: "m",
      toolName: "submit_specialist_brief",
      argumentChars: 65_549,
      whitespaceChars: 65_536,
      longestWhitespaceRun: 65_536,
    });
    warn.mockRestore();
  });

  it("merges short cacheRetention onto streamSimple options", async () => {
    const streamSimple = vi.fn((_model, _context, options) => ({
      options,
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({ done: true as const, value: undefined }),
        };
      },
      result: async () => undefined,
    }));
    const { streamFn, getLastOptions } = createSessionStreamFn({ streamSimple } as never, {
      cacheRetention: "short",
      sessionId: "sess",
      timeoutMs: 12,
      maxRetries: 2,
      maxRetryDelayMs: 1000,
    });
    await streamFn(
      { id: "m", provider: "openai", api: "openai-responses" } as never,
      normalizeContext({ messages: [] }),
      { maxTokens: 7, cacheRetention: "long" },
    );
    expect(getLastOptions()).toMatchObject({
      maxTokens: 7,
      cacheRetention: "short",
      sessionId: "sess",
      timeoutMs: 12,
      maxRetries: 2,
      maxRetryDelayMs: 1000,
    });
  });

  it("splits a prefixed Anthropic payload through the stream hook", async () => {
    const streamSimple = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        return { next: async () => ({ done: true as const, value: undefined }) };
      },
      result: async () => undefined,
    }));
    const { streamFn, getLastOptions } = createSessionStreamFn({ streamSimple } as never, {
      cacheRetention: "short",
      sessionId: "sess",
      timeoutMs: 12,
      maxRetries: 0,
      maxRetryDelayMs: 1000,
    });
    const model = { id: "m", provider: "anthropic", api: "anthropic-messages" } as never;
    const persona = "You are the security specialist.";
    const context = {
      systemPrompt: `${specialistSharedPrefix}\n\n${persona}`,
      messages: [],
    } as never;
    const tools = [{ name: "read" }];
    const messages = [{ role: "user" }];
    const payload = {
      system: [
        {
          type: "text",
          text: `${specialistSharedPrefix}\n\n${persona}`,
          cache_control: { type: "ephemeral" },
        },
      ],
      tools,
      messages,
    };
    await streamFn(model, context, {});
    const split = await getLastOptions()?.onPayload?.(payload, model);
    expect(split).toMatchObject({
      system: [
        { type: "text", text: specialistSharedPrefix, cache_control: { type: "ephemeral" } },
        { type: "text", text: persona, cache_control: { type: "ephemeral" } },
      ],
    });
    const splitRecord = split as { tools: unknown; messages: unknown };
    expect(splitRecord.tools).toBe(tools);
    expect(splitRecord.messages).toBe(messages);

    const prior = vi.fn(async () => undefined);
    await streamFn(model, context, { onPayload: prior });
    const chained = await getLastOptions()?.onPayload?.(payload, model);
    expect(prior).toHaveBeenCalledOnce();
    expect(chained).toMatchObject({
      system: [{ text: specialistSharedPrefix }, { text: persona }],
    });

    const replacement = { system: "kept" };
    const replacing = vi.fn(async () => replacement);
    await streamFn(model, context, { onPayload: replacing });
    expect(await getLastOptions()?.onPayload?.(payload, model)).toBe(replacement);

    const untouched = vi.fn(async (value: unknown) => value);
    await streamFn({ id: "m", provider: "openai", api: "openai-responses" } as never, context, {
      onPayload: untouched,
    });
    expect(getLastOptions()?.onPayload).toBe(untouched);
  });
});

describe("createPiSession tool contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSuccessfulLoop();
  });

  it("marks native mutation tools sequential and leaves reads unset", async () => {
    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [
        { name: "publish_thread", description: "publish", parameters: { type: "object" } },
        { name: "listChangedFiles", description: "list", parameters: { type: "object" } },
        { name: "publish_summary", description: "publish", parameters: { type: "object" } },
      ],
      executors: {
        publish_thread: async () => ({ ok: true }),
        listChangedFiles: async () => ({ files: [] }),
        publish_summary: async () => ({ accepted: true }),
      },
    });
    await session.send("question", ASK_SEND_OPTS);
    const defined = lastLoopContext().tools;
    expect(defined.find((tool) => tool.name === "publish_thread")?.executionMode).toBe(
      "sequential",
    );
    expect(defined.find((tool) => tool.name === "publish_summary")?.executionMode).toBe(
      "sequential",
    );
    expect(defined.find((tool) => tool.name === "listChangedFiles")?.executionMode).toBeUndefined();
  });

  it("forwards the loop abort signal into the executor context", async () => {
    let seen: AbortSignal | undefined;
    const session = await createPiRunnerSession({
      cfg,
      systemPrompt: "test",
      tools: [{ name: "execute", description: "run", parameters: { type: "object" } }],
      executors: {
        execute: async (_args, ctx) => {
          seen = ctx?.signal;
          return { ok: true };
        },
      },
    });
    await session.send("question", ASK_SEND_OPTS);
    const tool = lastLoopContext().tools.find((entry) => entry.name === "execute");
    const controller = new AbortController();
    controller.abort();
    await tool?.execute("tool-call-id", { code: "1" }, controller.signal);
    expect(seen?.aborted).toBe(true);
  });
});

const SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const SYS_MARKER = "SYS_MARKER_9f3";
const THINK_MARKER = "THINK_MARKER_9f3";
const TOOL_MARKER = "TOOL_OK_9f3";
const FEDERATION_TOKEN = "federation-token-must-not-leak";
const EXPLICIT_LAB_KEY = "explicit-lab-key";
const EXPLICIT_ANTHROPIC_KEY = "explicit-anthropic-key";

type InspectedRequest = {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly apiKey: string | undefined;
  readonly labPolicy: string | undefined;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly thinkingType: string | undefined;
  readonly hasSummaryPrefix: boolean;
  readonly hasSystemMarker: boolean;
  readonly hasThinkingMarker: boolean;
  readonly hasToolMarker: boolean;
  readonly hasCheckpointPrompt: boolean;
  readonly sawFederationToken: boolean;
  readonly rawBody: string;
};

type Loopback = {
  readonly origin: string;
  readonly requests: InspectedRequest[];
  close: () => Promise<void>;
};

const includesMarker: (value: unknown, marker: string) => boolean = (
  value: unknown,
  marker: string,
): boolean => {
  if (typeof value === "string") return value.includes(marker);
  if (Array.isArray(value)) return value.some((entry) => includesMarker(entry, marker));
  if (!isRecord(value)) return false;
  return Object.values(value).some((entry) => includesMarker(entry, marker));
};

function headerValue(headers: IncomingMessage["headers"], name: string): string | undefined {
  const value = headers[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function inspectRequest(
  path: string,
  headers: IncomingMessage["headers"],
  body: unknown,
  rawBody: string,
): InspectedRequest {
  const authorization = headerValue(headers, "authorization");
  const apiKey = headerValue(headers, "x-api-key");
  const effort =
    isRecord(body) && isRecord(body.output_config) && typeof body.output_config.effort === "string"
      ? body.output_config.effort
      : undefined;
  const thinkingType =
    isRecord(body) && isRecord(body.thinking) && typeof body.thinking.type === "string"
      ? body.thinking.type
      : undefined;
  const model = isRecord(body) && typeof body.model === "string" ? body.model : undefined;
  return {
    path,
    authorization,
    apiKey,
    labPolicy: headerValue(headers, "x-lab-policy"),
    model,
    effort,
    thinkingType,
    hasSummaryPrefix:
      includesMarker(body, SUMMARY_PREFIX) || includesMarker(body, "compacted_working_memory"),
    hasSystemMarker: includesMarker(body, SYS_MARKER),
    hasThinkingMarker: includesMarker(body, THINK_MARKER),
    hasToolMarker: includesMarker(body, TOOL_MARKER),
    hasCheckpointPrompt: includesMarker(body, "Write the checkpoint"),
    sawFederationToken:
      includesMarker(body, FEDERATION_TOKEN) ||
      authorization?.includes(FEDERATION_TOKEN) === true ||
      apiKey === FEDERATION_TOKEN,
    rawBody,
  };
}

function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", reject);
  });
}

function sse(events: readonly unknown[]): string {
  return events
    .map((event) => {
      if (isRecord(event) && typeof event.type === "string") {
        return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      }
      return `data: ${JSON.stringify(event)}\n\n`;
    })
    .join("");
}

function openAiText(text: string, finish = "stop", usage?: Record<string, unknown>): string {
  const chunks: unknown[] = [
    {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: "lab-model",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: "lab-model",
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    },
  ];
  return `${sse(chunks)}data: [DONE]\n\n`;
}

function openAiDuplicateToolIds(): string {
  const chunk = (delta: unknown) => ({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: "lab-model",
    choices: [{ index: 0, delta, finish_reason: null }],
  });
  return `${sse([
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "call_dup",
          type: "function",
          function: { name: "execute", arguments: "{}" },
        },
      ],
    }),
    chunk({
      tool_calls: [{ index: 1, type: "function", function: { name: "execute", arguments: "" } }],
    }),
    chunk({
      tool_calls: [{ index: 1, id: "call_dup", type: "function", function: { arguments: "{}" } }],
    }),
    {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: "lab-model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
  ])}data: [DONE]\n\n`;
}

function openAiTools(calls: readonly { id: string; name: string; arguments: string }[]): string {
  return `${sse([
    {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: "lab-model",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: calls.map((call, index) => ({
              index,
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            })),
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 1,
      model: "lab-model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
  ])}data: [DONE]\n\n`;
}

function anthropicMessage(params: {
  readonly model: string;
  readonly blocks: readonly Record<string, unknown>[];
  readonly stop: string;
  readonly inputTokens?: number;
}): string {
  const events: Record<string, unknown>[] = [
    {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: params.model,
        content: [],
        usage: { input_tokens: params.inputTokens ?? 0, output_tokens: 0 },
      },
    },
  ];
  params.blocks.forEach((block, index) => {
    if (block.type === "text" && typeof block.text === "string") {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "text", text: "" },
      });
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: block.text },
      });
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "thinking_delta", thinking: block.thinking },
      });
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "signature_delta", signature: "sig_test" },
      });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({
    type: "message_delta",
    delta: { stop_reason: params.stop },
    usage: { output_tokens: 0 },
  });
  events.push({ type: "message_stop" });
  return sse(events);
}

async function startLoopback(
  respond: (
    request: InspectedRequest,
    response: ServerResponse,
    index: number,
  ) => Promise<void> | void,
): Promise<Loopback> {
  const requests: InspectedRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    void (async () => {
      try {
        const raw = await readRequestBody(request);
        let body: unknown;
        if (raw.length > 0) {
          try {
            body = JSON.parse(raw) as unknown;
          } catch {
            body = undefined;
          }
        }
        const inspected = inspectRequest(request.url ?? "/", request.headers, body, raw);
        requests.push(inspected);
        await respond(inspected, response, requests.length - 1);
      } catch {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      }
    })();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback did not bind");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function writeCatalog(dir: string, providerId: string, provider: Record<string, unknown>): string {
  const path = join(dir, "models.json");
  writeFileSync(path, JSON.stringify({ providers: { [providerId]: provider } }));
  return path;
}

function objectTool(name: string, description: string): PiTool {
  return {
    name,
    description,
    parameters: { type: "object", properties: {}, additionalProperties: false },
  };
}

async function expectAppCode(work: Promise<unknown>, code: string) {
  try {
    await work;
  } catch (error) {
    expect(isAppError(error) ? error.code : error).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

describe("Pi 1.0 compatibility", () => {
  const dirs: string[] = [];
  let actualCore: typeof import("@earendil-works/pi-agent-core") | undefined;

  beforeAll(async () => {
    actualCore = await vi.importActual<typeof import("@earendil-works/pi-agent-core")>(
      "@earendil-works/pi-agent-core",
    );
  });

  beforeEach(() => {
    const core = actualCore;
    if (!core) throw new Error("Pi Core import was not ready");
    runAgentLoop.mockImplementation(core.runAgentLoop);
    runAgentLoopContinue.mockImplementation(core.runAgentLoopContinue);
  });

  afterEach(() => {
    runAgentLoop.mockReset();
    runAgentLoopContinue.mockReset();
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pr-agent-pi-compat-"));
    dirs.push(dir);
    return dir;
  }

  function labConfig(path: string, providerKeys?: Config["models"]["providerKeys"]): Config {
    return makeTestConfig({
      models: {
        jsonPath: path,
        provider: "lab",
        model: "lab-model",
        api: "openai-completions",
        providerKeys: providerKeys ?? { openai: "unused-openai-key" },
      },
      provider: { promptTimeoutMs: 30_000, retryMax: 0, maxRetryDelayMs: 1 },
    });
  }

  it("answers a text-only turn through a gateway that serves the model only with tools", async () => {
    const declaredTools = (request: InspectedRequest) => {
      const body: unknown = JSON.parse(request.rawBody);
      return isRecord(body) && Array.isArray(body.tools) ? body.tools : [];
    };
    const loop = await startLoopback((request, response, index) => {
      if (declaredTools(request).length === 0) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ error: { message: "model does not exist: lab-model-1214" } }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        index === 0
          ? openAiTools([{ id: "call_1", name: "text_reply_only", arguments: "{}" }])
          : openAiText('{"yes":["p0"]}'),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: "lab-key",
        models: [{ id: "lab-model" }],
      });
      const yes = await createBoundPolicyJudge(labConfig(path))([
        {
          id: "p0",
          file: "src/a.ts",
          startLine: 1,
          endLine: 1,
          severity: "P1",
          title: "Swallowed error",
          detail: "The catch block drops the error.",
          relativePath: ".pr-agent/errors.mdc",
          body: "Never swallow errors.",
        },
      ]);

      expect(yes).toEqual(["p0"]);
      expect(loop.requests).toHaveLength(2);
      expect(loop.requests.map((request) => declaredTools(request).length)).toEqual([1, 1]);
    } finally {
      await loop.close();
    }
  });

  it("resolves built-in and custom chat models without a type field", async () => {
    const builtin = await createPiRunnerSession({
      cfg: makeTestConfig(),
      systemPrompt: SYS_MARKER,
      tools: [],
      executors: {},
    });
    await builtin.dispose();
    const builtinModel = getBuiltinModels("openai").find((model) => model.id === "gpt-4o-mini");
    expect(builtinModel?.api).toBe("openai-responses");
    expect(builtinModel && "type" in builtinModel ? builtinModel.type : undefined).not.toBe(
      "image",
    );
    expect(builtinModel?.cost.input).toEqual(expect.any(Number));

    const loop = await startLoopback((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(openAiText("custom-ok"));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [
          { id: "lab-model", cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 } },
        ],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      const result = await session.send("hello", ASK_SEND_OPTS);
      expect(result.text).toBe("custom-ok");
      expect(loop.requests[0]?.model).toBe("lab-model");
      expect(loop.requests[0]?.path).toContain("chat/completions");
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("keeps an explicit API key and catalog headers ahead of env and federation", async () => {
    vi.stubEnv("LAB_API_KEY", "env-key-must-lose");
    vi.stubEnv("ANTHROPIC_FEDERATION_RULE_ID", "rule-must-not-win");
    vi.stubEnv("ANTHROPIC_ORGANIZATION_ID", "org-must-not-win");
    vi.stubEnv("ANTHROPIC_IDENTITY_TOKEN_FILE", join(tempDir(), "missing-token"));
    const loop = await startLoopback((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(openAiText("authed"));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        authHeader: true,
        headers: { "X-Lab-Policy": "keep" },
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      await session.send("hello", ASK_SEND_OPTS);
      const request = loop.requests[0];
      expect(request?.authorization).toBe(`Bearer ${EXPLICIT_LAB_KEY}`);
      expect(request?.labPolicy).toBe("keep");
      expect(request?.authorization).not.toContain("env-key-must-lose");
      expect(request?.sawFederationToken).toBe(false);
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("does not let Anthropic federation replace an explicit API key", async () => {
    const tokenPath = join(tempDir(), "token");
    writeFileSync(tokenPath, FEDERATION_TOKEN);
    vi.stubEnv("ANTHROPIC_FEDERATION_RULE_ID", "rule-must-not-win");
    vi.stubEnv("ANTHROPIC_ORGANIZATION_ID", "org-must-not-win");
    vi.stubEnv("ANTHROPIC_SERVICE_ACCOUNT_ID", "account-must-not-win");
    vi.stubEnv("ANTHROPIC_WORKSPACE_ID", "workspace-must-not-win");
    vi.stubEnv("ANTHROPIC_IDENTITY_TOKEN_FILE", tokenPath);
    vi.stubEnv("ANTHROPIC_API_KEY", "env-anthropic-must-lose");
    const originalFetch = globalThis.fetch;
    const loop = await startLoopback((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        anthropicMessage({
          model: "claude-haiku-4-5",
          blocks: [{ type: "text", text: "federation-checked" }],
          stop: "end_turn",
        }),
      );
    });
    globalThis.fetch = async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.anthropic.com")) {
        return originalFetch(url.replace("https://api.anthropic.com", loop.origin), init);
      }
      return originalFetch(input, init);
    };
    try {
      const session = await createPiRunnerSession({
        cfg: makeTestConfig({
          models: {
            provider: "anthropic",
            model: "claude-haiku-4-5",
            api: "anthropic-messages",
            providerKeys: { anthropic: EXPLICIT_ANTHROPIC_KEY },
          },
          provider: { promptTimeoutMs: 30_000, retryMax: 0, maxRetryDelayMs: 1 },
        }),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      const result = await session.send("hello", ASK_SEND_OPTS);
      expect(result.text).toBe("federation-checked");
      expect(loop.requests[0]?.apiKey).toBe(EXPLICIT_ANTHROPIC_KEY);
      expect(loop.requests[0]?.sawFederationToken).toBe(false);
      await session.dispose();
    } finally {
      globalThis.fetch = originalFetch;
      await loop.close();
    }
  });

  it("keeps a tool result between the assistant that called it and the final answer", async () => {
    const calls: string[] = [];
    const loop = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        index === 0
          ? openAiTools([{ id: "call_read", name: "listChangedFiles", arguments: "{}" }])
          : openAiText("final-answer"),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("listChangedFiles", "list")],
        executors: {
          listChangedFiles: async () => {
            calls.push("listChangedFiles");
            return { note: TOOL_MARKER };
          },
        },
      });
      const result = await session.send("look", ASK_SEND_OPTS);
      expect(calls).toEqual(["listChangedFiles"]);
      expect(result.text).toBe("final-answer");
      expect(loop.requests[1]?.hasToolMarker).toBe(true);
      expect(loop.requests).toHaveLength(2);
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("runs two nonterminal mutation tools in one batch sequentially, once each", async () => {
    const order: Array<{ name: string; start: number; end: number }> = [];
    const loop = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        index === 0
          ? openAiTools([
              { id: "call_exec_1", name: "publish_thread", arguments: "{}" },
              { id: "call_exec_2", name: "publish_thread", arguments: "{}" },
            ])
          : openAiText("mutations-done"),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("publish_thread", "publish")],
        executors: {
          publish_thread: async () => {
            const start = Date.now();
            await new Promise((resolve) => setTimeout(resolve, 40));
            order.push({ name: "publish_thread", start, end: Date.now() });
            return { ok: true };
          },
        },
      });
      const result = await session.send("mutate", { phase: "judgment", checkpointId: "cp-seq" });
      expect(result.text).toBe("mutations-done");
      expect(order.map((entry) => entry.name)).toEqual(["publish_thread", "publish_thread"]);
      const first = order[0];
      const second = order[1];
      expect(first && second && second.start >= first.end).toBe(true);
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("rejects a duplicate tool-call id before either tool runs", async () => {
    let executions = 0;
    const events: Array<{ kind: string; failureCode?: string }> = [];
    const loop = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(index === 0 ? openAiDuplicateToolIds() : openAiText("duplicate-continued"));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("execute", "run")],
        executors: {
          execute: async () => {
            executions += 1;
            return { ok: true };
          },
        },
        eventSink: (event) => events.push(event),
      });
      await expectAppCode(session.send("duplicate", ASK_SEND_OPTS), "provider.protocol_invalid");
      expect(executions).toBe(0);
      expect(events.some((event) => event.failureCode === "provider.protocol_invalid")).toBe(true);
      expect(JSON.stringify(events)).not.toContain(SYS_MARKER);
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("surfaces a rejected terminal submit and still accepts a correction", async () => {
    const [coreSubmit] = coreToolsModule.toCoreTools(
      [objectTool("submitVerification", "submit")],
      { submitVerification: async () => ({ accepted: false, error: "range" }) },
      undefined,
    );
    await expect(coreSubmit!.execute("call_direct", {}, undefined)).rejects.toMatchObject({
      code: "tool.submit_rejected",
    });
    let attempts = 0;
    const loop = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        index === 0
          ? openAiTools([{ id: "call_submit_1", name: "submitVerification", arguments: "{}" }])
          : openAiTools([{ id: "call_submit_2", name: "submitVerification", arguments: "{}" }]),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("submitVerification", "submit")],
        executors: {
          submitVerification: async () => {
            attempts += 1;
            return attempts === 1 ? { accepted: false, error: "range" } : { accepted: true };
          },
        },
      });
      const result = await session.send("submit", ASK_SEND_OPTS);
      expect(attempts).toBe(2);
      expect(loop.requests).toHaveLength(2);
      expect(result.end).toBe("completed");
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("repairs a stringified findings array before validation in a live loop", async () => {
    const finding = {
      suggestedSeverity: "P2",
      file: "src/example.ts",
      startLine: 7,
      endLine: 7,
      title: "Handle the missing value",
      detail:
        "When input.value is missing, the changed branch dereferences it instead of returning null.",
      fixPrompt: "Guard the missing value before dereferencing it.",
    };
    let received: unknown;
    const loop = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        index === 0
          ? openAiTools([
              {
                id: "call_findings",
                name: "submit_findings_report",
                arguments: JSON.stringify({
                  status: "findings",
                  findings: JSON.stringify([finding]),
                }),
              },
            ])
          : openAiText("done"),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [buildSubmitFindingsReportPiTool()],
        executors: {
          submit_findings_report: async (args) => {
            received = args.findings;
            return { accepted: true };
          },
        },
      });
      const result = await session.send("submit", ASK_SEND_OPTS);
      expect(Array.isArray(received)).toBe(true);
      expect(received).toEqual([finding]);
      expect(result.end).toBe("completed");
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("stops on a provider refusal without another model call", async () => {
    const events: Array<{ kind: string; failureCode?: string }> = [];
    const loop = await startLoopback((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(openAiText("", "refusal"));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
        eventSink: (event) => events.push(event),
      });
      await expectAppCode(session.send("refuse-me", ASK_SEND_OPTS), "provider.refusal");
      expect(loop.requests).toHaveLength(1);
      expect(events.some((event) => event.kind === "retry")).toBe(false);
      expect(events.some((event) => event.failureCode === "provider.refusal")).toBe(true);
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("aborts before a later mutation when the host signal fires", async () => {
    const host = new AbortController();
    let mutations = 0;
    let secondCalls = 0;
    let started: (() => void) | undefined;
    const startedGate = new Promise<void>((resolve) => {
      started = resolve;
    });
    const loop = await startLoopback((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        openAiTools([
          { id: "call_first", name: "publish_thread", arguments: "{}" },
          { id: "call_second", name: "publish_thread", arguments: "{}" },
        ]),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("publish_thread", "publish")],
        executors: {
          publish_thread: async (_args, ctx) => {
            if (started) {
              const release = started;
              started = undefined;
              release();
              await new Promise<void>((resolve) => {
                if (ctx?.signal.aborted) {
                  resolve();
                  return;
                }
                ctx?.signal.addEventListener("abort", () => resolve(), { once: true });
              });
              if (!ctx?.signal.aborted) mutations += 1;
              return { ok: true };
            }
            secondCalls += 1;
            mutations += 1;
            return { ok: true };
          },
        },
        hostSignal: host.signal,
      });
      const sendPromise = session.send("abort-me", { phase: "judgment", checkpointId: "cp-abort" });
      await startedGate;
      host.abort();
      await expectAppCode(sendPromise, "agent.session_aborted");
      expect(mutations).toBe(0);
      expect(secondCalls).toBe(0);
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("reports idle timeout unless streaming activity refreshes the window", async () => {
    const hang = await startLoopback(() => undefined);
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${hang.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      await expectAppCode(
        session.send("idle", { ...ASK_SEND_OPTS, deadlineMs: 60 }),
        "pi.prompt_idle_timeout",
      );
      await session.dispose();
    } finally {
      await hang.close();
    }

    const drip = await startLoopback(async (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const delta = (text: string) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1,
          model: "lab-model",
          choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
        })}\n\n`;
      response.write(delta("hel"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      response.write(delta("lo"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      response.end(
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1,
          model: "lab-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\ndata: [DONE]\n\n`,
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${drip.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      const result = await session.send("drip", { ...ASK_SEND_OPTS, deadlineMs: 80 });
      expect(result.text).toBe("hello");
      await session.dispose();
    } finally {
      await drip.close();
    }
  });

  it("aborts a streaming send when wallClockTimeoutMs elapses inside the idle window", async () => {
    const drip = await startLoopback(async (_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const delta = (text: string) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-wall",
          object: "chat.completion.chunk",
          created: 1,
          model: "lab-model",
          choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
        })}\n\n`;
      for (let i = 0; i < 6; i += 1) {
        if (response.destroyed || response.writableEnded) return;
        response.write(delta("x"));
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      if (!response.destroyed && !response.writableEnded) {
        response.end(
          `data: ${JSON.stringify({
            id: "chatcmpl-wall",
            object: "chat.completion.chunk",
            created: 1,
            model: "lab-model",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })}\n\ndata: [DONE]\n\n`,
        );
      }
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${drip.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      await expectAppCode(
        session.send("drip-wall", {
          ...ASK_SEND_OPTS,
          deadlineMs: 400,
          wallClockTimeoutMs: 110,
        }),
        "pi.prompt_wall_clock_timeout",
      );
      await session.dispose();
    } finally {
      await drip.close();
    }
  });

  it("rejects final-only oversized Responses arguments before executing the tool", async () => {
    const item = {
      type: "function_call",
      id: "fc_test",
      call_id: "call_test",
      name: "inspect_example",
    };
    const execute = vi.fn(async () => ({ ok: true }));
    const loop = await startLoopback((_request, response, index) => {
      if (index >= 2) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Unexpected third request" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        sse([
          { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
          { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"text":"' },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: { ...item, arguments: JSON.stringify({ text: "x".repeat(66_000) }) },
          },
          {
            type: "response.completed",
            response: { id: "resp_test", status: "completed", output: [] },
          },
        ]),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-responses",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [
          {
            name: item.name,
            description: "Inspect",
            parameters: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
        executors: { [item.name]: execute },
      });
      try {
        await expectAppCode(
          session.send("inspect", { ...ASK_SEND_OPTS, deadlineMs: 2500 }),
          "provider.tool_call_arguments_exceeded",
        );
        expect(execute).not.toHaveBeenCalled();
        expect(loop.requests).toHaveLength(2);
      } finally {
        await session.dispose();
      }
    } finally {
      await loop.close();
    }
  });

  it("preserves Anthropic usage on cutoff and retries without compacting", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const events: Array<{ kind: string; reason?: string; inputTokens?: number }> = [];
    const loop = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (index > 0) {
        response.end(
          anthropicMessage({
            model: "lab-model",
            blocks: [{ type: "text", text: "retried" }],
            stop: "end_turn",
            inputTokens: 79,
          }),
        );
        return;
      }
      response.write(
        sse([
          {
            type: "message_start",
            message: {
              id: "msg_test",
              type: "message",
              role: "assistant",
              model: "lab-model",
              content: [],
              usage: { input_tokens: 321, output_tokens: 0 },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "toolu_test",
              name: "request_too_large",
              input: {},
            },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify({ text: " ".repeat(66_000) }),
            },
          },
        ]),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: loop.origin,
        api: "anthropic-messages",
        apiKey: EXPLICIT_ANTHROPIC_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
        eventSink: (event) => events.push(event),
      });
      try {
        const result = await session.send("inspect", { ...ASK_SEND_OPTS, deadlineMs: 2500 });
        expect(result.text).toBe("retried");
        expect(result.usage).toMatchObject({ inputTokens: 400, totalTokens: 400 });
        expect(events.filter((event) => event.kind === "retry")).toHaveLength(1);
        expect(events.some((event) => event.kind === "compaction")).toBe(false);
        expect(loop.requests).toHaveLength(2);
        expect(loop.requests[1]?.hasCheckpointPrompt).toBe(false);
        expect(warn).toHaveBeenCalledWith(
          "tool_call_arguments_exceeded",
          expect.objectContaining({ toolName: "unknown" }),
        );
      } finally {
        await session.dispose();
      }
    } finally {
      await loop.close();
      warn.mockRestore();
    }
  });

  it("retries one transient failure and stops when the budget is exhausted", async () => {
    let transientFailures = 0;
    const transient = await startLoopback((_request, response) => {
      if (transientFailures === 0) {
        transientFailures += 1;
        response.writeHead(503, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ error: { message: "503 service unavailable", type: "server_error" } }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(openAiText("recovered"));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${transient.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const events: Array<{ kind: string }> = [];
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
        eventSink: (event) => events.push(event),
      });
      const result = await session.send("retry", ASK_SEND_OPTS);
      expect(result.text).toBe("recovered");
      expect(transient.requests).toHaveLength(2);
      expect(events.filter((event) => event.kind === "retry")).toHaveLength(1);
      await session.dispose();
    } finally {
      await transient.close();
    }

    const exhausted = await startLoopback((_request, response) => {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ error: { message: "503 service unavailable", type: "server_error" } }),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${exhausted.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      await expectAppCode(session.send("give-up", ASK_SEND_OPTS), "provider.request_failed");
      expect(exhausted.requests).toHaveLength(2);
      await session.dispose();
    } finally {
      await exhausted.close();
    }
  });

  it("compacts an ask window and keeps overflow recovery paired", async () => {
    const events: Array<{ kind: string; reason?: string }> = [];
    const window = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (index === 1) {
        response.end(openAiTools([{ id: "call_keep", name: "listChangedFiles", arguments: "{}" }]));
        return;
      }
      response.end(
        openAiText(index < 2 ? "acked" : index === 2 ? "summary text" : "after-compact"),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${window.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model", contextWindow: 17_000, maxTokens: 4_096 }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("listChangedFiles", "list")],
        executors: {
          listChangedFiles: async () => ({ note: TOOL_MARKER }),
        },
        eventSink: (event) => events.push(event),
      });
      await session.send("prefix", ASK_SEND_OPTS);
      const result = await session.send("x".repeat(85_000), ASK_SEND_OPTS);
      expect(result.text).toBe("after-compact");
      expect(events.some((event) => event.kind === "compaction" && event.reason === "window")).toBe(
        true,
      );
      const summary = window.requests.find((request) => request.hasCheckpointPrompt);
      const continued = window.requests.find((request) => request.hasSummaryPrefix);
      expect(summary).toBeDefined();
      expect(continued?.hasSystemMarker).toBe(true);
      expect(continued?.hasToolMarker).toBe(true);
      await session.dispose();
    } finally {
      await window.close();
    }

    const followUpEvents: Array<{ kind: string; reason?: string }> = [];
    const persistedWindow = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (index === 1) {
        response.end(openAiTools([{ id: "call_keep", name: "listChangedFiles", arguments: "{}" }]));
        return;
      }
      if (index === 0) {
        response.end(openAiText("prefix-acked"));
        return;
      }
      if (index === 2) {
        response.end(openAiText("summary text"));
        return;
      }
      if (index === 3) {
        response.end(openAiText("after-compact-final-reply"));
        return;
      }
      response.end(openAiText("third-send-reply"));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${persistedWindow.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model", contextWindow: 17_000, maxTokens: 4_096 }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("listChangedFiles", "list")],
        executors: {
          listChangedFiles: async () => ({ note: TOOL_MARKER }),
        },
        eventSink: (event) => followUpEvents.push(event),
      });
      await session.send("prefix", ASK_SEND_OPTS);
      const largeMarker = "LARGE_PROMPT_MARKER_";
      const compactedResult = await session.send(
        `${largeMarker}${"x".repeat(85_000)}`,
        ASK_SEND_OPTS,
      );
      expect(compactedResult.text).toBe("after-compact-final-reply");
      expect(
        followUpEvents.some((event) => event.kind === "compaction" && event.reason === "window"),
      ).toBe(true);
      const requestCountBeforeThird = persistedWindow.requests.length;
      const thirdResult = await session.send("third-send-prompt", ASK_SEND_OPTS);
      expect(thirdResult.text).toBe("third-send-reply");
      const thirdRequest = persistedWindow.requests[requestCountBeforeThird];
      expect(thirdRequest).toBeDefined();
      expect(thirdRequest?.hasSummaryPrefix).toBe(true);
      expect(thirdRequest?.hasSystemMarker).toBe(true);
      expect(thirdRequest?.hasToolMarker).toBe(true);
      expect(thirdRequest?.rawBody).toContain("after-compact-final-reply");
      expect(thirdRequest?.rawBody).toContain("third-send-prompt");
      expect(thirdRequest?.rawBody).not.toContain(largeMarker);
      await session.dispose();
    } finally {
      await persistedWindow.close();
    }

    const review = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        index === 0
          ? openAiTools([{ id: "call_review", name: "listChangedFiles", arguments: "{}" }])
          : openAiText("review-answer"),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${review.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model", contextWindow: 17_000, maxTokens: 4_096 }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        role: "orchestrator",
        systemPrompt: SYS_MARKER,
        tools: [objectTool("listChangedFiles", "list")],
        executors: { listChangedFiles: async () => ({ note: TOOL_MARKER }) },
      });
      const result = await session.send("x".repeat(85_000), {
        phase: "recon",
        checkpointId: "test",
      });
      expect(result.text).toBe("review-answer");
      expect(review.requests.some((request) => request.hasCheckpointPrompt)).toBe(false);
      expect(review.requests).toHaveLength(2);
      await session.dispose();
    } finally {
      await review.close();
    }

    let overflowCalls = 0;
    const overflow = await startLoopback((_request, response) => {
      overflowCalls += 1;
      if (overflowCalls === 3) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              message: "Your input exceeds the context window of this model",
              type: "invalid_request_error",
            },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (overflowCalls === 2) {
        response.end(
          openAiTools([{ id: "call_overflow", name: "listChangedFiles", arguments: "{}" }]),
        );
        return;
      }
      response.end(openAiText("overflow-recovered"));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${overflow.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model", contextWindow: 128_000 }],
      });
      const overflowEvents: Array<{ kind: string; reason?: string }> = [];
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("listChangedFiles", "list")],
        executors: { listChangedFiles: async () => ({ note: TOOL_MARKER }) },
        eventSink: (event) => overflowEvents.push(event),
      });
      await session.send("prefix", ASK_SEND_OPTS);
      const recovered = await session.send("y".repeat(85_000), ASK_SEND_OPTS);
      expect(recovered.text).toBe("overflow-recovered");
      expect(
        overflowEvents.some((event) => event.kind === "compaction" && event.reason === "overflow"),
      ).toBe(true);
      const continued = overflow.requests.find((request) => request.hasSummaryPrefix);
      expect(continued?.hasSystemMarker).toBe(true);
      expect(continued?.hasToolMarker).toBe(true);
      await session.dispose();
    } finally {
      await overflow.close();
    }
  });

  it("holds orchestrator effort at the ceiling and strips retained adaptive thinking", async () => {
    async function effortFor(
      ceiling: ThinkingPolicy["ceiling"],
      phase: "synthesis" | "recon",
    ): Promise<string | undefined> {
      const loop = await startLoopback((_request, response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          anthropicMessage({
            model: "claude-opus-4-7",
            blocks: [{ type: "text", text: "effort-ok" }],
            stop: "end_turn",
          }),
        );
      });
      try {
        const path = writeCatalog(tempDir(), "anthropic-lab", {
          baseUrl: loop.origin,
          api: "anthropic-messages",
          apiKey: EXPLICIT_ANTHROPIC_KEY,
          models: [
            {
              id: "claude-opus-4-7",
              reasoning: true,
              compat: { forceAdaptiveThinking: true, supportsTemperature: false },
              contextWindow: 200_000,
              maxTokens: 8_192,
            },
          ],
        });
        const session = await createPiRunnerSession({
          cfg: makeTestConfig({
            models: {
              jsonPath: path,
              provider: "anthropic-lab",
              model: "claude-opus-4-7",
              api: "anthropic-messages",
            },
            provider: { promptTimeoutMs: 30_000, retryMax: 0, maxRetryDelayMs: 1 },
          }),
          role: "orchestrator",
          thinkingPolicy: { ceiling, levelForPhase: DEFAULT_THINKING_POLICY.levelForPhase },
          systemPrompt: SYS_MARKER,
          tools: [],
          executors: {},
        });
        await session.send("think", { phase, checkpointId: "test" });
        await session.dispose();
        return loop.requests[0]?.effort;
      } finally {
        await loop.close();
      }
    }

    expect(await effortFor("high", "synthesis")).toBe("medium");
    expect(await effortFor("low", "recon")).toBe("low");

    const compacted = await startLoopback((_request, response, index) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (index === 1) {
        response.end(
          anthropicMessage({
            model: "claude-opus-4-7",
            blocks: [
              { type: "thinking", thinking: THINK_MARKER },
              { type: "tool_use", id: "toolu_keep", name: "listChangedFiles", input: {} },
            ],
            stop: "tool_use",
          }),
        );
        return;
      }
      response.end(
        anthropicMessage({
          model: "claude-opus-4-7",
          blocks: [
            {
              type: "text",
              text: index < 1 ? "acked" : index === 2 ? "summary text" : "thinking-stripped",
            },
          ],
          stop: "end_turn",
        }),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "anthropic-lab", {
        baseUrl: compacted.origin,
        api: "anthropic-messages",
        apiKey: EXPLICIT_ANTHROPIC_KEY,
        models: [
          {
            id: "claude-opus-4-7",
            reasoning: true,
            compat: { forceAdaptiveThinking: true, supportsTemperature: false },
            contextWindow: 17_000,
            maxTokens: 4_096,
          },
        ],
      });
      const session = await createPiRunnerSession({
        cfg: makeTestConfig({
          models: {
            jsonPath: path,
            provider: "anthropic-lab",
            model: "claude-opus-4-7",
            api: "anthropic-messages",
          },
          provider: { promptTimeoutMs: 30_000, retryMax: 0, maxRetryDelayMs: 1 },
        }),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("listChangedFiles", "list")],
        executors: { listChangedFiles: async () => ({ note: TOOL_MARKER }) },
      });
      await session.send("prefix", ASK_SEND_OPTS);
      const result = await session.send("z".repeat(85_000), ASK_SEND_OPTS);
      expect(result.text).toBe("thinking-stripped");
      const continued = compacted.requests.find((request) => request.hasSummaryPrefix);
      expect(continued?.hasThinkingMarker).toBe(false);
      expect(continued?.hasToolMarker).toBe(true);
      expect(continued?.thinkingType).toBe("adaptive");
      await session.dispose();
    } finally {
      await compacted.close();
    }
  });

  it("preserves scripted token and cache counts without treating catalog price as usage", async () => {
    const usage = {
      prompt_tokens: 100,
      completion_tokens: 7,
      total_tokens: 107,
      prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 },
    };
    const events: Array<{
      kind: string;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      totalTokens?: number;
    }> = [];
    const loop = await startLoopback((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(openAiText("counted", "stop", usage));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model", cost: { input: 3, output: 9, cacheRead: 1, cacheWrite: 2 } }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
        eventSink: (event) => events.push(event),
      });
      const prompt = "usage-marker-9f3";
      const result = await session.send(prompt, ASK_SEND_OPTS);
      expect(result.usage).toMatchObject({
        estimated: false,
        inputTokens: 50,
        outputTokens: 7,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        totalTokens: 107,
      });
      expect(events.find((event) => event.kind === "usage")).toMatchObject({
        inputTokens: 50,
        outputTokens: 7,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        totalTokens: 107,
      });
      expect(JSON.stringify(events)).not.toContain(prompt);
      expect(JSON.stringify(events)).not.toContain(EXPLICIT_LAB_KEY);
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("emits transport retry telemetry for HTTP 429 followed by 200", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    let hits = 0;
    const loop = await startLoopback((_request, response) => {
      hits += 1;
      if (hits === 1) {
        response.writeHead(429, {
          "content-type": "application/json",
          "retry-after-ms": "10",
        });
        response.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(openAiText("ok-after-429"));
    });
    const events: Array<{ kind: string; reason?: string; attempt?: number }> = [];
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: {
          ...labConfig(path),
          provider: { promptTimeoutMs: 30_000, retryMax: 2, maxRetryDelayMs: 5_000 },
        },
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
        eventSink: (event) => events.push(event),
      });
      const result = await session.send("retry-429", ASK_SEND_OPTS);
      expect(result.text).toBe("ok-after-429");
      expect(hits).toBe(2);
      expect(events.filter((event) => event.kind === "retry")).toEqual([
        expect.objectContaining({ kind: "retry", attempt: 1, reason: "rate_limit" }),
      ]);
      expect(warn).toHaveBeenCalledWith(
        "pi_session_provider_retry",
        expect.objectContaining({
          layer: "transport",
          httpStatus: 429,
          errorKind: "rate_limit",
          attempt: 1,
          delayMs: 10,
          backoffMs: 10,
        }),
      );
      await session.dispose();
    } finally {
      warn.mockRestore();
      await loop.close();
    }
  });

  it("emits a one-shot pre-timeout warning at 75% of wallClockTimeoutMs", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const loop = await startLoopback((_request, response) => {
      const timer = setTimeout(() => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(openAiText("slow-ok"));
      }, 170);
      response.on("close", () => clearTimeout(timer));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      const result = await session.send("slow", {
        ...ASK_SEND_OPTS,
        wallClockTimeoutMs: 200,
      });
      expect(result.text).toBe("slow-ok");
      expect(warn).toHaveBeenCalledWith(
        "pi_session_timeout_approaching",
        expect.objectContaining({
          kind: "wall_clock",
          timeoutMs: 200,
        }),
      );
      await session.dispose();
    } finally {
      warn.mockRestore();
      await loop.close();
    }
  });

  it("emits a one-shot idle pre-timeout warning at 75% of promptTimeoutMs", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const loop = await startLoopback((_request, response) => {
      const timer = setTimeout(() => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(openAiText("idle-ok"));
      }, 170);
      response.on("close", () => clearTimeout(timer));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const base = labConfig(path);
      const session = await createPiRunnerSession({
        cfg: {
          ...base,
          provider: { ...base.provider, promptTimeoutMs: 200 },
        },
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      const result = await session.send("slow-idle", ASK_SEND_OPTS);
      expect(result.text).toBe("idle-ok");
      const timeoutWarnings = warn.mock.calls.filter(
        (call) => call[0] === "pi_session_timeout_approaching",
      );
      expect(timeoutWarnings).toHaveLength(1);
      expect(timeoutWarnings[0]?.[1]).toMatchObject({
        kind: "idle",
        timeoutMs: 200,
      });
      await session.dispose();
    } finally {
      warn.mockRestore();
      await loop.close();
    }
  });

  it("logs pi_session_provider_http_error when transport retry is suppressed", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const streamSimple = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        return { next: async () => ({ done: true as const, value: undefined }) };
      },
      result: async () => undefined,
    }));
    const onRetry = vi.fn();
    const { streamFn, getLastOptions } = createSessionStreamFn({ streamSimple } as never, {
      cacheRetention: "short",
      sessionId: "sess",
      timeoutMs: 12,
      maxRetries: 2,
      maxRetryDelayMs: 1_000,
      onRetry,
    });
    const model = { id: "lab-model", provider: "openai", api: "openai-responses" } as never;
    const context = normalizeContext({ messages: [] });
    try {
      await streamFn(model, context, {});
      await getLastOptions()?.onResponse?.(
        { status: 429, headers: { "x-should-retry": "false" } },
        model,
      );
      expect(onRetry).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        "pi_session_provider_http_error",
        expect.objectContaining({ willRetry: false }),
      );

      warn.mockClear();
      await streamFn(model, context, {});
      await getLastOptions()?.onResponse?.(
        { status: 429, headers: { "retry-after-ms": "5000" } },
        model,
      );
      expect(onRetry).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        "pi_session_provider_http_error",
        expect.objectContaining({
          willRetry: false,
          exceedsMaxDelay: true,
          retryAfterMs: 5000,
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("omits failed send history from the next provider HTTP request across refusal, duplicate tool ids, and overflow failure", async () => {
    const loop = await startLoopback((request, response, index) => {
      if (index === 0) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(openAiText("baseline-accepted"));
        return;
      }
      if (index === 1) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(openAiText("refused-body", "refusal"));
        return;
      }
      if (index === 2) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(openAiDuplicateToolIds());
        return;
      }
      if (index === 3) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              message: "Your input exceeds the context window of this model",
              type: "invalid_request_error",
            },
          }),
        );
        return;
      }
      if (request.hasCheckpointPrompt) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "compaction summary failed" } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(openAiText("after-all-failures"));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model", contextWindow: 128_000 }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [objectTool("execute", "run"), objectTool("listChangedFiles", "list")],
        executors: {
          execute: async () => ({ ok: true }),
          listChangedFiles: async () => ({ note: TOOL_MARKER }),
        },
      });

      const first = await session.send(
        `committed-prompt-marker ${"p".repeat(85_000)}`,
        ASK_SEND_OPTS,
      );
      expect(first.text).toBe("baseline-accepted");

      await expectAppCode(session.send("refused-prompt-marker", ASK_SEND_OPTS), "provider.refusal");
      await expectAppCode(
        session.send("dup-tool-prompt-marker", ASK_SEND_OPTS),
        "provider.protocol_invalid",
      );
      await expectAppCode(
        session.send(`overflow-prompt-marker ${"q".repeat(85_000)}`, ASK_SEND_OPTS),
        "provider.request_failed",
      );

      const finalResult = await session.send("clean-followup-marker", ASK_SEND_OPTS);
      expect(finalResult.text).toBe("after-all-failures");

      const finalRequest = loop.requests.at(-1)?.rawBody ?? "";
      expect(finalRequest).toContain("committed-prompt-marker");
      expect(finalRequest).toContain("baseline-accepted");
      expect(finalRequest).toContain("clean-followup-marker");
      expect(finalRequest).not.toContain("refused-prompt-marker");
      expect(finalRequest).not.toContain("refused-body");
      expect(finalRequest).not.toContain("dup-tool-prompt-marker");
      expect(finalRequest).not.toContain("overflow-prompt-marker");
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("classifies HTTP 402 as provider.billing_exhausted with zero transport or turn retries even when body omits 402 or sends x-should-retry true", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const events: Array<{
      kind: string;
      failureCode?: string;
      errorKind?: string;
      httpStatus?: number;
    }> = [];
    let requestCount = 0;
    const loop = await startLoopback((_request, response) => {
      requestCount += 1;
      response.writeHead(402, {
        "content-type": "application/json",
        "x-should-retry": "true",
      });
      response.end(JSON.stringify({ error: { message: "Provider returned error" } }));
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const base = labConfig(path);
      const session = await createPiRunnerSession({
        cfg: {
          ...base,
          provider: { ...base.provider, retryMax: 2 },
        },
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
        eventSink: (event) => events.push(event),
      });
      await expect(session.send("check-402", ASK_SEND_OPTS)).rejects.toMatchObject({
        code: "provider.billing_exhausted",
        context: expect.objectContaining({
          httpStatus: 402,
          billingReason: "http_402",
        }),
      });
      expect(requestCount).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        "pi_session_provider_http_error",
        expect.objectContaining({
          httpStatus: 402,
          errorKind: "billing",
          willRetry: false,
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "failure",
          failureCode: "provider.billing_exhausted",
          errorKind: "billing",
          httpStatus: 402,
        }),
      );
      await session.dispose();
    } finally {
      warn.mockRestore();
      await loop.close();
    }
  });

  it("fails fast without compaction or turn retries on HTTP 400 credit balance exhaustion", async () => {
    let requestCount = 0;
    const loop = await startLoopback((_request, response) => {
      requestCount += 1;
      response.writeHead(400, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message:
              "Your credit balance is too low to access the API. Please purchase credits to continue.",
          },
        }),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const session = await createPiRunnerSession({
        cfg: labConfig(path),
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      await expect(session.send("check-400-credits", ASK_SEND_OPTS)).rejects.toMatchObject({
        code: "provider.billing_exhausted",
        context: expect.objectContaining({
          httpStatus: 400,
          billingReason: "credit_balance",
        }),
      });
      expect(requestCount).toBe(1);
      await session.dispose();
    } finally {
      await loop.close();
    }
  });

  it("stops transport retries immediately on HTTP 429 insufficient_quota", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    let requestCount = 0;
    const loop = await startLoopback((_request, response) => {
      requestCount += 1;
      response.writeHead(429, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          error: {
            message: "You exceeded your current quota, please check your plan and billing details.",
            type: "insufficient_quota",
            code: "insufficient_quota",
          },
        }),
      );
    });
    try {
      const path = writeCatalog(tempDir(), "lab", {
        baseUrl: `${loop.origin}/v1`,
        api: "openai-completions",
        apiKey: EXPLICIT_LAB_KEY,
        models: [{ id: "lab-model" }],
      });
      const base = labConfig(path);
      const session = await createPiRunnerSession({
        cfg: {
          ...base,
          provider: { ...base.provider, retryMax: 2 },
        },
        systemPrompt: SYS_MARKER,
        tools: [],
        executors: {},
      });
      await expect(session.send("check-429-quota", ASK_SEND_OPTS)).rejects.toMatchObject({
        code: "provider.billing_exhausted",
        context: expect.objectContaining({
          httpStatus: 429,
          providerErrorCode: "insufficient_quota",
          billingReason: "insufficient_quota",
        }),
      });
      expect(requestCount).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        "pi_session_provider_http_error",
        expect.objectContaining({
          httpStatus: 429,
          errorKind: "quota",
          willRetry: false,
        }),
      );
      expect(warn).not.toHaveBeenCalledWith("pi_session_provider_retry", expect.anything());
      await session.dispose();
    } finally {
      warn.mockRestore();
      await loop.close();
    }
  });
});
