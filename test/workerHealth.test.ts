import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import type { Pool, PoolClient, QueryResult } from "pg";
import type { QueueResult } from "pg-boss";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reconcilePendingIntents } from "../src/agentWork/publishOnce.ts";
import {
  collectQueueDiagnostics,
  evaluateWorkerReadiness,
  logQueueDiagnosticsReport,
  probeWorkerDependencies,
  startPeriodicQueueDiagnostics,
  startWorkerHealthServer,
  type WorkerReadinessSnapshot,
  WORKER_CONSUMER_QUEUES,
} from "../src/agentWork/workerHealth.ts";
import {
  createLeaseFenceRunner,
  lockLeaseForShare,
  populateBotIdentityCacheWithRetry,
  readCachedBotIdentity,
  withEpochLeaseFence,
  withLeaseFence,
  writeCachedBotIdentity,
} from "../src/db/leaseFence.ts";
import { parseMigrationSql } from "../src/db/migrationSql.ts";
import { AppError } from "../src/errors/appError.ts";
import { REVIEW_QUEUE } from "../src/settings/index.ts";
import * as evlog from "../src/evlog.ts";

function queueRow(queue: string, counts: Partial<QueueResult> = {}): QueueResult {
  return {
    name: queue,
    deferredCount: 0,
    queuedCount: 0,
    readyCount: 0,
    activeCount: 0,
    failedCount: 0,
    totalCount: 0,
    completedDelta: 0,
    failedDelta: 0,
    createdDelta: 0,
    deltaSeconds: null,
    deltaOn: null,
    table: "job_common",
    createdOn: new Date(0),
    updatedOn: new Date(0),
    singletonsActive: null,
    ...counts,
  };
}

describe("evaluateWorkerReadiness", () => {
  it("is ready when consumers are registered and dependencies respond", () => {
    const snapshot = evaluateWorkerReadiness({
      registeredQueues: new Set(WORKER_CONSUMER_QUEUES),
      postgresOk: true,
      pgBossInstalled: true,
    });
    expect(snapshot).toEqual({ ready: true, reasons: [], missingQueues: [] });
  });

  it("fails when consumers are missing even if postgres is up", () => {
    const snapshot = evaluateWorkerReadiness({
      registeredQueues: new Set([REVIEW_QUEUE]),
      postgresOk: true,
      pgBossInstalled: true,
    });
    expect(snapshot.ready).toBe(false);
    expect(snapshot.reasons).toContain("consumers_not_registered");
    expect(snapshot.missingQueues).toContain("agent-work-ack");
  });

  it("fails when postgres or pg-boss is down", () => {
    expect(
      evaluateWorkerReadiness({
        registeredQueues: new Set(WORKER_CONSUMER_QUEUES),
        postgresOk: false,
        pgBossInstalled: true,
      }).reasons,
    ).toContain("postgres_unreachable");
    expect(
      evaluateWorkerReadiness({
        registeredQueues: new Set(WORKER_CONSUMER_QUEUES),
        postgresOk: true,
        pgBossInstalled: false,
      }).reasons,
    ).toContain("pg_boss_not_installed");
  });
});

