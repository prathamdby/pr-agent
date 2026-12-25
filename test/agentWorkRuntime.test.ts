import { beforeEach, describe, expect, it, vi } from "vitest";
import { retryTransientConnect, TRANSIENT_CONNECT_ATTEMPTS } from "../src/db/transientConnect.ts";
import { makeTestConfig } from "./helpers/config.ts";

const TEST_SETTLE_TIMEOUT_MS = 120;

const runtimeMocks = vi.hoisted(() => {
  const trace: string[] = [];
  const warnings: string[] = [];
  const warningMeta: Array<Record<string, unknown> | undefined> = [];
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (!sql.includes("AS rel_oid") && sql.includes("AS table_oid")) {
        return {
          rows: [{ table_oid: "100", schema_name: "pgboss", table_name: "job", relkind: "r" }],
        };
      }
      if (sql.includes("AS rel_oid")) {
        return {
          rows: [
            {
              rel_oid: "200",
              schema_name: "pgboss",
              rel_name: "job_name_singleton_key_idx",
              relkind: "i",
              table_oid: "100",
              table_schema: "pgboss",
              table_name: "job",
              access_method: "btree",
              is_unique: false,
              is_valid: true,
              is_ready: true,
              is_live: true,
              is_primary: false,
              nulls_not_distinct: false,
              total_atts: 2,
              key_atts: 2,
              has_expressions: false,
              predicate_expr: "(singleton_key IS NOT NULL)",
              key_columns: [
                {
                  pos: 1,
                  attnum: 1,
                  attname: "name",
                  indoption: 0,
                  isDefaultOpclass: true,
                  hasNonDefaultCollation: false,
                },
                {
                  pos: 2,
                  attnum: 2,
                  attname: "singleton_key",
                  indoption: 0,
                  isDefaultOpclass: true,
                  hasNonDefaultCollation: false,
                },
              ],
              has_constraint: false,
              is_attached_partition: false,
              has_attached_children: false,
            },
          ],
        };
      }
      return { rows: [] };
    }),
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
    stop: vi.fn(async (options?: { readonly close?: boolean }) => {
      trace.push(options?.close === false ? "boss.drain" : "boss.stop");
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
  runtimeMocks.bossInstance.stop.mockImplementation(async (options) => {
    runtimeMocks.trace.push(options?.close === false ? "boss.drain" : "boss.stop");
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

    expect(runtimeMocks.trace).toEqual([
      "boss.drain",
      "analytics.shutdown",
      "boss.stop",
      "pool.end",
    ]);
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
      "boss.drain",
      "analytics.start",
      "durable.mark",
      "analytics.done",
      "boss.stop",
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
      "boss.drain",
      "analytics.failed",
      "durable.mark",
      "boss.stop",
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

    vi.useFakeTimers();
    try {
      let settled = false;
      const closing = resources.close().then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(2 * TEST_SETTLE_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }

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

      const handle = await openAgentWorkBoss(
        makeTestConfig(),
        runtimeMocks.pool as unknown as import("pg").Pool,
      );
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

    await expect(
      openAgentWorkBoss(makeTestConfig(), runtimeMocks.pool as unknown as import("pg").Pool),
    ).rejects.toMatchObject({ code: "ENOTFOUND" });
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

    await expect(
      openAgentWorkBoss(cfg, runtimeMocks.pool as unknown as import("pg").Pool),
    ).rejects.toMatchObject({ code: "ENOTFOUND" });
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

describe("pinned advisory sessions and timeout scoping", () => {
  beforeEach(resetMocks);

  it("polls non-blockingly, releases unacquired clients before sleeping, and unlocks cleanly", async () => {
    const { withAdvisoryLock } = await import("../src/db/concurrentIndex.ts");
    const events: string[] = [];
    const delays: number[] = [];
    let clock = 0;
    let lockCalls = 0;
    const releases: Array<boolean | undefined> = [];

    const pool = {
      connect: vi.fn(async () => {
        events.push("connect");
        return {
          query: vi.fn(async (sql: string) => {
            if (sql.includes("pg_try_advisory_lock")) {
              lockCalls += 1;
              events.push(`try:${lockCalls}`);
              return { rows: [{ locked: lockCalls === 3 }] };
            }
            if (sql.includes("pg_advisory_unlock")) {
              events.push("unlock");
              return { rows: [{ unlocked: true }] };
            }
            throw new Error(`unexpected query: ${sql}`);
          }),
          release: vi.fn((destroy?: boolean) => {
            releases.push(destroy);
            events.push(`release:${destroy === true ? "destroy" : "return"}`);
          }),
        };
      }),
    } as unknown as import("pg").Pool;

    const waits: number[] = [];
    const result = await withAdvisoryLock(
      pool,
      {
        lockKey: 4_785_219,
        waitTimeoutMs: 300_000,
        pollBaseMs: 250,
        pollMaxMs: 2_000,
        now: () => clock,
        sleep: async (ms) => {
          events.push(`sleep:${ms}`);
          delays.push(ms);
          clock += ms;
        },
        onLockWait: ({ attempt }) => {
          waits.push(attempt);
        },
      },
      async () => {
        events.push("body");
        return "done";
      },
    );

    expect(result).toBe("done");
    expect(delays).toEqual([250, 500]);
    expect(waits).toEqual([1, 2]);
    expect(releases).toEqual([undefined, undefined, undefined]);
    expect(events).toEqual([
      "connect",
      "try:1",
      "release:return",
      "sleep:250",
      "connect",
      "try:2",
      "release:return",
      "sleep:500",
      "connect",
      "try:3",
      "body",
      "unlock",
      "release:return",
    ]);
  });

  it("times out after the 5-minute deadline with capped backoff", async () => {
    const { withAdvisoryLock } = await import("../src/db/concurrentIndex.ts");
    let clock = 0;
    const delays: number[] = [];
    let activeClients = 0;

    const pool = {
      connect: vi.fn(async () => {
        activeClients += 1;
        return {
          query: vi.fn(async () => ({ rows: [{ locked: false }] })),
          release: vi.fn(() => {
            activeClients -= 1;
          }),
        };
      }),
    } as unknown as import("pg").Pool;

    await expect(
      withAdvisoryLock(
        pool,
        {
          lockKey: 4_785_219,
          waitTimeoutMs: 300_000,
          pollBaseMs: 250,
          pollMaxMs: 2_000,
          now: () => clock,
          sleep: async (ms) => {
            expect(activeClients).toBe(0);
            delays.push(ms);
            clock += ms;
          },
        },
        async () => "never",
      ),
    ).rejects.toMatchObject({ code: "db.advisory_lock_timeout" });

    expect(delays.slice(0, 5)).toEqual([250, 500, 1_000, 2_000, 2_000]);
    expect(clock).toBe(300_000);
    expect(activeClients).toBe(0);
  });

  it("unlocks and rejects a late advisory acquisition past the deadline", async () => {
    const { withAdvisoryLock } = await import("../src/db/concurrentIndex.ts");
    let clock = 0;
    const queries: string[] = [];
    const release = vi.fn();

    const pool = {
      connect: vi.fn(async () => ({
        query: vi.fn(async (sql: string) => {
          queries.push(sql);
          if (sql.includes("pg_try_advisory_lock")) {
            clock = 300_005;
            return { rows: [{ locked: true }] };
          }
          return { rows: [{ unlocked: true }] };
        }),
        release,
      })),
    } as unknown as import("pg").Pool;

    await expect(
      withAdvisoryLock(
        pool,
        {
          lockKey: 4_785_219,
          waitTimeoutMs: 300_000,
          now: () => clock,
        },
        async () => "never",
      ),
    ).rejects.toMatchObject({ code: "db.advisory_lock_timeout" });

    expect(queries.some((q) => q.includes("pg_advisory_unlock"))).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it("destroys the client on uncertain acquisition failure, false unlock, or unlock error", async () => {
    const { withAdvisoryLock } = await import("../src/db/concurrentIndex.ts");

    const releaseUncertain = vi.fn();
    const uncertainPool = {
      connect: vi.fn(async () => ({
        query: vi.fn(async () => {
          throw new Error("socket reset during try lock");
        }),
        release: releaseUncertain,
      })),
    } as unknown as import("pg").Pool;
    await expect(
      withAdvisoryLock(uncertainPool, { lockKey: 1 }, async () => undefined),
    ).rejects.toThrow("socket reset during try lock");
    expect(releaseUncertain).toHaveBeenCalledTimes(1);
    expect(releaseUncertain).toHaveBeenCalledWith(true);

    const releaseFalseUnlock = vi.fn();
    const falseUnlockPool = {
      connect: vi.fn(async () => ({
        query: vi.fn(async (sql: string) =>
          sql.includes("pg_try_advisory_lock")
            ? { rows: [{ locked: true }] }
            : { rows: [{ unlocked: false }] },
        ),
        release: releaseFalseUnlock,
      })),
    } as unknown as import("pg").Pool;
    await expect(
      withAdvisoryLock(falseUnlockPool, { lockKey: 1 }, async () => "ok"),
    ).rejects.toMatchObject({ code: "db.advisory_unlock_failed" });
    expect(releaseFalseUnlock).toHaveBeenCalledTimes(1);
    expect(releaseFalseUnlock).toHaveBeenCalledWith(true);

    const releaseUnlockErr = vi.fn();
    const primaryErr = new Error("primary failure");
    const unlockErrPool = {
      connect: vi.fn(async () => ({
        query: vi.fn(async (sql: string) => {
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
          throw new Error("unlock failed");
        }),
        release: releaseUnlockErr,
      })),
    } as unknown as import("pg").Pool;
    await expect(
      withAdvisoryLock(unlockErrPool, { lockKey: 1 }, async () => {
        throw primaryErr;
      }),
    ).rejects.toBe(primaryErr);
    expect(releaseUnlockErr).toHaveBeenCalledTimes(1);
    expect(releaseUnlockErr).toHaveBeenCalledWith(true);
    expect(runtimeMocks.warnings).toContain("postgres_session_cleanup_failed");
  });

  it("captures and restores non-default timeouts and poisons the session if restoration fails", async () => {
    const { withAdvisoryLock, withSessionTimeouts } = await import("../src/db/concurrentIndex.ts");
    const setConfigCalls: Array<unknown[]> = [];
    const releaseOk = vi.fn();

    const poolOk = {
      connect: vi.fn(async () => ({
        query: vi.fn(async (sql: string, values?: unknown[]) => {
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
          if (sql.includes("pg_advisory_unlock")) return { rows: [{ unlocked: true }] };
          if (sql.includes("current_setting")) {
            return { rows: [{ statement_timeout: "45s", lock_timeout: "3s" }] };
          }
          if (sql.includes("set_config")) {
            setConfigCalls.push(values ?? []);
            return { rows: [] };
          }
          return { rows: [] };
        }),
        release: releaseOk,
      })),
    } as unknown as import("pg").Pool;

    await withAdvisoryLock(poolOk, { lockKey: 42 }, async (client, session) => {
      await withSessionTimeouts(
        client,
        session,
        { statementTimeoutMs: 0, lockTimeoutMs: 10_000 },
        async () => undefined,
      );
    });
    expect(setConfigCalls).toEqual([
      ["0", "10000ms"],
      ["45s", "3s"],
    ]);
    expect(releaseOk).toHaveBeenCalledTimes(1);
    expect(releaseOk).toHaveBeenCalledWith(undefined);

    const releaseFailedRestore = vi.fn();
    let setConfigCount = 0;
    const poolRestoreFail = {
      connect: vi.fn(async () => ({
        query: vi.fn(async (sql: string) => {
          if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
          if (sql.includes("current_setting")) {
            return { rows: [{ statement_timeout: "45s", lock_timeout: "3s" }] };
          }
          if (sql.includes("set_config")) {
            setConfigCount += 1;
            if (setConfigCount === 2) throw new Error("restore failed");
            return { rows: [] };
          }
          return { rows: [] };
        }),
        release: releaseFailedRestore,
      })),
    } as unknown as import("pg").Pool;

    await expect(
      withAdvisoryLock(poolRestoreFail, { lockKey: 42 }, async (client, session) => {
        await withSessionTimeouts(
          client,
          session,
          { statementTimeoutMs: 0, lockTimeoutMs: 10_000 },
          async () => undefined,
        );
      }),
    ).rejects.toThrow("restore failed");
    expect(releaseFailedRestore).toHaveBeenCalledTimes(1);
    expect(releaseFailedRestore).toHaveBeenCalledWith(true);
  });

  it("preserves the original migration error and destroys the client when ROLLBACK fails", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const actualMigrations =
      await vi.importActual<typeof import("../src/db/migrations.ts")>("../src/db/migrations.ts");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-agent-mig-rollback-"));
    try {
      fs.writeFileSync(path.join(dir, "049_fail_tx.sql"), "CREATE TABLE broken_tx (id int);\n");
      const sqlError = Object.assign(new Error("syntax boom"), { code: "42601" });
      const release = vi.fn();
      const pool = {
        connect: vi.fn(async () => ({
          query: vi.fn(async (sql: string) => {
            if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
            if (sql.includes("CREATE TABLE IF NOT EXISTS schema_migrations")) return { rows: [] };
            if (sql.includes("SELECT version FROM schema_migrations")) return { rows: [] };
            if (sql === "BEGIN") return { rows: [] };
            if (sql.includes("CREATE TABLE broken_tx")) throw sqlError;
            if (sql === "ROLLBACK") throw new Error("rollback connection dead");
            return { rows: [] };
          }),
          release,
        })),
      } as unknown as import("pg").Pool;

      await expect(actualMigrations.runMigrations(pool, { migrationsDir: dir })).rejects.toBe(
        sqlError,
      );
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(true);
      expect(runtimeMocks.warnings).toContain("postgres_session_cleanup_failed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
