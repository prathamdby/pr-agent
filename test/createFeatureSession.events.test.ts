import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Tool as PiTool } from "@earendil-works/pi-ai";
import type { AgentEventInsertRow } from "../src/agentWork/agentEventsRepository.ts";
import { makeTestConfig } from "./helpers/config.ts";

const { appendAgentEvents, fakePiSession } = vi.hoisted(() => {
  function fakePiSession(): {
    role: "orchestrator";
    primary: { provider: "openai"; model: "gpt-4o-mini" };
    send: ReturnType<typeof vi.fn>;
    abort: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  } {
    return {
      role: "orchestrator",
      primary: { provider: "openai", model: "gpt-4o-mini" },
      send: vi.fn(),
      abort: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
    };
  }
  return {
    appendAgentEvents: vi.fn(
      async (_client: unknown, _rows: readonly AgentEventInsertRow[]) => undefined,
    ),
    fakePiSession,
  };
});

vi.mock("../src/agentWork/agentEventsRepository.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agentWork/agentEventsRepository.ts")>();
  return {
    ...actual,
    appendAgentEvents,
    safeAppendAgentEvents: (
      client: unknown,
      cfg: { agentEvents: { enabled: boolean } },
      rows: readonly AgentEventInsertRow[],
    ) => {
      if (!cfg.agentEvents.enabled || rows.length === 0) return;
      void appendAgentEvents(client, rows).catch(() => undefined);
    },
  };
});

vi.mock("../src/agent/runtime/piSession.ts", () => ({
  createPiSession: vi.fn(async (params: { eventSink: (event: unknown) => void }) => {
    params.eventSink({
      kind: "turn",
      role: "orchestrator",
      phase: "recon",
      checkpointId: "orchestrator:recon",
      provider: "openai",
      model: "gpt-4o-mini",
    });
    return fakePiSession();
  }),
  DEFAULT_TOOL_POLICY: {},
}));

import { REPORT_OBSTACLE_NAME } from "../src/agent/feedback/reportObstacle.ts";
import { createFeaturePiSession } from "../src/agent/runtime/featureSession.ts";
import { createPiSession } from "../src/agent/runtime/piSession.ts";
import { createFakePiSession } from "./helpers/fakePiSession.ts";

