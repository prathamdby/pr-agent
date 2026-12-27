import { describe, expect, it, vi } from "vitest";
import type { PgBoss } from "pg-boss";
import { createExecutionTracker } from "../src/agentWork/executionTracker.ts";
import { startWorkerConsumers, stopWorkerConsumers } from "../src/agentWork/worker.ts";
import * as workerHealthModule from "../src/agentWork/workerHealth.ts";
import { WORKER_CONSUMER_QUEUES } from "../src/agentWork/workerHealth.ts";
import { ACK_QUEUE, RETENTION_QUEUE } from "../src/settings/index.ts";
import { makeTestConfig } from "./helpers/config.ts";

const shutdownHarness = vi.hoisted(() => {
  const ack = {
    pending: Promise.resolve(),
    release: () => undefined as void,
    arm() {
      this.pending = new Promise<void>((resolve) => {
        this.release = () => resolve();
      });
    },
  };
  return { ack };
});

vi.mock("../src/evlog.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/evlog.ts")>();
  return {
    ...actual,
    runWithOperationLogger: <T>(_meta: unknown, fn: () => Promise<T>) => fn(),
  };
});

vi.mock("../src/agentWork/executors/ackExecutor.ts", () => ({
  executeAckJob: vi.fn(() => shutdownHarness.ack.pending),
}));

vi.mock("../src/agentWork/prHeadCiState.ts", () => ({
  scanProjectionRepairPending: vi.fn(async () => ({
    pendingScanned: 0,
    enqueued: 0,
    unreachable: 0,
    skippedNoInstallation: 0,
  })),
}));

vi.mock("../src/prWorkspace/localPrWorkspace.ts", () => ({
  cleanupStaleLocalPrWorkspaces: vi.fn(async () => undefined),
}));

vi.mock("../src/agentWork/workerHealth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agentWork/workerHealth.ts")>();
  return {
    ...actual,
    ensureRetentionSchedule: vi.fn(async () => undefined),
    runRetention: vi.fn(async () => ({})),
    reconcileLostRunningWork: vi.fn(async () => undefined),
    reconcileStaleQueuedWork: vi.fn(async () => undefined),
    collectQueueDiagnostics: vi.fn(async () => ({
      at: new Date().toISOString(),
      queues: [],
      deadLetters: [],
      oldestRunningWorkItemAgeMs: null,
      staleQueuedWorkItems: [],
      lostRunningWorkItems: [],
    })),
    logQueueDiagnosticsReport: vi.fn(),
    startPeriodicQueueDiagnostics: vi.fn(() => ({ stop: () => undefined })),
    startWorkerHealthServer: vi.fn(async () => ({ close: async () => undefined })),
  };
});

