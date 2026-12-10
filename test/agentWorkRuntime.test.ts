import { beforeEach, describe, expect, it, vi } from "vitest";
import { retryTransientConnect, TRANSIENT_CONNECT_ATTEMPTS } from "../src/db/transientConnect.ts";
import { makeTestConfig } from "./helpers/config.ts";

const TEST_SETTLE_TIMEOUT_MS = 120;

const runtimeMocks = vi.hoisted(() => {
  const trace: string[] = [];
  const warnings: string[] = [];
  const warningMeta: Array<Record<string, unknown> | undefined> = [];
  const pool = {
    end: vi.fn(async () => {
      trace.push("pool.end");
    }),
  };
  const bossInstance = {
    on: vi.fn(),
    start: vi.fn(async () => undefined),
    createQueue: vi.fn(async () => undefined),
    getQueue: vi.fn(async (name: string) =>
      name.startsWith("agent-work-ci-refresh") || name === "code-index-build"
        ? null
        : { policy: "standard", notify: true },
    ),
    updateQueue: vi.fn(async () => undefined),
    getQueueStats: vi.fn(async () => []),
    getDb: vi.fn(() => ({ executeSql: vi.fn(async () => undefined) })),
    deleteQueue: vi.fn(async () => undefined),
    stop: vi.fn(async () => {
      trace.push("boss.stop");
    }),
  };

  return {
    trace,
    warnings,
    warningMeta,
    pool,
    bossInstance,
    createPgPool: vi.fn(() => pool),
    runMigrations: vi.fn(async () => undefined),
    shutdownAnalytics: vi.fn(async () => {
      trace.push("analytics.shutdown");
    }),
  };
});

vi.mock("pg-boss", () => ({
  PgBoss: class {
    on = runtimeMocks.bossInstance.on;
    start = runtimeMocks.bossInstance.start;
    createQueue = runtimeMocks.bossInstance.createQueue;
    getQueue = runtimeMocks.bossInstance.getQueue;
    updateQueue = runtimeMocks.bossInstance.updateQueue;
    getQueueStats = runtimeMocks.bossInstance.getQueueStats;
    getDb = runtimeMocks.bossInstance.getDb;
    deleteQueue = runtimeMocks.bossInstance.deleteQueue;
    stop = runtimeMocks.bossInstance.stop;
  },
}));

vi.mock("../src/db/postgres.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/postgres.ts")>();
  return { ...actual, createPgPool: runtimeMocks.createPgPool };
});

vi.mock("../src/db/migrations.ts", () => ({ runMigrations: runtimeMocks.runMigrations }));

vi.mock("../src/analytics/index.ts", () => ({
  shutdownAnalytics: runtimeMocks.shutdownAnalytics,
}));

vi.mock("../src/db/transientConnect.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/transientConnect.ts")>();
  return {
    ...actual,
    retryTransientConnect: (
      operation: () => Promise<unknown>,
      sleep?: (delayMs: number) => Promise<void>,
    ) => actual.retryTransientConnect(operation, sleep ?? (async () => undefined)),
  };
});

vi.mock("../src/evlog.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/evlog.ts")>();
  return {
    ...actual,
    logWarn: (event: string, meta?: Record<string, unknown>) => {
      runtimeMocks.warnings.push(event);
      runtimeMocks.warningMeta.push(meta);
    },
  };
});

function connectError(code: string): Error {
  const error = new Error(`connect ${code}`);
  return Object.assign(error, { code });
}

function resetMocks() {
  runtimeMocks.trace.length = 0;
  runtimeMocks.warnings.length = 0;
  runtimeMocks.warningMeta.length = 0;
  runtimeMocks.runMigrations.mockReset();
  runtimeMocks.runMigrations.mockResolvedValue(undefined);
  runtimeMocks.bossInstance.start.mockReset();
  runtimeMocks.bossInstance.start.mockResolvedValue(undefined);
  runtimeMocks.bossInstance.createQueue.mockReset();
  runtimeMocks.bossInstance.createQueue.mockResolvedValue(undefined);
  runtimeMocks.bossInstance.deleteQueue.mockReset();
  runtimeMocks.bossInstance.deleteQueue.mockResolvedValue(undefined);
  runtimeMocks.bossInstance.stop.mockReset();
  runtimeMocks.bossInstance.stop.mockImplementation(async () => {
    runtimeMocks.trace.push("boss.stop");
  });
  runtimeMocks.pool.end.mockClear();
  runtimeMocks.shutdownAnalytics.mockReset();
  runtimeMocks.shutdownAnalytics.mockImplementation(async () => {
    runtimeMocks.trace.push("analytics.shutdown");
  });
}