describe("probeWorkerDependencies", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("times out a hung postgres ping without sleeping the test clock", async () => {
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const timers: Array<{ ms: number; cb: () => void }> = [];
    const setTimeoutFn = ((cb: () => void, ms?: number) => {
      timers.push({ ms: ms ?? 0, cb });
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    const clearTimeoutFn = vi.fn() as unknown as typeof clearTimeout;

    const pending = probeWorkerDependencies(
      { query: () => new Promise(() => undefined) } as unknown as Pick<import("pg").Pool, "query">,
      { isInstalled: async () => true },
      { pingTimeoutMs: 25, setTimeoutFn, clearTimeoutFn },
    );
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(25);
    timers[0]?.cb();
    await expect(pending).resolves.toEqual({ postgresOk: false, pgBossInstalled: true });
    expect(logWarn).toHaveBeenCalledWith("worker_readiness_postgres_timeout", {
      pingTimeoutMs: 25,
    });
  });

  it("warns when postgres ping or pg-boss check rejects", async () => {
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    await expect(
      probeWorkerDependencies(
        { query: async () => Promise.reject(new Error("db down")) },
        { isInstalled: async () => Promise.reject(new Error("boss down")) },
      ),
    ).resolves.toEqual({ postgresOk: false, pgBossInstalled: false });
    expect(logWarn).toHaveBeenCalledWith(
      "worker_readiness_postgres_failed",
      expect.objectContaining({ message: "db down" }),
    );
    expect(logWarn).toHaveBeenCalledWith(
      "worker_readiness_pgboss_failed",
      expect.objectContaining({ message: "boss down" }),
    );
  });

  it("times out a hung pg-boss install probe", async () => {
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const timers: Array<{ ms: number; cb: () => void }> = [];
    const setTimeoutFn = ((cb: () => void, ms?: number) => {
      timers.push({ ms: ms ?? 0, cb });
      return timers.length as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    const clearTimeoutFn = vi.fn() as unknown as typeof clearTimeout;

    const pending = probeWorkerDependencies(
      { query: async () => ({ rows: [] }) } as unknown as Pick<Pool, "query">,
      { isInstalled: () => new Promise<boolean>(() => undefined) },
      { pingTimeoutMs: 25, setTimeoutFn, clearTimeoutFn },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(timers).toHaveLength(2);
    expect(clearTimeoutFn).toHaveBeenCalledTimes(1);
    expect(timers[1]?.ms).toBe(25);
    timers[1]?.cb();
    await expect(pending).resolves.toEqual({ postgresOk: true, pgBossInstalled: false });
    expect(logWarn).toHaveBeenCalledWith("worker_readiness_pgboss_timeout", {
      pingTimeoutMs: 25,
    });
    expect(clearTimeoutFn).toHaveBeenCalledTimes(1);
  });

  it("preserves a false pg-boss install probe result", async () => {
    await expect(
      probeWorkerDependencies(
        { query: async () => ({ rows: [] }) } as unknown as Pick<Pool, "query">,
        { isInstalled: async () => false },
      ),
    ).resolves.toEqual({ postgresOk: true, pgBossInstalled: false });
  });
});

function serverBaseUrl(server: Server): string {
  const address = server.address();
  if (address == null || typeof address === "string") {
    throw new Error("health server is not listening on a TCP port");
  }
  return `http://127.0.0.1:${address.port}`;
}

describe("startWorkerHealthServer", () => {
  it("binds an explicit worker health host override", async () => {
    const health = await startWorkerHealthServer({
      port: 0,
      host: "0.0.0.0",
      readinessCacheTtlMs: 0,
      getReadiness: async () => ({ ready: true, reasons: [], missingQueues: [] }),
    });
    try {
      const address = health.server.address();
      expect(typeof address === "object" && address !== null ? address.address : null).toBe(
        "0.0.0.0",
      );
    } finally {
      await health.close();
    }
  });

  it("serves health, readiness, rejection, and not-found responses", async () => {
    let getReadiness: () => Promise<WorkerReadinessSnapshot> = async () => ({
      ready: true,
      reasons: [],
      missingQueues: [],
    });
    const health = await startWorkerHealthServer({
      port: 0,
      readinessCacheTtlMs: 0,
      getReadiness: () => getReadiness(),
    });
    try {
      const address = health.server.address();
      expect(typeof address === "object" && address !== null ? address.address : null).toBe(
        "127.0.0.1",
      );
      const base = serverBaseUrl(health.server);

      const healthResponse = await fetch(`${base}/health`);
      expect(healthResponse.status).toBe(200);
      expect(await healthResponse.text()).toBe("ok");

      const readyResponse = await fetch(`${base}/ready`);
      expect(readyResponse.status).toBe(200);
      expect(await readyResponse.text()).toBe("ready");

      getReadiness = async () => ({
        ready: false,
        reasons: ["postgres_unreachable", "consumers_not_registered"],
        missingQueues: [],
      });
      const notReadyResponse = await fetch(`${base}/ready`);
      expect(notReadyResponse.status).toBe(503);
      expect(await notReadyResponse.text()).toBe(
        "not ready: postgres_unreachable,consumers_not_registered",
      );

      getReadiness = async () => {
        throw new Error("probe exploded with secret postgres://u:pw@db");
      };
      const failedResponse = await fetch(`${base}/ready`);
      expect(failedResponse.status).toBe(503);
      expect(await failedResponse.text()).toBe("not ready: readiness_probe_failed");

      const missingResponse = await fetch(`${base}/missing`);
      expect(missingResponse.status).toBe(404);
      expect(await missingResponse.text()).toBe("");
    } finally {
      await health.close();
    }
  });

  it("rejects when the server emits a listen error", async () => {
    let errorListener: ((error: Error) => void) | undefined;
    const fakeServer = {
      on: vi.fn(() => fakeServer),
      once: vi.fn((event: string, listener: (error: Error) => void) => {
        if (event === "error") errorListener = listener;
        return fakeServer;
      }),
      off: vi.fn(() => fakeServer),
      listen: vi.fn(() => {
        queueMicrotask(() => {
          errorListener?.(Object.assign(new Error("address in use"), { code: "EADDRINUSE" }));
        });
      }),
    } as unknown as Server;

    await expect(
      startWorkerHealthServer({
        port: 0,
        getReadiness: async () => ({ ready: true, reasons: [], missingQueues: [] }),
        serverFactory: () => fakeServer,
      }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(fakeServer.off).toHaveBeenCalledWith("listening", expect.any(Function));
  });

  it("closes within the timeout while a readiness request hangs", async () => {
    let readyRequested: () => void = () => undefined;
    const requested = new Promise<void>((resolve) => {
      readyRequested = resolve;
    });
    const health = await startWorkerHealthServer({
      port: 0,
      closeTimeoutMs: 50,
      getReadiness: () => {
        readyRequested();
        return new Promise<WorkerReadinessSnapshot>(() => undefined);
      },
    });
    const pending = fetch(`${serverBaseUrl(health.server)}/ready`).catch(() => undefined);
    await requested;
    const startedAt = Date.now();
    await health.close();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    await pending;
  });

  it("caches readiness results within TTL and times out hung readiness probes with static reason", async () => {
    const probe = vi.fn(async () => ({
      ready: true,
      reasons: [],
      missingQueues: [],
    }));
    const health = await startWorkerHealthServer({
      port: 0,
      readinessCacheTtlMs: 5_000,
      getReadiness: probe,
    });
    try {
      const base = serverBaseUrl(health.server);
      expect((await fetch(`${base}/ready`)).status).toBe(200);
      expect((await fetch(`${base}/ready`)).status).toBe(200);
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      await health.close();
    }

    const timedOutHealth = await startWorkerHealthServer({
      port: 0,
      readinessCacheTtlMs: 0,
      readinessTimeoutMs: 25,
      getReadiness: () => new Promise<WorkerReadinessSnapshot>(() => undefined),
    });
    try {
      const res = await fetch(`${serverBaseUrl(timedOutHealth.server)}/ready`);
      expect(res.status).toBe(503);
      expect(await res.text()).toBe("not ready: readiness_probe_timeout");
    } finally {
      await timedOutHealth.close();
    }
  });
});

describe("collectQueueDiagnostics", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports depth, DLQ totals, and oldest running work item", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const getQueueStats = vi.fn(async () => []);
    const getQueues = vi.fn(async (queues: string[] = []) =>
      queues.map((queue) =>
        queueRow(queue, {
          deferredCount: 1,
          queuedCount: 2,
          readyCount: 2,
          activeCount: 3,
          failedCount: 0,
          totalCount: 5,
        }),
      ),
    );
    const pool = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ age_ms: "45000" }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(new Error("causes unavailable")),
    } as unknown as Pick<import("pg").Pool, "query">;
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);

    const report = await collectQueueDiagnostics({
      boss: { getQueueStats, getQueues },
      pool,
      now,
      diagnosticQueues: [REVIEW_QUEUE],
      dlqQueues: ["agent-work-review-dead"],
    });

    expect(getQueues).toHaveBeenCalledTimes(1);
    expect(getQueues).toHaveBeenCalledWith([REVIEW_QUEUE, "agent-work-review-dead"]);
    expect(getQueueStats).not.toHaveBeenCalled();
    expect(report.queues).toEqual([
      {
        queue: REVIEW_QUEUE,
        queued: 2,
        active: 3,
        total: 5,
        deferred: 1,
        failed: 0,
      },
    ]);
    expect(report.deadLetters).toEqual([
      { queue: "agent-work-review-dead", queued: 2, total: 5, newestAt: null, causes: [] },
    ]);
    expect(logWarn).toHaveBeenCalledWith("agent_dead_letter_causes_failed", {
      message: "causes unavailable",
    });
    const reported = new Map<string, string>();
    logQueueDiagnosticsReport(report, reported);
    logQueueDiagnosticsReport(report, reported);
    expect(
      logWarn.mock.calls.filter(([event]) => event === "agent_dead_letter_non_empty"),
    ).toHaveLength(1);
    expect(report.oldestRunningWorkItemAgeMs).toBe(45_000);
    expect(report.staleQueuedWorkItems).toEqual([]);
    expect(report.lostRunningWorkItems).toEqual([]);
    expect(report.at).toBe(now.toISOString());
  });

  it("batches diagnostic and dead-letter lanes without duplicating shared names", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const getQueueStats = vi.fn(async () => []);
    const getQueues = vi.fn(async () => [
      queueRow("agent-work-ack-dead", { queuedCount: 4, totalCount: 6 }),
      queueRow(REVIEW_QUEUE, { deferredCount: 2, queuedCount: 5, activeCount: 1, totalCount: 8 }),
      queueRow("agent-work-ask-dead", { queuedCount: 0, totalCount: 1 }),
    ]);
    const pool = {
      query: vi.fn(async () => ({ rows: [] })),
    } as unknown as Pick<import("pg").Pool, "query">;

    const report = await collectQueueDiagnostics({
      boss: { getQueueStats, getQueues },
      pool,
      now,
      diagnosticQueues: [REVIEW_QUEUE, "agent-work-ack-dead"],
      dlqQueues: ["agent-work-ack-dead", "agent-work-ask-dead"],
    });

    expect(getQueues).toHaveBeenCalledTimes(1);
    expect(getQueues).toHaveBeenCalledWith([
      REVIEW_QUEUE,
      "agent-work-ack-dead",
      "agent-work-ask-dead",
    ]);
    expect(getQueueStats).not.toHaveBeenCalled();
    expect(report.queues).toEqual([
      { queue: REVIEW_QUEUE, queued: 5, active: 1, total: 8, deferred: 2, failed: 0 },
      { queue: "agent-work-ack-dead", queued: 4, active: 0, total: 6, deferred: 0, failed: 0 },
    ]);
    expect(report.deadLetters).toEqual([
      { queue: "agent-work-ack-dead", queued: 4, total: 6, newestAt: null, causes: [] },
      { queue: "agent-work-ask-dead", queued: 0, total: 1, newestAt: null, causes: [] },
    ]);
  });

  it("refreshes unmonitored non-empty queues through getQueueStats", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const getQueues = vi.fn(async () => [queueRow(REVIEW_QUEUE)]);
    const getQueueStats = vi.fn(async (queue: string) => [
      {
        name: queue,
        deferredCount: 0,
        queuedCount: 3,
        readyCount: 3,
        activeCount: 0,
        failedCount: 0,
        totalCount: 3,
        completedDelta: null,
        failedDelta: null,
        createdDelta: null,
        deltaSeconds: null,
        deltaOn: null,
        capturedOn: now,
      },
    ]);
    const pool = {
      query: vi.fn(async (sql: string) =>
        sql.includes("monitor_on") ? { rows: [{ name: REVIEW_QUEUE }] } : { rows: [] },
      ),
    } as unknown as Pick<import("pg").Pool, "query">;

    const report = await collectQueueDiagnostics({
      boss: { getQueueStats, getQueues },
      pool,
      now,
      diagnosticQueues: [REVIEW_QUEUE],
      dlqQueues: [],
    });

    expect(getQueues).toHaveBeenCalledTimes(1);
    expect(getQueueStats).toHaveBeenCalledTimes(1);
    expect(getQueueStats).toHaveBeenCalledWith(REVIEW_QUEUE);
    expect(report.queues).toEqual([
      { queue: REVIEW_QUEUE, queued: 3, active: 0, total: 3, deferred: 0, failed: 0 },
    ]);
  });

  it("rejects when a requested queue is missing from the batched rows", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const pool = {
      query: vi.fn(async () => ({ rows: [] })),
    } as unknown as Pick<import("pg").Pool, "query">;

    await expect(
      collectQueueDiagnostics({
        boss: {
          getQueueStats: vi.fn(async () => []),
          getQueues: vi.fn(async () => [queueRow(REVIEW_QUEUE)]),
        },
        pool,
        now,
        diagnosticQueues: [REVIEW_QUEUE],
        dlqQueues: ["agent-work-review-dead"],
      }),
    ).rejects.toThrow("Queue agent-work-review-dead does not exist");
  });

  it("falls back to per-queue stats when getQueues is unavailable", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const getQueueStats = vi.fn(async (queue: string) => [
      {
        name: queue,
        deferredCount: 1,
        queuedCount: 2,
        readyCount: 2,
        activeCount: 3,
        failedCount: 0,
        totalCount: 4,
        completedDelta: null,
        failedDelta: null,
        createdDelta: null,
        deltaSeconds: null,
        deltaOn: null,
        capturedOn: now,
      },
    ]);
    const pool = {
      query: vi.fn(async () => ({ rows: [] })),
    } as unknown as Pick<import("pg").Pool, "query">;

    const report = await collectQueueDiagnostics({
      boss: { getQueueStats },
      pool,
      now,
      diagnosticQueues: [REVIEW_QUEUE],
      dlqQueues: [],
    });

    expect(getQueueStats).toHaveBeenCalledTimes(1);
    expect(report.queues).toEqual([
      { queue: REVIEW_QUEUE, queued: 2, active: 3, total: 4, deferred: 1, failed: 0 },
    ]);
  });

  it("skips getQueues when no queues are requested", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const getQueues = vi.fn(async () => [queueRow(REVIEW_QUEUE)]);
    const pool = {
      query: vi.fn(async () => ({ rows: [] })),
    } as unknown as Pick<import("pg").Pool, "query">;

    const report = await collectQueueDiagnostics({
      boss: { getQueueStats: vi.fn(async () => []), getQueues },
      pool,
      now,
      diagnosticQueues: [],
      dlqQueues: [],
    });

    expect(getQueues).not.toHaveBeenCalled();
    expect(report.queues).toEqual([]);
    expect(report.deadLetters).toEqual([]);
  });

  it("warns on queued leased work whose resource has no live lease", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const pool = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            {
              id: "wi-stale",
              resource_key: "o/r#5",
              work_type: "review",
              age_seconds: "612.5",
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] }),
    } as unknown as Pick<import("pg").Pool, "query">;

    const report = await collectQueueDiagnostics({
      boss: { getQueues: vi.fn(async () => []), getQueueStats: vi.fn(async () => []) },
      pool,
      now,
      diagnosticQueues: [],
      dlqQueues: [],
    });

    expect(report.staleQueuedWorkItems).toEqual([
      { workItemId: "wi-stale", resourceKey: "o/r#5", workType: "review", ageSeconds: 612 },
    ]);
    const staleSql = vi.mocked(pool.query).mock.calls[1]?.[0];
    expect(staleSql).toContain("NOT EXISTS");
    expect(staleSql).toContain("pgboss.job");
    logQueueDiagnosticsReport(report);
    expect(logWarn).toHaveBeenCalledWith(
      "agent_work_queued_stale",
      expect.objectContaining({
        workItemId: "wi-stale",
        resourceKey: "o/r#5",
        workType: "review",
        ageSeconds: 612,
      }),
    );
  });

  it("reports running leased work whose lease lapsed and whose job is gone", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const pool = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            {
              id: "wi-lost",
              resource_key: "o/r#7",
              work_type: "review",
              age_seconds: "1300.2",
            },
          ],
        }),
    } as unknown as Pick<import("pg").Pool, "query">;

    const report = await collectQueueDiagnostics({
      boss: { getQueueStats: vi.fn(async () => []) },
      pool,
      now,
      diagnosticQueues: [],
      dlqQueues: [],
    });

    expect(report.lostRunningWorkItems).toEqual([
      { workItemId: "wi-lost", resourceKey: "o/r#7", workType: "review", ageSeconds: 1300 },
    ]);
    const lostSql = vi.mocked(pool.query).mock.calls[2]?.[0];
    expect(lostSql).toContain("status = 'running'");
    expect(lostSql).toContain("pgboss.job");
    logQueueDiagnosticsReport(report);
    expect(logWarn).toHaveBeenCalledWith(
      "agent_work_running_lost",
      expect.objectContaining({
        workItemId: "wi-lost",
        resourceKey: "o/r#7",
        workType: "review",
        ageSeconds: 1300,
      }),
    );
  });

  it("logs and marks the report degraded when diagnostics SQL fails", async () => {
    const now = new Date("2026-07-26T12:00:00.000Z");
    const logError = vi.spyOn(evlog, "logError").mockImplementation(() => undefined);
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const dbFailure = Object.assign(new Error("connection terminated"), { code: "57P01" });
    const pool = {
      query: vi.fn().mockRejectedValue(dbFailure),
    } as unknown as Pick<import("pg").Pool, "query">;

    const report = await collectQueueDiagnostics({
      boss: { getQueueStats: vi.fn(async () => []) },
      pool,
      now,
      diagnosticQueues: [],
      dlqQueues: [],
    });

    expect(report.degraded).toBe(true);
    expect(report.dbError).toEqual({
      message: "connection terminated",
      errorCode: "57P01",
    });
    expect(logError).toHaveBeenCalledWith(
      "agent_queue_diagnostics_db_failed",
      expect.objectContaining({
        message: "connection terminated",
        errorCode: "57P01",
      }),
      dbFailure,
    );
    logQueueDiagnosticsReport(report);
    expect(logWarn).toHaveBeenCalledWith(
      "agent_queue_diagnostics_degraded",
      expect.objectContaining({
        errorCode: "57P01",
      }),
    );
  });

  it("stays silent for healthy empty queues and warns on backlog, DLQ, and old running work", () => {
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    logQueueDiagnosticsReport({
      at: "2026-07-26T12:00:00.000Z",
      queues: [{ queue: REVIEW_QUEUE, queued: 0, active: 0, total: 0, deferred: 0, failed: 0 }],
      deadLetters: [
        { queue: "agent-work-review-dead", queued: 0, total: 0, newestAt: null, causes: [] },
      ],
      oldestRunningWorkItemAgeMs: null,
      staleQueuedWorkItems: [],
      lostRunningWorkItems: [],
    });
    expect(logWarn).not.toHaveBeenCalled();

    logQueueDiagnosticsReport({
      at: "2026-07-26T12:00:00.000Z",
      queues: [{ queue: REVIEW_QUEUE, queued: 12, active: 2, total: 25, deferred: 10, failed: 1 }],
      deadLetters: [
        { queue: "agent-work-review-dead", queued: 3, total: 3, newestAt: null, causes: [] },
      ],
      oldestRunningWorkItemAgeMs: 400_000,
      staleQueuedWorkItems: [],
      lostRunningWorkItems: [],
    });
    const events = logWarn.mock.calls.map(([event]) => event);
    expect(events).toContain("agent_queue_depth_high");
    expect(events).toContain("agent_queue_deferred_high");
    expect(events).toContain("agent_queue_failed_present");
    expect(events).toContain("agent_dead_letter_non_empty");
    expect(events).toContain("agent_work_item_age_high");
  });
});