function signal() {
  let resolve = () => undefined as void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("stopWorkerConsumers", () => {
  it("calls offWork with wait:false so stopBoss can bound the drain", async () => {
    const offWork = vi.fn(async () => undefined);
    const boss = { offWork } as unknown as PgBoss;

    await stopWorkerConsumers(boss);

    expect(offWork).toHaveBeenCalledTimes(WORKER_CONSUMER_QUEUES.length);
    for (const queue of WORKER_CONSUMER_QUEUES) {
      expect(offWork).toHaveBeenCalledWith(queue, { wait: false });
    }
  });
});

describe("worker startup diagnostics and queue polling", () => {
  function registrationBoss(options?: Map<string, unknown>, onRegistered?: () => void) {
    return {
      work: vi.fn(async (queue: string, workOptions: unknown) => {
        options?.set(queue, workOptions);
        onRegistered?.();
        return "worker-id";
      }),
      offWork: vi.fn(async () => undefined),
    } as unknown as PgBoss;
  }

  it("pins the notify backstop to the configured poll for every notify-enabled queue", async () => {
    const options = new Map<string, unknown>();
    const cfg = makeTestConfig({ runtime: { role: "worker" } });
    const boss = registrationBoss(options);
    const handle = await startWorkerConsumers(cfg, {} as never, boss, createExecutionTracker());
    try {
      for (const queue of WORKER_CONSUMER_QUEUES) {
        if (queue === RETENTION_QUEUE) continue;
        expect(options.get(queue)).toMatchObject({
          pollingIntervalSeconds: cfg.queue.pollingIntervalSeconds,
          notifyPollingIntervalSeconds: cfg.queue.pollingIntervalSeconds,
        });
      }
    } finally {
      await handle.close();
    }
  });

  it("fails worker startup when the initial diagnostics sweep fails", async () => {
    vi.mocked(workerHealthModule.collectQueueDiagnostics).mockRejectedValueOnce(
      new Error("diagnostics boot failure"),
    );
    vi.mocked(workerHealthModule.startWorkerHealthServer).mockClear();
    await expect(
      startWorkerConsumers(
        makeTestConfig({ runtime: { role: "worker" } }),
        {} as never,
        registrationBoss(),
        createExecutionTracker(),
      ),
    ).rejects.toThrow("diagnostics boot failure");
    expect(workerHealthModule.startWorkerHealthServer).not.toHaveBeenCalled();
  });

  it("stops diagnostics and consumers when health server startup fails", async () => {
    const events: string[] = [];
    const stopDiagnostics = vi.fn(() => {
      events.push("diagnostics.stop");
    });
    const offWork = vi.fn(async () => {
      events.push("consumers.stop");
    });
    vi.mocked(workerHealthModule.startPeriodicQueueDiagnostics).mockReturnValueOnce({
      stop: stopDiagnostics,
    });
    vi.mocked(workerHealthModule.startWorkerHealthServer).mockRejectedValueOnce(
      new Error("health listen failed"),
    );
    const boss = {
      work: vi.fn(async () => "worker-id"),
      offWork,
    } as unknown as PgBoss;

    await expect(
      startWorkerConsumers(
        makeTestConfig({ runtime: { role: "worker" } }),
        {} as never,
        boss,
        createExecutionTracker(),
      ),
    ).rejects.toThrow("health listen failed");

    expect(stopDiagnostics).toHaveBeenCalledTimes(1);
    expect(offWork).toHaveBeenCalledTimes(WORKER_CONSUMER_QUEUES.length);
    expect(events).toEqual([
      "diagnostics.stop",
      ...Array.from({ length: WORKER_CONSUMER_QUEUES.length }, () => "consumers.stop"),
    ]);
  });

  it("holds health startup and consumer shutdown ordering behind a pending initial sweep", async () => {
    let releaseDiagnostics = () => undefined as void;
    const pending = new Promise<{
      readonly at: string;
      readonly queues: readonly never[];
      readonly deadLetters: readonly never[];
      readonly oldestRunningWorkItemAgeMs: null;
      readonly staleQueuedWorkItems: readonly never[];
      readonly lostRunningWorkItems: readonly never[];
    }>((resolve) => {
      releaseDiagnostics = () =>
        resolve({
          at: new Date().toISOString(),
          queues: [],
          deadLetters: [],
          oldestRunningWorkItemAgeMs: null,
          staleQueuedWorkItems: [],
          lostRunningWorkItems: [],
        });
    });
    const diagnosticsStarted = signal();
    const healthStarted = signal();
    vi.mocked(workerHealthModule.collectQueueDiagnostics).mockClear();
    vi.mocked(workerHealthModule.collectQueueDiagnostics).mockImplementationOnce(() => {
      diagnosticsStarted.resolve();
      return pending;
    });
    vi.mocked(workerHealthModule.startWorkerHealthServer).mockClear();
    vi.mocked(workerHealthModule.startWorkerHealthServer).mockImplementationOnce(async () => {
      healthStarted.resolve();
      return { close: async () => undefined } as never;
    });
    const boss = registrationBoss();
    const starting = startWorkerConsumers(
      makeTestConfig({ runtime: { role: "worker" } }),
      {} as never,
      boss,
      createExecutionTracker(),
    );
    let handle: { close: () => Promise<void> } | undefined;
    try {
      await diagnosticsStarted.promise;
      expect(workerHealthModule.startWorkerHealthServer).not.toHaveBeenCalled();
      releaseDiagnostics();
      await healthStarted.promise;
      handle = await starting;
    } finally {
      releaseDiagnostics();
      await handle?.close();
    }
    expect(boss.offWork).toHaveBeenCalledTimes(WORKER_CONSUMER_QUEUES.length);
  });
});

describe("in-flight handler settle", () => {
  it("runs queue handlers inside the tracker and waits for them on settle", async () => {
    shutdownHarness.ack.arm();
    const handlers = new Map<
      string,
      (jobs: readonly { id: string; data: object }[]) => Promise<void>
    >();
    const boss = {
      work: vi.fn(
        async (
          queue: string,
          _options: unknown,
          handler: (jobs: readonly { id: string; data: object }[]) => Promise<void>,
        ) => {
          handlers.set(queue, handler);
          return "worker-id";
        },
      ),
      offWork: vi.fn(async () => undefined),
    };
    const executions = createExecutionTracker();
    const handle = await startWorkerConsumers(
      makeTestConfig({ runtime: { role: "worker" } }),
      {} as never,
      boss as never,
      executions,
    );

    let handlerFinished = false;
    void handlers.get(ACK_QUEUE)!([{ id: "job-1", data: { workItemId: "w1" } }]).then(() => {
      handlerFinished = true;
    });
    await Promise.resolve();

    const settling = executions.settle(5_000);
    const raced = await Promise.race([
      settling.then(() => "settled" as const),
      new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 20)),
    ]);
    expect(raced).toBe("waiting");
    expect(handlerFinished).toBe(false);

    shutdownHarness.ack.release();
    await settling;
    await handle.close();
    expect(handlerFinished).toBe(true);
  });

  it("keeps waiting for handlers tracked after settle reads the set", async () => {
    const tracker = createExecutionTracker();
    let releaseFirst: () => void = () => undefined;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    void tracker.track(() => first);

    const settling = tracker.settle(400);
    await Promise.resolve();
    let releaseSecond: () => void = () => undefined;
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    void tracker.track(() => second);
    releaseFirst();

    const raced = await Promise.race([
      settling.then(() => "settled" as const),
      new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 30)),
    ]);
    expect(raced).toBe("waiting");
    releaseSecond();
    await settling;
    await second;
  });

  it.each([false, true])("clears failed tracked promises with durable=%s", async (durable) => {
    const tracker = createExecutionTracker();
    const tracked = tracker.track(
      () => {
        throw new Error("sync");
      },
      { durable },
    );
    await expect(tracked).rejects.toThrow("sync");
    await expect(
      tracker.track(() => Promise.reject(new Error("async")), { durable }),
    ).rejects.toThrow("async");
    const started = Date.now();
    await expect(tracker.settle(5_000, { durableOnly: true })).resolves.toEqual({
      pendingHandlers: 0,
      pendingDurable: 0,
    });
    await expect(tracker.settle(5_000)).resolves.toEqual({
      pendingHandlers: 0,
      pendingDurable: 0,
    });
    expect(Date.now() - started).toBeLessThan(50);
  });

  it("resolves settle immediately when nothing is in flight and stops at the timeout", async () => {
    const tracker = createExecutionTracker();
    const started = Date.now();
    await tracker.settle(5_000);
    expect(Date.now() - started).toBeLessThan(50);

    let release: () => void = () => undefined;
    const hanging = new Promise<void>((resolve) => {
      release = resolve;
    });
    void tracker.track(() => hanging);
    const bounded = Date.now();
    await tracker.settle(30);
    expect(Date.now() - bounded).toBeLessThan(250);
    expect(Date.now() - bounded).toBeGreaterThanOrEqual(20);
    release();
    await hanging;
  });

  it("settles nested durable dispatches without waiting for the outer logger tail", async () => {
    const tracker = createExecutionTracker();
    let releaseDurable: () => void = () => undefined;
    let releasePlain: () => void = () => undefined;
    const loggerTail = new Promise<void>((resolve) => {
      releasePlain = resolve;
    });
    const handlerDone = tracker.track(async () => {
      await tracker.track(
        () =>
          new Promise<void>((resolve) => {
            releaseDurable = resolve;
          }),
        { durable: true },
      );
      await loggerTail;
    });

    await expect(tracker.settle(0)).resolves.toEqual({ pendingHandlers: 1, pendingDurable: 1 });

    const reserveStarted = Date.now();
    const reserve = tracker.settle(5_000, { durableOnly: true });
    releaseDurable();
    await expect(reserve).resolves.toEqual({ pendingHandlers: 1, pendingDurable: 0 });
    expect(Date.now() - reserveStarted).toBeLessThan(1_000);

    const general = tracker.settle(5_000);
    const raced = await Promise.race([
      general.then(() => "settled" as const),
      new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 30)),
    ]);
    expect(raced).toBe("waiting");

    releasePlain();
    await handlerDone;
    await expect(general).resolves.toEqual({ pendingHandlers: 0, pendingDurable: 0 });
    await expect(tracker.settle(0)).resolves.toEqual({ pendingHandlers: 0, pendingDurable: 0 });
  });

  it("keeps general settlement pending when only a durable dispatch remains", async () => {
    const tracker = createExecutionTracker();
    await tracker.track(() => Promise.resolve());
    await expect(tracker.settle(5_000)).resolves.toEqual({ pendingHandlers: 0, pendingDurable: 0 });
    let releaseDurable: () => void = () => undefined;
    const durableDone = tracker.track(
      () =>
        new Promise<void>((resolve) => {
          releaseDurable = resolve;
        }),
      { durable: true },
    );
    await expect(tracker.settle(0)).resolves.toEqual({ pendingHandlers: 0, pendingDurable: 1 });

    const general = tracker.settle(5_000);
    const raced = await Promise.race([
      general.then(() => "settled" as const),
      new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 30)),
    ]);
    expect(raced).toBe("waiting");
    releaseDurable();
    await durableDone;
    await expect(general).resolves.toEqual({ pendingHandlers: 0, pendingDurable: 0 });
  });
});
