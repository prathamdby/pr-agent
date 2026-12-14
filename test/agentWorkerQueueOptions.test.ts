import { describe, expect, it } from "vitest";
import { createConcurrencyGate, retentionQueueWorkOptions } from "../src/agentWork/worker.ts";
import { RETENTION_QUEUE_POLLING_INTERVAL_SECONDS } from "../src/settings/index.ts";

describe("retentionQueueWorkOptions", () => {
  it("polls the once-daily retention queue on the slow interval", () => {
    expect(retentionQueueWorkOptions()).toMatchObject({
      localConcurrency: 1,
      pollingIntervalSeconds: RETENTION_QUEUE_POLLING_INTERVAL_SECONDS,
    });
  });

  it("createConcurrencyGate holds a slot until a still-running timed-out handler settles", async () => {
    const gate = createConcurrencyGate(1);
    let releaseFirst!: () => void;
    let secondStarted = false;
    const first = gate.run(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const second = gate.run(async () => {
      secondStarted = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(secondStarted).toBe(false);
    releaseFirst();
    await Promise.all([first, second]);
    expect(secondStarted).toBe(true);
  });

  it("createConcurrencyGate hands the released slot directly to the queued waiter without admitting a concurrent arrival", async () => {
    const gate = createConcurrencyGate(1);
    let releaseFirst!: () => void;
    let inFlight = 0;
    let maxInFlight = 0;
    const track = async (work: () => Promise<void>) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await work();
      } finally {
        inFlight -= 1;
      }
    };
    const first = gate.run(() =>
      track(
        () =>
          new Promise<void>((resolve) => {
            releaseFirst = resolve;
          }),
      ),
    );
    const second = gate.run(() =>
      track(async () => {
        await Promise.resolve();
      }),
    );
    await Promise.resolve();
    releaseFirst();
    await first;
    const third = gate.run(() =>
      track(async () => {
        await Promise.resolve();
      }),
    );
    await Promise.all([second, third]);
    expect(maxInFlight).toBe(1);
  });
});