describe("agent work runtime teardown", () => {
  beforeEach(resetMocks);

  it("shuts down analytics after pg-boss drains", async () => {
    const { openAgentWorkScheduler } = await import("../src/agentWork/runtime.ts");
    const cfg = makeTestConfig();
    const handle = await openAgentWorkScheduler(cfg);
    await handle.close();

    expect(runtimeMocks.bossInstance.stop).toHaveBeenCalledWith({
      close: true,
      graceful: true,
      timeout: cfg.queue.shutdownDrainTimeoutSeconds * 1000,
    });
    expect(runtimeMocks.trace).toEqual(["boss.stop", "analytics.shutdown", "pool.end"]);
  });

  it("releases the pool after the boss drain and analytics shutdown on worker close", async () => {
    const { openAgentWorkWorkerResources } = await import("../src/agentWork/runtime.ts");
    const cfg = makeTestConfig({ runtime: { role: "worker" } });
    const resources = await openAgentWorkWorkerResources(cfg);
    await resources.close();

    expect(runtimeMocks.trace).toEqual(["boss.stop", "analytics.shutdown", "pool.end"]);
    expect(runtimeMocks.shutdownAnalytics).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.warnings).not.toContain("agent_worker_shutdown_incomplete");
  });

  it("overlaps delayed analytics with the durable reserve before ending the pool", async () => {
    const { openAgentWorkWorkerResources } = await import("../src/agentWork/runtime.ts");
    const cfg = makeTestConfig({ runtime: { role: "worker" } });
    const resources = await openAgentWorkWorkerResources(cfg, {
      settleTimeoutMs: TEST_SETTLE_TIMEOUT_MS,
    });

    let durableResolved = false;
    let releaseDurable: () => void = () => undefined;
    const durable = new Promise<void>((resolve) => {
      releaseDurable = () => {
        durableResolved = true;
        runtimeMocks.trace.push("durable.mark");
        resolve();
      };
    });
    let resumeAnalytics: () => void = () => undefined;
    runtimeMocks.shutdownAnalytics.mockImplementationOnce(async () => {
      runtimeMocks.trace.push("analytics.start");
      await new Promise<void>((resolve) => {
        resumeAnalytics = resolve;
      });
      releaseDurable();
      runtimeMocks.trace.push("analytics.done");
    });

    void resources.executions.track(() => durable, { durable: true });
    const started = Date.now();
    const closing = resources.close();
    await vi.waitFor(
      () => {
        expect(runtimeMocks.trace).toContain("analytics.start");
      },
      { timeout: 2_000 },
    );
    const poolEndedBeforeRelease = runtimeMocks.trace.includes("pool.end");
    resumeAnalytics();
    await closing;

    expect(poolEndedBeforeRelease).toBe(false);
    expect(durableResolved).toBe(true);
    expect(runtimeMocks.trace).toEqual([
      "boss.stop",
      "analytics.start",
      "durable.mark",
      "analytics.done",
      "pool.end",
    ]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(runtimeMocks.shutdownAnalytics).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.warnings).not.toContain("agent_worker_shutdown_incomplete");
  });

  it("waits for durable marks before propagating an analytics shutdown failure", async () => {
    const { openAgentWorkWorkerResources } = await import("../src/agentWork/runtime.ts");
    const cfg = makeTestConfig({ runtime: { role: "worker" } });
    const resources = await openAgentWorkWorkerResources(cfg, {
      settleTimeoutMs: TEST_SETTLE_TIMEOUT_MS,
    });

    const analyticsError = new Error("analytics shutdown failed");
    runtimeMocks.shutdownAnalytics.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      runtimeMocks.trace.push("analytics.failed");
      throw analyticsError;
    });
    let releaseDurable: () => void = () => undefined;
    const durable = new Promise<void>((resolve) => {
      releaseDurable = () => {
        runtimeMocks.trace.push("durable.mark");
        resolve();
      };
    });
    void resources.executions.track(() => durable, { durable: true });

    const closing = resources.close().catch((error: unknown) => error);
    await vi.waitFor(
      () => {
        expect(runtimeMocks.trace).toContain("analytics.failed");
      },
      { timeout: 2_000 },
    );
    const poolEndedBeforeRelease = runtimeMocks.trace.includes("pool.end");
    releaseDurable();
    const result = await closing;

    expect(poolEndedBeforeRelease).toBe(false);
    expect(result).toBe(analyticsError);
    expect(runtimeMocks.trace).toEqual([
      "boss.stop",
      "analytics.failed",
      "durable.mark",
      "pool.end",
    ]);
    expect(runtimeMocks.shutdownAnalytics).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.warnings).not.toContain("agent_worker_shutdown_incomplete");
  });

  it("warns and still ends the pool when a durable dispatch outlasts the reserve", async () => {
    const { openAgentWorkWorkerResources } = await import("../src/agentWork/runtime.ts");
    const cfg = makeTestConfig({ runtime: { role: "worker" } });
    const resources = await openAgentWorkWorkerResources(cfg, {
      settleTimeoutMs: TEST_SETTLE_TIMEOUT_MS,
    });

    let releaseDurable: () => void = () => undefined;
    const durable = new Promise<void>((resolve) => {
      releaseDurable = resolve;
    });
    void resources.executions.track(() => durable, { durable: true });

    const started = Date.now();
    await resources.close();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(2 * TEST_SETTLE_TIMEOUT_MS);
    expect(elapsed).toBeLessThan(2_000);
    expect(runtimeMocks.warnings).toContain("agent_worker_shutdown_incomplete");
    expect(runtimeMocks.warningMeta).toContainEqual(
      expect.objectContaining({ settleTimeoutMs: TEST_SETTLE_TIMEOUT_MS }),
    );
    expect(runtimeMocks.trace[runtimeMocks.trace.length - 1]).toBe("pool.end");

    releaseDurable();
    await durable;
  });
});

