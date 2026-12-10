import { describe, expect, it, vi } from "vitest";
import { LOCAL_WORKSPACE_GREP_CONCURRENCY } from "../src/settings/index.ts";
import * as gitProcess from "../src/prWorkspace/gitProcess.ts";
import { createConcurrencyLimiter, gitGrepWorkspace } from "../src/prWorkspace/repositoryReader.ts";

describe("createConcurrencyLimiter", () => {
  it("caps peak concurrency, preserves FIFO order, and releases slots on rejection", async () => {
    const limit = createConcurrencyLimiter(2);
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    const resolvers: Array<() => void> = [];

    const schedule = (id: number, shouldFail = false) =>
      limit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        started.push(id);
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        active -= 1;
        if (shouldFail) throw new Error(`fail-${id}`);
        return id;
      });

    const p1 = schedule(1, true);
    const p2 = schedule(2);
    const p3 = schedule(3);
    const p4 = schedule(4);

    await Promise.resolve();
    expect(started).toEqual([1, 2]);
    expect(peak).toBe(2);

    resolvers.shift()?.();
    await expect(p1).rejects.toThrow("fail-1");
    await Promise.resolve();
    expect(started).toEqual([1, 2, 3]);
    expect(peak).toBe(2);

    resolvers.shift()?.();
    await expect(p2).resolves.toBe(2);
    await Promise.resolve();
    expect(started).toEqual([1, 2, 3, 4]);
    expect(peak).toBe(2);

    resolvers.shift()?.();
    resolvers.shift()?.();
    await expect(p3).resolves.toBe(3);
    await expect(p4).resolves.toBe(4);
    expect(active).toBe(0);
  });
});

describe("gitGrepWorkspace concurrency", () => {
  it("bounds simultaneous git grep processes to LOCAL_WORKSPACE_GREP_CONCURRENCY", async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const spy = vi.spyOn(gitProcess, "runGitProcess").mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      active -= 1;
      return {
        stdout: Buffer.from("src/a.ts\x001\x00match\n", "utf8"),
        stderr: Buffer.alloc(0),
        stderrLimited: false,
        exitCode: 0,
        signal: null,
        timedOut: false,
        outputLimited: false,
        byteLimitExceeded: false,
        objectStoreBytes: null,
        objectStoreMonitorErrorCode: null,
        killed: false,
        spawnErrorCode: null,
        cleanup: "not_needed",
        cleanupErrorCode: null,
        elapsedMs: 1,
      };
    });

    try {
      const total = LOCAL_WORKSPACE_GREP_CONCURRENCY * 3;
      const runs = Array.from({ length: total }, (_, index) =>
        gitGrepWorkspace(
          { privateGitDir: "/tmp/fake-git", agentCwd: "/tmp/fake-cwd" },
          { query: `needle-${index}`, maxResults: 10, timeoutMs: 5_000 },
        ),
      );

      for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
      expect(peak).toBe(LOCAL_WORKSPACE_GREP_CONCURRENCY);
      expect(releases).toHaveLength(LOCAL_WORKSPACE_GREP_CONCURRENCY);

      while (releases.length > 0) {
        const batch = releases.splice(0, releases.length);
        for (const release of batch) release();
        for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
      }

      const settled = await Promise.all(runs);
      expect(settled).toHaveLength(total);
      expect(peak).toBe(LOCAL_WORKSPACE_GREP_CONCURRENCY);
      expect(spy).toHaveBeenCalledTimes(total);
    } finally {
      spy.mockRestore();
    }
  });
});
