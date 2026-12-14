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
});