describe("agent work runtime boot", () => {
  beforeEach(resetMocks);

  it.each(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT"] as const)(
    "opens the pool after one %s connect failure",
    async (code) => {
      runtimeMocks.runMigrations
        .mockRejectedValueOnce(connectError(code))
        .mockResolvedValueOnce(undefined);
      const { openAgentWorkPool } = await import("../src/agentWork/runtime.ts");

      const handle = await openAgentWorkPool(makeTestConfig());
      await handle.close();

      expect(runtimeMocks.runMigrations).toHaveBeenCalledTimes(2);
      expect(runtimeMocks.warnings).toEqual(["postgres_connect_retry"]);
    },
  );

  it.each(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT"] as const)(
    "starts pg-boss after one %s connect failure",
    async (code) => {
      runtimeMocks.bossInstance.start
        .mockRejectedValueOnce(connectError(code))
        .mockResolvedValueOnce(undefined);
      const { openAgentWorkBoss } = await import("../src/agentWork/runtime.ts");

      const handle = await openAgentWorkBoss(makeTestConfig());
      await handle.close();

      expect(runtimeMocks.bossInstance.start).toHaveBeenCalledTimes(2);
      expect(runtimeMocks.warnings).toEqual(["postgres_connect_retry"]);
    },
  );

  it("fails pool boot when ENOTFOUND outlasts the bound", async () => {
    runtimeMocks.runMigrations.mockRejectedValue(connectError("ENOTFOUND"));
    const { openAgentWorkPool } = await import("../src/agentWork/runtime.ts");

    await expect(openAgentWorkPool(makeTestConfig())).rejects.toMatchObject({ code: "ENOTFOUND" });
    expect(runtimeMocks.runMigrations).toHaveBeenCalledTimes(TRANSIENT_CONNECT_ATTEMPTS);
    expect(runtimeMocks.pool.end).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.warnings).toHaveLength(TRANSIENT_CONNECT_ATTEMPTS - 1);
  });

  it("fails pg-boss boot when ENOTFOUND outlasts the bound", async () => {
    runtimeMocks.bossInstance.start.mockRejectedValue(connectError("ENOTFOUND"));
    const { openAgentWorkBoss } = await import("../src/agentWork/runtime.ts");

    await expect(openAgentWorkBoss(makeTestConfig())).rejects.toMatchObject({ code: "ENOTFOUND" });
    expect(runtimeMocks.bossInstance.start).toHaveBeenCalledTimes(TRANSIENT_CONNECT_ATTEMPTS);
    expect(runtimeMocks.warnings).toHaveLength(TRANSIENT_CONNECT_ATTEMPTS - 1);
  });

  it("fails pool boot on the first non-transient connect error", async () => {
    runtimeMocks.runMigrations.mockRejectedValue(connectError("28P01"));
    const { openAgentWorkPool } = await import("../src/agentWork/runtime.ts");

    await expect(openAgentWorkPool(makeTestConfig())).rejects.toMatchObject({ code: "28P01" });
    expect(runtimeMocks.runMigrations).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.pool.end).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.warnings).not.toContain("postgres_connect_retry");
  });

  it("fails pg-boss boot on the first queue setup error and stops the boss", async () => {
    runtimeMocks.bossInstance.createQueue.mockRejectedValueOnce(connectError("ENOTFOUND"));
    const { openAgentWorkBoss } = await import("../src/agentWork/runtime.ts");
    const cfg = makeTestConfig();

    await expect(openAgentWorkBoss(cfg)).rejects.toMatchObject({ code: "ENOTFOUND" });
    expect(runtimeMocks.bossInstance.start).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.bossInstance.stop).toHaveBeenCalledWith({
      close: true,
      graceful: true,
      timeout: cfg.queue.shutdownDrainTimeoutSeconds * 1000,
    });
    expect(runtimeMocks.warnings).not.toContain("postgres_connect_retry");
  });

  it("records the backoff until ENOTFOUND exhausts the bound", async () => {
    const delays: number[] = [];
    let attempts = 0;

    await expect(
      retryTransientConnect(
        async () => {
          attempts += 1;
          throw connectError("ENOTFOUND");
        },
        async (delayMs) => {
          delays.push(delayMs);
        },
      ),
    ).rejects.toMatchObject({ code: "ENOTFOUND" });

    expect(attempts).toBe(TRANSIENT_CONNECT_ATTEMPTS);
    expect(delays).toEqual([250, 500, 1_000, 2_000, 2_000, 2_000, 2_000]);
  });

  it("stops when the backoff wait rejects", async () => {
    let attempts = 0;

    await expect(
      retryTransientConnect(
        async () => {
          attempts += 1;
          throw connectError("ENOTFOUND");
        },
        async () => {
          throw new Error("clock failed");
        },
      ),
    ).rejects.toThrow("clock failed");

    expect(attempts).toBe(1);
  });
});