describe("startPeriodicQueueDiagnostics", () => {
  it("fires ticks on the injected interval without real sleeps", async () => {
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const callbacks: Array<() => void> = [];
    const setIntervalFn = ((cb: () => void) => {
      callbacks.push(cb);
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    const clearIntervalFn = vi.fn() as unknown as typeof clearInterval;
    const tick = vi.fn(async () => undefined);
    const now = new Date("2026-07-26T12:00:00.000Z");

    const loop = startPeriodicQueueDiagnostics({
      intervalMs: 60_000,
      now: () => now,
      tick,
      setIntervalFn,
      clearIntervalFn,
    });

    expect(callbacks).toHaveLength(1);
    callbacks[0]?.();
    expect(tick).toHaveBeenCalledWith(now);
    loop.stop();
    expect(clearIntervalFn).toHaveBeenCalledWith(1);
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("warns when a diagnostics tick overlaps an in-flight sweep", async () => {
    const logWarn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    const callbacks: Array<() => void> = [];
    const setIntervalFn = ((cb: () => void) => {
      callbacks.push(cb);
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    const clearIntervalFn = vi.fn() as unknown as typeof clearInterval;
    let release: (() => void) | undefined;
    const tick = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    let currentMs = 1_000;
    const loop = startPeriodicQueueDiagnostics({
      intervalMs: 60_000,
      now: () => new Date(currentMs),
      tick,
      setIntervalFn,
      clearIntervalFn,
    });

    callbacks[0]?.();
    currentMs = 61_000;
    callbacks[0]?.();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(logWarn).toHaveBeenCalledWith(
      "queue_diagnostics_tick_overlapped",
      expect.objectContaining({
        intervalMs: 60_000,
        overlapCount: 1,
        elapsedMs: 60_000,
      }),
    );
    release?.();
    await Promise.resolve();
    loop.stop();
  });
});

function emptyQueryResult(rowCount = 0): QueryResult {
  return {
    rows: [],
    rowCount,
    command: "SELECT",
    oid: 0,
    fields: [],
  };
}

function okLeaseRowResult(): QueryResult {
  return {
    rows: [{ ok: 1 }],
    rowCount: 1,
    command: "SELECT",
    oid: 0,
    fields: [],
  };
}

describe("migration 055_tenant_keys_and_db_lease_fencing.sql", () => {
  const migrationPath = path.join(
    process.cwd(),
    "migrations",
    "055_tenant_keys_and_db_lease_fencing.sql",
  );
  const sql = readFileSync(migrationPath, "utf8");

  it("passes the strict transactional migration parser", () => {
    const parsed = parseMigrationSql("055_tenant_keys_and_db_lease_fencing.sql", sql);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.migration.mode).toBe("transactional");
    }
  });

  it("adds tenant keys, bot_identity_cache, FOR SHARE lease helper, and non-cascading replay FK", () => {
    expect(sql.startsWith("-- 055_tenant_keys_and_db_lease_fencing")).toBe(true);
    for (const table of [
      "publish_records",
      "pr_actor_leases",
      "pr_head_ci_state",
      "pr_review_approvals",
      "verdict_projections",
    ]) {
      expect(sql).toContain(`ALTER TABLE ${table}`);
    }
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS bot_identity_cache");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION assert_pr_actor_lease_held");
    expect(sql).toContain("FOR SHARE");
    expect(sql).toContain("ON DELETE SET NULL");
    expect(sql).not.toContain("ON DELETE CASCADE");
  });
});

describe("DB lease fencing (withLeaseFence)", () => {
  it("opens a transaction on Pool, locks the active lease FOR SHARE, runs fn, and commits", async () => {
    const calls: string[] = [];
    const release = vi.fn();
    const txClient = {
      query: vi.fn(async (text: string) => {
        const trimmed = text.trim();
        calls.push(trimmed);
        if (trimmed.includes("FROM pr_actor_leases")) {
          return okLeaseRowResult();
        }
        return emptyQueryResult(1);
      }),
      release,
    } as unknown as PoolClient;
    const pool = {
      connect: vi.fn(async () => txClient),
      query: vi.fn(),
    } as unknown as Pool;

    const output = await withLeaseFence(pool, { workItemId: "wi-1", leaseEpoch: 7 }, async (tx) => {
      await tx.query("INSERT INTO publish_records VALUES ($1)", ["ok"]);
      return "written";
    });

    expect(output).toBe("written");
    expect(calls[0]).toBe("BEGIN");
    expect(calls[1]).toContain("FROM pr_actor_leases");
    expect(calls[1]).toContain("expires_at > now()");
    expect(calls[1]).toContain("FOR SHARE");
    expect(calls[2]).toContain("INSERT INTO publish_records");
    expect(calls[3]).toBe("COMMIT");
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it("rolls back and throws pr_actor_lease_lost before invoking fn when the lease is missing or expired", async () => {
    const calls: string[] = [];
    const release = vi.fn();
    const txClient = {
      query: vi.fn(async (text: string) => {
        calls.push(text.trim());
        return emptyQueryResult(0);
      }),
      release,
    } as unknown as PoolClient;
    const pool = {
      connect: vi.fn(async () => txClient),
      query: vi.fn(),
    } as unknown as Pool;
    const writeFn = vi.fn(async () => "should-not-run");

    await expect(
      withLeaseFence(pool, { workItemId: "wi-lost", leaseEpoch: 3 }, writeFn),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("agent_work.pr_actor_lease_lost");
      return true;
    });

    expect(writeFn).not.toHaveBeenCalled();
    expect(calls[0]).toBe("BEGIN");
    expect(calls[1]).toContain("FOR SHARE");
    expect(calls[2]).toBe("ROLLBACK");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("locks directly on a PoolClient without starting a nested transaction", async () => {
    const calls: string[] = [];
    const client = {
      connect: vi.fn(),
      release: vi.fn(),
      query: vi.fn(async (text: string) => {
        calls.push(text.trim());
        if (text.includes("FROM pr_actor_leases")) return okLeaseRowResult();
        return emptyQueryResult(1);
      }),
    } as unknown as PoolClient;

    const result = await withLeaseFence(
      client,
      { workItemId: "wi-2", leaseEpoch: 2 },
      async (tx) => {
        await tx.query("UPDATE publish_records SET status = 'completed'");
        return 42;
      },
    );

    expect(result).toBe(42);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("FOR SHARE");
    expect(calls[1]).toContain("UPDATE publish_records");
  });

  it("skips locking in withEpochLeaseFence when leaseEpoch is nullish", async () => {
    const query = vi.fn(async () => emptyQueryResult(1));
    const client = { query } as unknown as PoolClient;

    const res = await withEpochLeaseFence(client, "wi-ask", null, async (tx) => {
      await tx.query("SELECT 1");
      return "unleased-ok";
    });

    expect(res).toBe("unleased-ok");
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith("SELECT 1");
  });

  it("retries bot identity cache population after a transient failure", async () => {
    const controller = new AbortController();
    const readIdentity = vi
      .fn<() => Promise<{ userId: number; login: string }>>()
      .mockRejectedValueOnce(new Error("github unavailable"))
      .mockResolvedValueOnce({ userId: 42, login: "pr-agent[bot]" });
    const writeIdentity = vi.fn(async () => undefined);
    const onFailure = vi.fn();

    await expect(
      populateBotIdentityCacheWithRetry({
        readIdentity,
        writeIdentity,
        signal: controller.signal,
        onFailure,
        baseDelayMs: 0,
        maxDelayMs: 0,
      }),
    ).resolves.toBe(true);

    expect(readIdentity).toHaveBeenCalledTimes(2);
    expect(writeIdentity).toHaveBeenCalledExactlyOnceWith({ userId: 42, login: "pr-agent[bot]" });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.any(Error), 1);
  });

  it("stops bot identity cache retries when aborted", async () => {
    const controller = new AbortController();
    const readIdentity = vi.fn(async () => {
      throw new Error("github unavailable");
    });
    const writeIdentity = vi.fn(async () => undefined);
    const onFailure = vi.fn(() => {
      controller.abort();
    });

    await expect(
      populateBotIdentityCacheWithRetry({
        readIdentity,
        writeIdentity,
        signal: controller.signal,
        onFailure,
        baseDelayMs: 0,
        maxDelayMs: 0,
      }),
    ).resolves.toBe(false);
    expect(readIdentity).toHaveBeenCalledTimes(1);
    expect(writeIdentity).not.toHaveBeenCalled();
  });

  it("exposes LeaseFenceRunner with assertHeld and run", async () => {
    const client = {
      query: vi.fn(async () => okLeaseRowResult()),
    } as unknown as PoolClient;
    const runner = createLeaseFenceRunner(
      client,
      { installationId: 10, repoId: 20, owner: "acme", repo: "app", prNumber: 5 },
      { workItemId: "wi-runner", leaseEpoch: 4 },
    );

    await expect(runner.assertHeld()).resolves.toBeUndefined();
    await expect(
      runner.run("publish", async (token) => `${token.workItemId}:${token.leaseEpoch}`),
    ).resolves.toBe("wi-runner:4");
    await expect(lockLeaseForShare(client, runner.token)).resolves.toBeUndefined();
  });

  it("fences reconciled-intent replay in reconcilePendingIntents with FOR SHARE", async () => {
    const sqlLog: string[] = [];
    const client = {
      query: vi.fn(async (text: string) => {
        sqlLog.push(text.trim());
        if (text.includes("FROM operation_intents")) {
          return {
            rows: [
              {
                id: "intent-1",
                work_item_id: "wi-replay",
                operation_key: "review:summary:review:acme/app#1",
                mutation_kind: "github.pr_surface.publishSummary",
                status: "pending",
                publish_record_id: null,
                lease_epoch: 5,
                detail: {
                  step: "summary_comment",
                  resourceKey: "acme/app#1",
                  reviewLens: "review",
                },
              },
            ],
            rowCount: 1,
            command: "SELECT",
            oid: 0,
            fields: [],
          };
        }
        if (text.includes("FROM publish_records")) {
          return {
            rows: [{ id: "pr-rec-1" }],
            rowCount: 1,
            command: "SELECT",
            oid: 0,
            fields: [],
          };
        }
        if (text.includes("FROM pr_actor_leases")) {
          return emptyQueryResult(0);
        }
        return emptyQueryResult(0);
      }),
    } as unknown as PoolClient;

    await expect(reconcilePendingIntents(client, "wi-replay", 5)).rejects.toMatchObject({
      code: "agent_work.pr_actor_lease_lost",
    });
    expect(sqlLog.some((entry) => entry.includes("FOR SHARE"))).toBe(true);
    expect(sqlLog.some((entry) => entry.includes("UPDATE operation_intents"))).toBe(false);
  });
});

describe("bot_identity_cache helpers", () => {
  it("reads cached bot identity by app_id and falls back to latest row when appId is blank", async () => {
    const query = vi.fn(async (text: string, values?: unknown[]) => {
      if (text.includes("WHERE app_id = $1")) {
        expect(values).toEqual(["12345"]);
        return {
          rows: [{ bot_user_id: "9988", bot_login: "pr-agent[bot]" }],
          rowCount: 1,
          command: "SELECT",
          oid: 0,
          fields: [],
        };
      }
      return {
        rows: [{ bot_user_id: 777, bot_login: "fallback-bot[bot]" }],
        rowCount: 1,
        command: "SELECT",
        oid: 0,
        fields: [],
      };
    });
    const client = { query } as unknown as PoolClient;

    expect(await readCachedBotIdentity(client, "12345")).toEqual({
      userId: 9988,
      login: "pr-agent[bot]",
    });
    expect(await readCachedBotIdentity(client, "")).toEqual({
      userId: 777,
      login: "fallback-bot[bot]",
    });
  });

  it("upserts bot identity into bot_identity_cache", async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => emptyQueryResult(1));
    const client = { query } as unknown as PoolClient;

    await writeCachedBotIdentity(client, "12345", { userId: 9988, login: "pr-agent[bot]" });

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] ?? [];
    expect(sql).toContain("INSERT INTO bot_identity_cache");
    expect(sql).toContain("ON CONFLICT (app_id)");
    expect(params).toEqual(["12345", 9988, "pr-agent[bot]"]);
  });
});
