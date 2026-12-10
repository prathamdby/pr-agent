import { describe, expect, it } from "vitest";
import {
  isOwnCiCheck,
  summarizeCiFacts,
  summarizeCiSnapshot,
  applyCiCheckFact,
  classifySnapshot,
  deriveRollupAfterFactWrite,
  mergeGithubSnapshotIntoChecks,
  hashCiFacts,
  parseCiAuthoredCache,
  ciSummaryFromFacts,
  WAITING_FOR_CI_SUMMARY,
  type CiCheckFact,
  type CiCheckRunSnapshot,
} from "../src/review/ci.ts";
import {
  REVIEW_CI_SUMMARY_GRANT_CHECKS,
  REVIEW_CI_SUMMARY_INCOMPLETE,
} from "../src/settings/index.ts";

function completedCheck(id: number, name: string, conclusion: string): CiCheckRunSnapshot {
  return {
    id,
    name,
    status: "completed",
    conclusion,
    htmlUrl: null,
    outputTitle: null,
    outputSummary: null,
    outputText: null,
  };
}

describe("summarizeCiSnapshot", () => {
  it("never reports passing or no CI when either source is denied or unlisted", () => {
    for (const checks of [[], [completedCheck(1, "lint", "success")]]) {
      for (const access of ["denied", "unknown", "available"] as const) {
        const summary = summarizeCiSnapshot({
          checks,
          statuses: [],
          sourceAvailability: {
            checks: { access: "available", listingRequired: false },
            statuses: { access, listingRequired: true },
          },
        });
        expect(summary.status).toBe("unavailable");
      }
    }
  });

  it("preserves known failures and exposes a partial view across missing sources", () => {
    const summary = summarizeCiSnapshot({
      checks: [completedCheck(1, "lint", "failure")],
      statuses: [],
      sourceAvailability: {
        checks: { access: "available", listingRequired: false },
        statuses: { access: "denied", listingRequired: true },
      },
    });
    expect(summary.status).toBe("failing");
    expect(summary.headline).toContain("partial CI view");
    expect(summary.permissionNote).toContain("statuses");
  });

  it("tells the operator to grant Checks only when check runs are denied", () => {
    const note = (checks: "denied" | "unknown" | "available", statuses: "denied" | "available") =>
      summarizeCiSnapshot({
        checks: [],
        statuses: [],
        sourceAvailability: {
          checks: { access: checks, listingRequired: checks !== "available" },
          statuses: { access: statuses, listingRequired: statuses !== "available" },
        },
      }).permissionNote;
    expect(note("denied", "available")).toBe(
      `Partial CI view: checks unavailable. ${REVIEW_CI_SUMMARY_GRANT_CHECKS}`,
    );
    expect(note("denied", "denied")).toBe(
      `Partial CI view: checks and statuses unavailable. ${REVIEW_CI_SUMMARY_GRANT_CHECKS}`,
    );
    expect(note("unknown", "available")).toBe("Partial CI view: checks unavailable.");
    expect(note("available", "denied")).toBe("Partial CI view: statuses unavailable.");
  });
  it("identifies the own check by App id or work-item external id", () => {
    const identity = { githubAppId: "99", workItemId: "wi-1" };
    expect(isOwnCiCheck(identity, { app_id: 99, external_id: null })).toBe(true);
    expect(isOwnCiCheck(identity, { app_id: 7, external_id: "wi-1" })).toBe(true);
    expect(isOwnCiCheck(identity, { app_id: 7, external_id: "other" })).toBe(false);
    expect(isOwnCiCheck({ githubAppId: "99" }, { app_id: 7, external_id: "wi-1" })).toBe(false);
  });

  it("summarizes all-passing checks", () => {
    const summary = summarizeCiSnapshot({
      checks: [
        {
          id: 1,
          name: "lint",
          status: "completed",
          conclusion: "success",
          htmlUrl: "https://example.com/1",
          outputTitle: null,
          outputSummary: null,
          outputText: null,
        },
      ],
      statuses: [],
    });
    expect(summary.status).toBe("passing");
    expect(summary.headline).toContain("All CI is passing");
    expect(summary.headline).toContain("✅");
  });

  it("summarizes pending checks", () => {
    const summary = summarizeCiSnapshot({
      checks: [
        {
          id: 1,
          name: "lint",
          status: "in_progress",
          conclusion: null,
          htmlUrl: null,
          outputTitle: null,
          outputSummary: null,
          outputText: null,
        },
      ],
      statuses: [],
    });
    expect(summary.status).toBe("pending");
    expect(summary.headline).toContain("still running");
  });

  it("truncates failing headline after three check names", () => {
    const summary = summarizeCiSnapshot({
      checks: [
        {
          id: 1,
          name: "a",
          status: "completed",
          conclusion: "failure",
          htmlUrl: null,
          outputTitle: null,
          outputSummary: null,
          outputText: null,
        },
        {
          id: 2,
          name: "b",
          status: "completed",
          conclusion: "failure",
          htmlUrl: null,
          outputTitle: null,
          outputSummary: null,
          outputText: null,
        },
        {
          id: 3,
          name: "c",
          status: "completed",
          conclusion: "failure",
          htmlUrl: null,
          outputTitle: null,
          outputSummary: null,
          outputText: null,
        },
        {
          id: 4,
          name: "d",
          status: "completed",
          conclusion: "failure",
          htmlUrl: null,
          outputTitle: null,
          outputSummary: null,
          outputText: null,
        },
      ],
      statuses: [],
    });

    expect(summary.headline).toContain("a, b, c");
    expect(summary.headline).toContain("(+1 more)");
    expect(summary.headline).not.toContain("d");
  });

  it("does not treat an incomplete all-success snapshot as passing", () => {
    const checks = Array.from({ length: 500 }, (_, index) =>
      completedCheck(index + 1, `check-${index + 1}`, "success"),
    );
    const summary = summarizeCiSnapshot({
      checks,
      statuses: [],
      checkRunsComplete: false,
    });
    expect(summary.status).toBe("unavailable");
    expect(summary.headline).toBe(REVIEW_CI_SUMMARY_INCOMPLETE);
    expect(summary.headline).not.toMatch(/All CI is passing/i);
    expect(summary.headline).not.toMatch(/Checks to Read/i);
  });

  it("does not treat an incomplete empty snapshot as no CI", () => {
    const summary = summarizeCiSnapshot({
      checks: [],
      statuses: [],
      checkRunsComplete: false,
    });
    expect(summary.status).toBe("unavailable");
    expect(summary.headline).toBe(REVIEW_CI_SUMMARY_INCOMPLETE);
    expect(summary.status).not.toBe("none");
  });

  it("keeps known failures visible on an incomplete snapshot", () => {
    const summary = summarizeCiSnapshot({
      checks: [completedCheck(1, "lint", "failure")],
      statuses: [],
      checkRunsComplete: false,
    });
    expect(summary.status).toBe("failing");
    expect(summary.headline).toContain("lint");
    expect(summary.headline).toContain("partial CI view");
  });

  it("treats omitted completeness as a complete view", () => {
    const summary = summarizeCiSnapshot({
      checks: [completedCheck(1, "lint", "success")],
      statuses: [],
    });
    expect(summary.status).toBe("passing");
    expect(summary.headline).toContain("All CI is passing");
  });

  it("summarizes stored facts without a GitHub snapshot", () => {
    const summary = summarizeCiFacts({
      lint: {
        name: "lint",
        source: "check_run",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/o/r/actions/runs/1",
        external_id: null,
        app_id: 1,
        check_run_id: 11,
        observed_at: "2026-01-01T00:00:00.000Z",
      },
      Vercel: {
        name: "Vercel",
        source: "status",
        status: "success",
        conclusion: null,
        url: null,
        external_id: null,
        app_id: null,
        check_run_id: null,
        observed_at: "2026-01-01T00:00:00.000Z",
      },
    });
    expect(summary.status).toBe("failing");
    expect(summary.headline).toContain("lint");
  });
});