describe("createFeaturePiSession agent events", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const sessionContext = {
    pool: {} as never,
    workItemId: "wi-1",
    installationId: 99,
    owner: "acme",
    repo: "app",
    prNumber: 12,
  };

  it("wires durable lifecycle sink when enabled and context is complete", async () => {
    const cfg = makeTestConfig({ agentEvents: { enabled: true } });
    await createFeaturePiSession({
      role: "orchestrator",
      cfg,
      systemPrompt: "system",
      tools: [],
      executors: {},
      sessionContext,
    });

    expect(appendAgentEvents).toHaveBeenCalledTimes(1);
    const rows = appendAgentEvents.mock.calls[0]?.[1];
    expect(rows?.[0]?.eventKind).toBe("turn");
  });

  it.each([false, true])(
    "records each send on the audit trail when agent events are enabled (%s)",
    async (enabled) => {
      const cfg = makeTestConfig({ agentEvents: { enabled } });
      const createSession = (params: Parameters<typeof createFakePiSession>[0]) =>
        createFakePiSession(params, () => "").session;
      const first = await createFeaturePiSession({
        createSession,
        role: "specialist",
        specialistId: "security",
        cfg,
        systemPrompt: "system",
        tools: [],
        executors: {},
        attemptModel: { provider: "anthropic", model: "fallback" },
        sessionContext: { ...sessionContext, executionId: "execution-1", attemptCount: 2 },
      });
      const second = await createFeaturePiSession({
        createSession,
        role: "specialist",
        specialistId: "security",
        cfg,
        systemPrompt: "system",
        tools: [],
        executors: {},
        sessionContext,
      });
      await first.send("private prompt", { phase: "specialist", checkpointId: "same" });
      await first.send("private repair", { phase: "validation_repair", checkpointId: "same" });
      await second.send("another work", { phase: "specialist", checkpointId: "same" });
      const rows = appendAgentEvents.mock.calls.flatMap((call) => call[1] ?? []);
      const generations = rows.filter((row) => row.eventKind === "generation");
      if (!enabled) {
        expect(generations).toEqual([]);
        return;
      }
      expect(generations).toHaveLength(3);
      expect(generations[0]).toMatchObject({
        provider: "anthropic",
        model: "fallback",
        detail: {
          specialistId: "security",
          executionId: "execution-1",
          attemptCount: 2,
        },
      });
      expect(new Set(generations.map((row) => row.detail?.spanId)).size).toBe(3);
      expect(generations[0]?.detail?.sessionId).toBe(generations[1]?.detail?.sessionId);
      expect(generations[0]?.detail?.sessionId).not.toBe(generations[2]?.detail?.sessionId);
      expect(generations[0]?.detail?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(generations[0]?.detail?.inputTokens).toBeUndefined();
      expect(JSON.stringify(generations)).not.toContain("private");
    },
  );

  it("keeps failed sends observable without allowing a throwing observer to fail work", async () => {
    const cfg = makeTestConfig({ agentEvents: { enabled: false } });
    const events: Array<{ kind: string; generationId?: string }> = [];
    const session = await createFeaturePiSession({
      createSession: (params) =>
        createFakePiSession(params, () => {
          throw new Error("provider failed");
        }).session,
      role: "ask",
      cfg,
      systemPrompt: "system",
      tools: [],
      executors: {},
      sessionContext,
      eventSink: (event) => {
        events.push(event);
        throw new Error("observer down");
      },
    });
    await expect(session.send("private", { phase: "ask", checkpointId: "ask" })).rejects.toThrow(
      "provider failed",
    );
    const turnId = events.find((event) => event.kind === "turn")?.generationId;
    const failureId = events.find((event) => event.kind === "failure")?.generationId;
    expect(turnId).toBeTruthy();
    expect(failureId).toBe(turnId);
  });

  it("does not throw when writer fails", async () => {
    appendAgentEvents.mockRejectedValueOnce(new Error("db down"));
    const cfg = makeTestConfig({ agentEvents: { enabled: true } });

    await expect(
      createFeaturePiSession({
        role: "orchestrator",
        cfg,
        systemPrompt: "system",
        tools: [],
        executors: {},
        sessionContext,
      }),
    ).resolves.toBeDefined();

    expect(appendAgentEvents).toHaveBeenCalledTimes(1);
  });

  it("keeps report_obstacle as a no-op when agent events are disabled and live when enabled", async () => {
    const dummy: PiTool = {
      name: "execute",
      description: "read",
      parameters: { type: "object", properties: {} },
    };
    const report = {
      intent: "Find callers of save().",
      obstacle: "tool" as const,
      subject: "searchWorkspace",
      problem: "Search returned no hits.",
      expected: "Matches for save( in src/.",
      severity: "blocked" as const,
    };

    const disabledQuery = vi.fn(async () => ({ rows: [] }));
    await createFeaturePiSession({
      role: "specialist",
      specialistId: "security",
      cfg: makeTestConfig({ agentEvents: { enabled: false } }),
      systemPrompt: "system",
      tools: [dummy],
      executors: { execute: async () => ({ ok: true }) },
      sessionContext: {
        ...sessionContext,
        pool: { query: disabledQuery, release: vi.fn() } as never,
      },
    });
    const disabled = vi.mocked(createPiSession).mock.calls.at(-1)?.[0];
    expect(disabled?.tools.map((tool) => tool.name)).toContain(REPORT_OBSTACLE_NAME);
    const disabledExecutor = disabled?.executors[REPORT_OBSTACLE_NAME];
    if (!disabledExecutor) throw new Error("report_obstacle missing when disabled");
    const disabledResult = await disabledExecutor(report, {
      signal: AbortSignal.timeout(2_000),
      toolCallId: "call-disabled",
    });
    expect(disabledResult).toEqual({ recorded: false });
    expect(disabledQuery).not.toHaveBeenCalled();

    const enabledQuery = vi.fn(async () => ({ rows: [] }));
    await createFeaturePiSession({
      role: "specialist",
      specialistId: "security",
      cfg: makeTestConfig({ agentEvents: { enabled: true } }),
      systemPrompt: "system",
      tools: [dummy],
      executors: { execute: async () => ({ ok: true }) },
      sessionContext: {
        ...sessionContext,
        pool: { query: enabledQuery, release: vi.fn() } as never,
      },
    });
    const enabled = vi.mocked(createPiSession).mock.calls.at(-1)?.[0];
    const enabledExecutor = enabled?.executors[REPORT_OBSTACLE_NAME];
    if (!enabledExecutor) throw new Error("report_obstacle missing when enabled");
    const enabledResult = await enabledExecutor(report, {
      signal: AbortSignal.timeout(2_000),
      toolCallId: "call-enabled",
    });
    expect(enabledResult).toEqual({ recorded: true });
    expect(enabledQuery).toHaveBeenCalled();
  });

  it("wires hostSignal abort through session.abort", async () => {
    const cfg = makeTestConfig({ agentEvents: { enabled: false } });
    const session = await createFeaturePiSession({
      role: "orchestrator",
      cfg,
      systemPrompt: "system",
      tools: [],
      executors: {},
      sessionContext,
    });
    const hostSignal = vi.mocked(createPiSession).mock.calls.at(-1)?.[0]?.hostSignal;
    expect(hostSignal?.aborted).toBe(false);

    await session.abort();
    expect(hostSignal?.aborted).toBe(true);
  });
});
