import { describe, expect, it, vi } from "vitest";
import * as evlog from "../src/evlog.ts";
import {
  createInstallationOctokitCache,
  observeGithubRateLimitHeaders,
  onRateLimit,
  onSecondaryRateLimit,
} from "../src/github/appAuth.ts";
import { createRateLimitCircuit, runWithRateLimitCircuit } from "../src/github/rateLimitCircuit.ts";
import {
  PRIMARY_RATE_LIMIT_MAX_RETRIES,
  SECONDARY_RATE_LIMIT_MAX_RETRIES,
} from "../src/settings/index.ts";

describe("octokitThrottle hooks", () => {
  const options = {
    method: "GET",
    url: "https://api.github.com/repos/o/r/pulls/1",
  } as never;
  const octokit = {} as never;

  it("onRateLimit retries for retryCount 0 and 1 and logs at warn", () => {
    const logSpy = vi.spyOn(evlog, "logWarn").mockImplementation(() => {});
    expect(onRateLimit(30, options, octokit, 0)).toBe(true);
    expect(onRateLimit(30, options, octokit, 1)).toBe(true);
    expect(onRateLimit(30, options, octokit, PRIMARY_RATE_LIMIT_MAX_RETRIES)).toBe(false);
    expect(logSpy).toHaveBeenCalledWith(
      "octokit_on_rate_limit",
      expect.objectContaining({ retryAfter: 30, retryCount: 0, willRetry: true }),
    );
    expect(logSpy).toHaveBeenCalledTimes(3);
    logSpy.mockRestore();
  });

  it("onSecondaryRateLimit retries up to the bound when retryAfter > 0 and logs at warn", () => {
    const logSpy = vi.spyOn(evlog, "logWarn").mockImplementation(() => {});
    expect(onSecondaryRateLimit(60, options, octokit, 0)).toBe(true);
    expect(onSecondaryRateLimit(60, options, octokit, SECONDARY_RATE_LIMIT_MAX_RETRIES - 1)).toBe(
      true,
    );
    expect(onSecondaryRateLimit(60, options, octokit, SECONDARY_RATE_LIMIT_MAX_RETRIES)).toBe(
      false,
    );
    expect(onSecondaryRateLimit(0, options, octokit, 0)).toBe(false);
    expect(logSpy).toHaveBeenCalledWith(
      "octokit_on_secondary_rate_limit",
      expect.objectContaining({ retryAfter: 60, retryCount: 0, willRetry: true }),
    );
    expect(logSpy).toHaveBeenCalledTimes(4);
    logSpy.mockRestore();
  });

  it("observeGithubRateLimitHeaders warns only when headroom is at or below 10%", () => {
    const logSpy = vi.spyOn(evlog, "logWarn").mockImplementation(() => {});
    expect(
      observeGithubRateLimitHeaders({
        "x-ratelimit-remaining": "4900",
        "x-ratelimit-limit": "5000",
        "x-ratelimit-resource": "core",
      }),
    ).toBe(false);
    expect(logSpy).not.toHaveBeenCalled();

    expect(
      observeGithubRateLimitHeaders(
        {
          "x-ratelimit-remaining": "250",
          "x-ratelimit-limit": "5000",
          "x-ratelimit-reset": "1700000000",
          "x-ratelimit-resource": "core",
        },
        { method: "GET", url: "https://api.github.com/repos/o/r" },
      ),
    ).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(
      "github_rate_limit_headroom_low",
      expect.objectContaining({
        remaining: 250,
        limit: 5000,
        headroomPct: 5,
        resetAt: 1700000000,
        resource: "core",
        method: "GET",
      }),
    );

    expect(
      observeGithubRateLimitHeaders({
        "X-RateLimit-Remaining": "500",
        "X-RateLimit-Limit": "5000",
      }),
    ).toBe(true);
    expect(observeGithubRateLimitHeaders(undefined)).toBe(false);
    expect(observeGithubRateLimitHeaders({ "x-ratelimit-remaining": "10" })).toBe(false);
    logSpy.mockRestore();
  });

  it("registers the after hook on real Octokit clients to warn on low headroom and reset circuit failures", async () => {
    const logSpy = vi.spyOn(evlog, "logWarn").mockImplementation(() => {});
    const fetchStub = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "100",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-resource": "core",
          },
        }),
    );
    const cache = createInstallationOctokitCache();
    const client = cache("test-token", Date.now() + 60_000);
    const circuit = createRateLimitCircuit({ installationId: 42, threshold: 3 });
    circuit.recordFailure("primary");
    expect(circuit.consecutiveFailures()).toBe(1);

    await runWithRateLimitCircuit(circuit, async () => {
      await client.request("GET /repos/o/r", { request: { fetch: fetchStub } });
    });

    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(circuit.consecutiveFailures()).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(
      "github_rate_limit_headroom_low",
      expect.objectContaining({
        remaining: 100,
        limit: 5000,
        headroomPct: 2,
        resource: "core",
        method: "GET",
      }),
    );
    logSpy.mockRestore();
  });
});