describe("classifySnapshot and applyCiCheckFact", () => {
  function checkFact(
    name: string,
    status: string,
    conclusion: string | null,
    observedAt = "2026-01-01T00:00:00.000Z",
  ): CiCheckFact {
    return {
      name,
      source: "check_run",
      status,
      conclusion,
      url: null,
      external_id: null,
      app_id: null,
      check_run_id: 1,
      observed_at: observedAt,
    };
  }

  function statusFact(
    name: string,
    state: string,
    observedAt = "2026-01-01T00:00:00.000Z",
  ): CiCheckFact {
    return {
      name,
      source: "status",
      status: state,
      conclusion: null,
      url: null,
      external_id: null,
      app_id: null,
      check_run_id: null,
      observed_at: observedAt,
    };
  }

  it("classifies empty facts as none", () => {
    expect(classifySnapshot([])).toBe("none");
  });

  it("lets a failing check beat a pending sibling", () => {
    expect(
      classifySnapshot([
        checkFact("lint", "completed", "failure"),
        checkFact("tests", "in_progress", null),
      ]),
    ).toBe("failing");
  });

  it("classifies a pending check as pending", () => {
    expect(classifySnapshot([checkFact("lint", "queued", null)])).toBe("pending");
  });

  it("classifies completed success as passing", () => {
    expect(classifySnapshot([checkFact("lint", "completed", "success")])).toBe("passing");
  });

  it("classifies a cancelled check as failing", () => {
    expect(classifySnapshot([checkFact("lint", "completed", "cancelled")])).toBe("failing");
  });

  it("names the failing namespace for a same-named collision", () => {
    const summary = summarizeCiFacts({
      check: checkFact("lint", "completed", "success"),
      status: statusFact("lint", "failure"),
    });
    expect(summary.status).toBe("failing");
    expect(summary.headline).toContain("lint (commit status)");
    expect(summary.headline).not.toContain("check_run");
  });

  it("summarizes stored facts as incomplete when the listing is truncated", () => {
    const summary = summarizeCiFacts(
      {
        lint: checkFact("lint", "completed", "success"),
      },
      { checkRunsComplete: false },
    );
    expect(summary.status).toBe("unavailable");
    expect(summary.headline).toBe(REVIEW_CI_SUMMARY_INCOMPLETE);
  });

  it("treats a legacy error status as failing", () => {
    expect(classifySnapshot([statusFact("Vercel", "error")])).toBe("failing");
  });

  it("rejects an older observation for the same name", () => {
    const current = {
      lint: checkFact("lint", "completed", "failure", "2026-01-01T00:00:02.000Z"),
    };
    const result = applyCiCheckFact(
      current,
      checkFact("lint", "completed", "success", "2026-01-01T00:00:01.000Z"),
      200,
    );
    expect(result.accepted).toBe(false);
    expect(Object.values(result.checks).find((fact) => fact.name === "lint")?.conclusion).toBe(
      "failure",
    );
  });

  it("retains same-named facts from both CI namespaces", () => {
    const first = applyCiCheckFact(
      {},
      checkFact("lint", "completed", "success", "2026-01-01T00:00:01.000Z"),
      200,
    );
    const merged = applyCiCheckFact(
      first.checks,
      statusFact("lint", "failure", "2026-01-01T00:00:01.000Z"),
      200,
    );
    const facts = Object.values(merged.checks);
    expect(merged.accepted).toBe(true);
    expect(facts).toHaveLength(2);
    expect(facts.map((fact) => fact.source).toSorted()).toEqual(["check_run", "status"]);
    expect(classifySnapshot(facts)).toBe("failing");
  });

  it("orders equal timestamps only within one CI namespace", () => {
    const first = applyCiCheckFact(
      {},
      checkFact("lint", "completed", "success", "2026-01-01T00:00:02.000Z"),
      200,
    );
    const merged = applyCiCheckFact(
      first.checks,
      statusFact("lint", "failure", "2026-01-01T00:00:01.000Z"),
      200,
    );
    expect(merged.accepted).toBe(true);
    expect(Object.values(merged.checks)).toHaveLength(2);
  });

  it("pending-refreshes same-named check runs and legacy statuses independently", () => {
    const result = mergeGithubSnapshotIntoChecks({
      stored: {
        lint: checkFact("lint", "in_progress", null, "2026-01-01T00:00:02.000Z"),
      },
      storedTruncated: false,
      checkRuns: [
        {
          id: 1,
          name: "lint",
          status: "completed",
          conclusion: "success",
          htmlUrl: null,
          outputTitle: null,
          outputSummary: null,
          outputText: null,
          startedAt: "2026-01-01T00:00:01.000Z",
          completedAt: "2026-01-01T00:00:10.000Z",
        },
      ],
      legacyStatuses: [
        {
          context: "lint",
          state: "failure",
          description: null,
          targetUrl: null,
          updatedAt: "2026-01-01T00:00:09.000Z",
        },
      ],
      identity: { githubAppId: "99" },
      checkRunsComplete: true,
      maxChecks: 200,
      mode: "pending-refresh",
    });
    const facts = Object.values(result.checks);
    expect(facts).toHaveLength(2);
    expect(facts.find((fact) => fact.source === "check_run")?.conclusion).toBe("success");
    expect(facts.find((fact) => fact.source === "status")?.status).toBe("failure");
    expect(result.rollup).toBe("failing");
  });

  it("keeps the incoming and newest colliding namespaces when evicting overflow", () => {
    const result = applyCiCheckFact(
      {
        filler: checkFact("filler", "completed", "success", "2026-01-01T00:00:01.000Z"),
        check: checkFact("lint", "completed", "success", "2026-01-01T00:00:03.000Z"),
        status: statusFact("lint", "pending", "2026-01-01T00:00:04.000Z"),
      },
      checkFact("test", "completed", "failure", "2026-01-01T00:00:05.000Z"),
      3,
    );
    const facts = Object.values(result.checks);
    expect(result.accepted).toBe(true);
    expect(result.truncated).toBe(true);
    expect(facts).toHaveLength(3);
    expect(facts.find((fact) => fact.name === "test")?.conclusion).toBe("failure");
    expect(
      facts.find((fact) => fact.name === "lint" && fact.source === "check_run")?.conclusion,
    ).toBe("success");
    expect(facts.find((fact) => fact.name === "lint" && fact.source === "status")?.status).toBe(
      "pending",
    );
    expect(facts.find((fact) => fact.name === "filler")).toBeUndefined();
  });

  it("accepts a newer observation and evicts the oldest other name on overflow", () => {
    const current = {
      old: checkFact("old", "completed", "success", "2026-01-01T00:00:01.000Z"),
      mid: checkFact("mid", "completed", "success", "2026-01-01T00:00:02.000Z"),
    };
    const incoming = checkFact("new", "completed", "failure", "2026-01-01T00:00:03.000Z");
    const result = applyCiCheckFact(current, incoming, 2);
    expect(result.accepted).toBe(true);
    expect(result.truncated).toBe(true);
    expect(
      Object.values(result.checks)
        .map((fact) => fact.name)
        .toSorted(),
    ).toEqual(["mid", "new"]);
  });
});

function factWith(overrides: Partial<CiCheckFact> = {}): CiCheckFact {
  return {
    name: "lint",
    source: "check_run",
    status: "completed",
    conclusion: "failure",
    url: "https://github.com/o/r/runs/1",
    external_id: null,
    app_id: 9,
    check_run_id: 77,
    observed_at: "2026-09-13T00:00:02.000Z",
    ...overrides,
  };
}

describe("head state rendering and authored cache", () => {
  it("hashes facts by name, source, status, and conclusion only", () => {
    const left = {
      lint: factWith(),
      unit: factWith({
        name: "unit",
        conclusion: "success",
        observed_at: "2026-09-13T00:00:01.000Z",
      }),
    };
    const right = {
      unit: factWith({
        name: "unit",
        conclusion: "success",
        url: "https://github.com/o/r/runs/99",
        observed_at: "2026-09-13T00:00:09.000Z",
      }),
      lint: factWith({
        url: "https://github.com/o/r/runs/2",
        observed_at: "2026-09-13T00:00:08.000Z",
      }),
    };
    expect(hashCiFacts(left)).toBe(hashCiFacts(right));
    expect(hashCiFacts(left)).not.toBe(hashCiFacts({ lint: factWith({ conclusion: "success" }) }));
  });

  it("rejects authored cache junk", () => {
    expect(parseCiAuthoredCache(null)).toBeNull();
    expect(parseCiAuthoredCache({})).toBeNull();
    expect(
      parseCiAuthoredCache({ factsHash: "", headline: "x", failures: [], authoredAt: "t" }),
    ).toBeNull();
    expect(
      parseCiAuthoredCache({
        factsHash: "abc",
        headline: "❌ CI failing — lint",
        failures: [{ name: "lint", reason: "fmt", fixHint: "oxfmt" }],
        authoredAt: "2026-09-13T00:00:00.000Z",
      }),
    ).toMatchObject({ factsHash: "abc", headline: "❌ CI failing — lint" });
  });

  it("renders authored cache only when the failing facts hash matches", () => {
    const failing = { lint: factWith() };
    const cache = {
      factsHash: hashCiFacts(failing),
      headline: "❌ authored lint",
      failures: [{ name: "lint", reason: "oxfmt failed", fixHint: "run oxfmt" }],
      authoredAt: "2026-09-13T00:00:00.000Z",
    };
    const hit = ciSummaryFromFacts(failing, 4, cache);
    expect(hit.version).toBe(4);
    expect(hit.summary.status).toBe("failing");
    expect(hit.summary.headline).toBe("❌ authored lint");
    expect(hit.summary.failures[0]?.reason).toBe("oxfmt failed");

    const stale = ciSummaryFromFacts(failing, 4, { ...cache, factsHash: "other" });
    expect(stale.summary.headline).toContain("CI failing");
    expect(stale.summary.headline).not.toBe("❌ authored lint");

    const passing = { lint: factWith({ conclusion: "success" }) };
    const passingCache = {
      factsHash: hashCiFacts(passing),
      headline: "❌ authored lint",
      failures: cache.failures,
      authoredAt: cache.authoredAt,
    };
    const ignored = ciSummaryFromFacts(passing, 2, passingCache);
    expect(ignored.summary.status).toBe("passing");
    expect(ignored.summary.headline).toContain("All CI is passing");

    expect(ciSummaryFromFacts({}, 0).summary).toEqual({
      status: "none",
      headline: "No CI checks on this head",
      failures: [],
    });
  });

  it("keeps incomplete empty listings unavailable while complete empty is none", () => {
    expect(ciSummaryFromFacts({}, 1).summary.status).toBe("none");
    expect(ciSummaryFromFacts({}, 1).summary.headline).toBe("No CI checks on this head");
    expect(WAITING_FOR_CI_SUMMARY.status).toBe("pending");
  });

  it("renders an incomplete listing as unavailable instead of waiting or passing", () => {
    const incompleteEmpty = ciSummaryFromFacts({}, 3, undefined, { checkRunsComplete: false });
    expect(incompleteEmpty.summary.status).toBe("unavailable");
    expect(incompleteEmpty.summary.headline).toBe(REVIEW_CI_SUMMARY_INCOMPLETE);

    const passing = { lint: factWith({ conclusion: "success" }) };
    const incompletePassing = ciSummaryFromFacts(passing, 3, undefined, {
      checkRunsComplete: false,
    });
    expect(incompletePassing.summary.status).toBe("unavailable");
    expect(incompletePassing.summary.headline).toBe(REVIEW_CI_SUMMARY_INCOMPLETE);
  });

  it("keeps unknown rollup on fact writes until a complete listing replaces it", () => {
    const passing = [factWith({ name: "lint", conclusion: "success" })];
    const failing = [factWith({ name: "lint", conclusion: "failure" })];
    const pending = [factWith({ name: "lint", status: "in_progress", conclusion: null })];

    expect(deriveRollupAfterFactWrite(passing, "unknown")).toBe("unknown");
    expect(deriveRollupAfterFactWrite([], "unknown")).toBe("unknown");
    expect(deriveRollupAfterFactWrite(failing, "unknown")).toBe("failing");
    expect(deriveRollupAfterFactWrite(pending, "unknown")).toBe("pending");
    expect(deriveRollupAfterFactWrite(passing, "none")).toBe("passing");
    expect(deriveRollupAfterFactWrite(passing, "pending")).toBe("passing");
  });
});
