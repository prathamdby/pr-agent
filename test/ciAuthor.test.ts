import * as v from "valibot";
import { describe, expect, it } from "vitest";
import {
  boundCondensedLogBytes,
  condenseJobLogText,
  isDeprecationNoiseLine,
  mergeCondensedJobLogs,
  rawLogIntakeCap,
  selectEffectiveCiContext,
  boundRawLogIntake,
  parseCiSummaryLlmText,
  mergeCiSummaryWithFacts,
  ciSummaryLlmSchema,
  fetchCiAuthorContext,
  ciAuthorInputFromFacts,
} from "../src/review/ci.ts";
import { buildCiContextUserMessage, ciGateRowContract } from "../src/prompts/featurePrompts.ts";
import { createFakePrSurface } from "./helpers/fakePrSurface.ts";

describe("condenseCiLogs", () => {
  it("detects Node 20 deprecation as noise", () => {
    expect(
      isDeprecationNoiseLine(
        "Node.js 20 is deprecated. The following actions target Node.js 20 but are being forced to run on Node.js 24: actions/cache@v4, actions/checkout@v4.",
      ),
    ).toBe(true);
  });

  it("keeps format failure and drops deprecation noise", () => {
    const raw = [
      "Node.js 20 is deprecated. The following actions target Node.js 20 but are being forced to run on Node.js 24: actions/cache@v4.",
      "Checking formatting...",
      "src/foo.ts (0ms)",
      "Format issues found in above 1 files. Run without `--check` to fix.",
      "Error: Process completed with exit code 1.",
    ].join("\n");

    const condensed = condenseJobLogText(raw);
    expect(condensed).toContain("Format issues found");
    expect(condensed).not.toContain("Node.js 20");
  });

  it("does not let warning-only deprecation beat a real error line", () => {
    const raw = [
      "##[warning]Node.js 20 is deprecated.",
      "oxfmt --check",
      "Format issues found in above 1 files.",
      "Error: Process completed with exit code 1.",
    ].join("\n");
    const condensed = condenseJobLogText(raw);
    expect(condensed.toLowerCase()).toMatch(/format|oxfmt|exit code 1/);
    expect(condensed).not.toContain("Node.js 20");
  });

  it("falls back to last lines when only deprecation noise exists", () => {
    const raw = "Node.js 20 is deprecated.\nStill only noise.\n";
    const condensed = condenseJobLogText(raw);
    expect(condensed.length).toBeGreaterThan(0);
  });

  it("merges jobs under a byte budget", () => {
    const merged = mergeCondensedJobLogs(
      [
        { name: "lint", text: "a".repeat(100) },
        { name: "test", text: "b".repeat(100) },
      ],
      { maxBytes: 180 },
    );
    expect(merged).toContain("Job: lint");
    expect(merged.length).toBeLessThanOrEqual(200);
  });

  it("keeps the tail when condensed text exceeds maxChars", () => {
    const raw = [
      "Error: first failure marker near the top",
      "context-a",
      "context-b",
      "context-c",
      "Error: Process completed with exit code 1.",
      "tail-marker-zzzz",
    ].join("\n");
    const condensed = condenseJobLogText(raw, 40);
    expect(condensed.length).toBeLessThanOrEqual(40);
    expect(condensed).toContain("tail-marker-zzzz");
    expect(condensed).not.toContain("first failure marker");
  });

  it("selects downloaded job logs over check output", () => {
    const selected = selectEffectiveCiContext({
      jobs: [
        { name: "lint", text: "Error: Process completed with exit code 1.\nFormat issues found" },
      ],
      checkOutput: "### Check: lint\nthis check output must not win",
    });
    expect(selected).toContain("Job: lint");
    expect(selected).toContain("Format issues found");
    expect(selected).not.toContain("must not win");
  });

  it("falls back to check output when downloaded job text is empty", () => {
    const selected = selectEffectiveCiContext({
      jobs: [{ name: "lint", text: "   " }],
      checkOutput: "Format issues found\nError: Process completed with exit code 1.",
    });
    expect(selected).toContain("Format issues found");
    expect(selected).not.toContain("Job: lint");
  });

  it("falls back to condensed check output when no job logs exist", () => {
    const selected = selectEffectiveCiContext({
      jobs: [],
      checkOutput: [
        "Node.js 20 is deprecated.",
        "Format issues found in above 1 files.",
        "Error: Process completed with exit code 1.",
      ].join("\n"),
    });
    expect(selected).toContain("Format issues found");
    expect(selected).not.toContain("Node.js 20");
  });

  it("returns empty context when both sources are blank", () => {
    expect(selectEffectiveCiContext({ jobs: [], checkOutput: "   " })).toBe("");
    expect(selectEffectiveCiContext({ jobs: [] })).toBe("");
  });

  it("redacts secrets in the selected context", () => {
    const token = "ghp_1234567890123456789012345678901234";
    const selected = selectEffectiveCiContext({
      jobs: [],
      checkOutput: `Error: Process completed with exit code 1.\nsecret=${token}`,
    });
    expect(selected).not.toContain(token);
    expect(selected).toContain("[redacted]");
  });

  it("applies the global byte budget to check-output fallback", () => {
    const selected = selectEffectiveCiContext({
      jobs: [],
      checkOutput: `Error: Process completed with exit code 1.\n${"x".repeat(400)}`,
      maxBytes: 80,
    });
    expect(Buffer.byteLength(selected, "utf8")).toBeLessThanOrEqual(80);
    expect(selected.length).toBeGreaterThan(0);
  });

  it("keeps the tail when bounding condensed bytes", () => {
    const bounded = boundCondensedLogBytes(`head-marker\n${"y".repeat(40)}tail-marker`, 20);
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(20);
    expect(bounded).toContain("tail-marker");
    expect(bounded).not.toContain("head-marker");
  });

  it("caps raw intake to the tail window and keeps the failure digest", () => {
    const tailFailure = [
      "Format issues found in above 1 files. Run without `--check` to fix.",
      "Error: Process completed with exit code 1.",
    ].join("\n");
    const headSentinel = "HEAD-ONLY-SENTINEL-do-not-keep";
    const huge = `${headSentinel}\n${"z".repeat(200_000)}\n${tailFailure}`;
    const intake = boundRawLogIntake(huge);

    expect(intake.length).toBe(rawLogIntakeCap());
    expect(intake.length).toBeLessThan(huge.length);
    expect(intake).toContain("Format issues found");
    expect(intake).not.toContain(headSentinel);

    const condensed = condenseJobLogText(huge);
    expect(condensed).toBe(condenseJobLogText(intake));
    expect(condensed).toContain("Format issues found");
    expect(condensed).toContain("exit code 1");
  });

  it("keeps an early failure when teardown fills the tail window", () => {
    const failure = [
      "Format issues found in above 1 files. Run without `--check` to fix.",
      "Error: Process completed with exit code 1.",
    ].join("\n");
    const teardown = `${"ok-line\n".repeat(20_000)}##[group]Run Post teardown`;
    const huge = `${failure}\n${teardown}`;
    const intake = boundRawLogIntake(huge);

    expect(intake.length).toBe(rawLogIntakeCap());
    expect(intake).toContain("Format issues found");
    expect(intake).toContain("exit code 1");
    expect(intake.endsWith(huge.slice(-rawLogIntakeCap()))).toBe(false);

    const condensed = condenseJobLogText(huge);
    expect(condensed).toContain("Format issues found");
    expect(condensed).toContain("exit code 1");
    expect(condensed).not.toContain("Post teardown");
  });

  it("leaves logs inside the intake window unchanged before scanning", () => {
    const raw = [
      "Checking formatting...",
      "Format issues found in above 1 files. Run without `--check` to fix.",
      "Error: Process completed with exit code 1.",
    ].join("\n");
    expect(boundRawLogIntake(raw)).toBe(raw);
    expect(condenseJobLogText(raw)).toBe(condenseJobLogText(boundRawLogIntake(raw)));
  });
});

describe("ciSummarySchema and author prompt", () => {
  it("accepts valid LLM fields", () => {
    const parsed = v.parse(ciSummaryLlmSchema, {
      headline: "❌ CI failing — lint",
      failures: [
        {
          name: "lint",
          reason: "oxfmt --check failed on src/foo.ts.",
          fixHint: "Run oxfmt and re-push.",
        },
      ],
    });
    expect(parsed.failures).toHaveLength(1);
  });

  it("rejects empty headline", () => {
    expect(() =>
      v.parse(ciSummaryLlmSchema, {
        headline: "",
        failures: [],
      }),
    ).toThrow();
  });

  it("parses fenced JSON from model text", () => {
    const fields = parseCiSummaryLlmText(`Here you go:
\`\`\`json
{"headline":"❌ CI failing — unit","failures":[{"name":"unit","reason":"1 test failed","fixHint":"Re-run vitest locally."}]}
\`\`\`
`);
    expect(fields.failures[0]?.name).toBe("unit");
  });

  it("overwrites model status drift with server failing names", () => {
    const merged = mergeCiSummaryWithFacts(
      {
        status: "failing",
        checks: [
          {
            key: "check-run-lint",
            name: "lint",
            failing: true,
            url: "https://example.com/lint",
          },
          { key: "check-run-unit", name: "unit", failing: false },
        ],
        condensedLogs: "Format issues",
      },
      {
        headline: "Everything is fine",
        failures: [
          {
            name: "wrong-name",
            reason: "ignored",
            fixHint: "ignored",
          },
          {
            name: "lint",
            reason: "Format issues found.",
            fixHint: "Run oxfmt.",
          },
        ],
      },
    );
    expect(merged.status).toBe("failing");
    expect(merged.failures).toHaveLength(1);
    expect(merged.failures[0]?.name).toBe("lint");
    expect(merged.failures[0]?.reason).toContain("Format issues");
    expect(merged.failures[0]?.url).toBe("https://example.com/lint");
  });

  it("uses server headlines for passing, pending, and none", () => {
    const llm = {
      headline: "model should not win",
      failures: [{ name: "lint", reason: "x", fixHint: "y" }],
    };
    const base = {
      checks: [{ key: "check-run-lint", name: "lint", failing: false }] as const,
      condensedLogs: "",
    };
    expect(mergeCiSummaryWithFacts({ ...base, status: "passing" }, llm)).toEqual({
      status: "passing",
      headline: "✅ All CI is passing",
      failures: [],
    });
    expect(mergeCiSummaryWithFacts({ ...base, status: "pending" }, llm)).toEqual({
      status: "pending",
      headline: "⏳ CI still running",
      failures: [],
    });
    expect(mergeCiSummaryWithFacts({ ...base, status: "none" }, llm)).toEqual({
      status: "none",
      headline: "No CI checks on this head",
      failures: [],
    });
  });

  it("clamps oversized headline, reason, fixHint, and extra failures instead of failing parse", () => {
    const longHeadline = `❌ CI failing — ${"unit tests failed on checkout ".repeat(15)}`;
    const longReason = `AssertionError: ${"expected status 200 but received 500 ".repeat(20)}`;
    const longFixHint = `Inspect the failing handler and ${"update the retry logic ".repeat(20)}`;
    const fields = parseCiSummaryLlmText(
      JSON.stringify({
        headline: longHeadline,
        failures: [
          { name: "unit", reason: longReason, fixHint: longFixHint },
          { name: "lint", reason: "oxfmt failed", fixHint: "Run oxfmt." },
          { name: "typecheck", reason: "ts error", fixHint: "Fix type." },
          { name: "extra", reason: "dropped beyond cap", fixHint: "Should be trimmed." },
        ],
      }),
    );
    expect(fields.headline.length).toBeLessThanOrEqual(240);
    expect(fields.headline.endsWith("…")).toBe(true);
    expect(fields.failures).toHaveLength(3);
    expect(fields.failures[0]?.reason.length).toBeLessThanOrEqual(400);
    expect(fields.failures[0]?.reason.endsWith("…")).toBe(true);
    expect(fields.failures[0]?.fixHint.length).toBeLessThanOrEqual(280);
    expect(fields.failures[0]?.fixHint.endsWith("…")).toBe(true);
  });

  it("preserves long failing check display names verbatim so fact merges join reason and fixHint", () => {
    const longBaseName = `check-${"segment-".repeat(30)}end`;
    const input = ciAuthorInputFromFacts(
      {
        check: {
          name: longBaseName,
          source: "check_run",
          status: "completed",
          conclusion: "failure",
          url: "https://example.com/long-check",
          external_id: null,
          app_id: 1,
          check_run_id: 11,
          observed_at: "2026-01-01T00:00:00.000Z",
        },
        status: {
          name: longBaseName,
          source: "status",
          status: "failure",
          conclusion: null,
          url: "https://example.com/long-status",
          external_id: null,
          app_id: null,
          check_run_id: null,
          observed_at: "2026-01-01T00:00:00.000Z",
        },
      },
      "AssertionError: boom",
    );
    const checkRunDisplayName = input.checks.find(
      (check) => check.url === "https://example.com/long-check",
    )?.name;
    expect(checkRunDisplayName).toBeDefined();
    expect((checkRunDisplayName ?? "").length).toBeGreaterThan(200);

    const parsed = parseCiSummaryLlmText(
      JSON.stringify({
        headline: "❌ CI failing — long check",
        failures: [
          {
            name: checkRunDisplayName,
            reason: "AssertionError in long check job.",
            fixHint: "Fix the failing assertion and re-push.",
          },
        ],
      }),
    );
    expect(parsed.failures[0]?.name).toBe(checkRunDisplayName);

    const merged = mergeCiSummaryWithFacts(input, parsed);
    const joined = merged.failures.find((failure) => failure.name === checkRunDisplayName);
    expect(joined?.reason).toBe("AssertionError in long check job.");
    expect(joined?.fixHint).toBe("Fix the failing assertion and re-push.");
  });

  it("still rejects blank or non-string required CI summary fields", () => {
    expect(() =>
      parseCiSummaryLlmText(JSON.stringify({ headline: "   ", failures: [] })),
    ).toThrow();
    expect(() =>
      parseCiSummaryLlmText(
        JSON.stringify({
          headline: "❌ CI failing",
          failures: [{ name: "unit", reason: "   ", fixHint: "Fix it." }],
        }),
      ),
    ).toThrow();
    expect(() => parseCiSummaryLlmText(JSON.stringify({ headline: 123, failures: [] }))).toThrow();
  });

  it("throws when model text has no JSON object", () => {
    expect(() => parseCiSummaryLlmText("sorry, no structured output")).toThrow(/no JSON object/i);
  });

  it("throws a syntax error when a brace pair is not valid JSON", () => {
    expect(() => parseCiSummaryLlmText("{")).toThrow(/no JSON object/i);
    expect(() => parseCiSummaryLlmText("{bad}")).toThrow(SyntaxError);
    expect(() => parseCiSummaryLlmText("```json\n{bad}\n```")).toThrow(SyntaxError);
  });

  it("exports the CI gate contract block", () => {
    expect(ciGateRowContract).toContain("CI gate row contract");
    expect(ciGateRowContract).toContain("deprecation");
  });

  it("puts one condensed context inside the untrusted ci_context block", () => {
    const message = buildCiContextUserMessage({
      status: "failing",
      checkNames: ["lint"],
      failingNames: ["lint"],
      condensedLogs: "Format issues found",
    });
    expect(message).toMatch(/<untrusted_[0-9a-f]{32} source="ci_context">/);
    expect(message).toContain("Format issues found");
    expect(message).toContain("Condensed CI context:");
    expect(message).not.toContain("checkOutputFallback");
    expect(message).not.toMatch(/check output:/i);
  });

  it("uses a facts-only empty placeholder when condensed context is blank", () => {
    const message = buildCiContextUserMessage({
      status: "failing",
      checkNames: ["lint"],
      failingNames: ["lint"],
      condensedLogs: "   ",
    });
    expect(message).toContain("(no logs available)");
    expect(message).toMatch(/<untrusted_[0-9a-f]{32} source="ci_context">/);
  });
});

describe("ciAuthorInputFromFacts", () => {
  it("keeps same-named failing namespaces distinct", () => {
    const input = ciAuthorInputFromFacts(
      {
        check: {
          name: "lint",
          source: "check_run",
          status: "completed",
          conclusion: "failure",
          url: "https://example.com/check",
          external_id: null,
          app_id: 1,
          check_run_id: 11,
          observed_at: "2026-01-01T00:00:00.000Z",
        },
        status: {
          name: "lint",
          source: "status",
          status: "failure",
          conclusion: null,
          url: "https://example.com/status",
          external_id: null,
          app_id: null,
          check_run_id: null,
          observed_at: "2026-01-01T00:00:00.000Z",
        },
      },
      "",
    );
    const names = input.checks.map((check) => check.name);
    const failing = input.checks.filter((check) => check.failing);
    expect(names).toEqual(expect.arrayContaining(["lint (check run)", "lint (commit status)"]));
    expect(failing.map((check) => check.name)).toEqual(
      expect.arrayContaining(["lint (check run)", "lint (commit status)"]),
    );
    expect(failing).toHaveLength(2);
    expect(failing.find((check) => check.name === "lint (check run)")?.url).toBe(
      "https://example.com/check",
    );
    expect(failing.find((check) => check.name === "lint (commit status)")?.url).toBe(
      "https://example.com/status",
    );
  });

  it("keeps a single-namespace failing name unqualified", () => {
    const input = ciAuthorInputFromFacts(
      {
        check: {
          name: "lint",
          source: "check_run",
          status: "completed",
          conclusion: "failure",
          url: "https://example.com/check",
          external_id: null,
          app_id: 1,
          check_run_id: 11,
          observed_at: "2026-01-01T00:00:00.000Z",
        },
      },
      "",
    );
    expect(input.checks).toHaveLength(1);
    expect(input.checks[0]?.name).toBe("lint");
    expect(input.checks[0]?.failing).toBe(true);
    expect(input.checks[0]?.url).toBe("https://example.com/check");
  });

  it("keeps display labels unique when a literal name matches a qualifier", () => {
    const fact = (name: string, url: string) => ({
      name,
      source: "check_run" as const,
      status: "completed",
      conclusion: "failure" as const,
      url,
      external_id: null,
      app_id: 1,
      check_run_id: 11,
      observed_at: "2026-01-01T00:00:00.000Z",
    });
    const input = ciAuthorInputFromFacts(
      {
        literal: fact("lint (check run)", "https://example.com/literal"),
        check: fact("lint", "https://example.com/check"),
        status: {
          ...fact("lint", "https://example.com/status"),
          source: "status",
          status: "failure",
          conclusion: null,
          app_id: null,
          check_run_id: null,
        },
      },
      "",
    );
    const names = input.checks.map((check) => check.name);
    expect(new Set(names).size).toBe(3);
    for (const check of input.checks) {
      if (check.name === "lint (commit status)") {
        expect(check.url).toBe("https://example.com/status");
      }
    }
    expect(input.checks.find((check) => check.url === "https://example.com/literal")).toBeDefined();
    expect(input.checks.find((check) => check.url === "https://example.com/check")).toBeDefined();

    const merged = mergeCiSummaryWithFacts(input, {
      headline: "model headline",
      failures: input.checks.map((check) => ({
        name: check.name,
        reason: `reason for ${check.name}`,
        fixHint: `fix ${check.name}`,
      })),
    });
    expect(merged.failures).toHaveLength(3);
    for (const failure of merged.failures) {
      const check = input.checks.find((candidate) => candidate.name === failure.name);
      expect(failure.url).toBe(check?.url);
      expect(failure.reason).toBe(`reason for ${failure.name}`);
    }
  });
});

describe("fetchCiAuthorContext", () => {
  it("downloads Actions logs by check_run_id before listing workflow jobs", async () => {
    const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    fake.controls.setJobLogs(
      11,
      ["Format issues found in above 1 files.", "Error: Process completed with exit code 1."].join(
        "\n",
      ),
    );
    fake.controls.setFailingJobs("abc", [{ id: 99, name: "other", conclusion: "failure" }]);
    const context = await fetchCiAuthorContext({
      prSurface: fake.surface,
      headSha: "abc",
      checks: {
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
      },
    });
    expect(context.condensedLogs).toContain("Format issues found");
    expect(fake.controls.events.filter((event) => event.kind === "downloadActionsJobLogs")).toEqual(
      [{ kind: "downloadActionsJobLogs", jobId: 11 }],
    );
    expect(fake.controls.events.some((event) => event.kind === "listFailingActionsJobs")).toBe(
      false,
    );
  });

  it("bounds a huge downloaded log to its failure digest before it reaches the author", async () => {
    const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    const headSentinel = "HEAD-ONLY-SENTINEL-do-not-keep";
    fake.controls.setJobLogs(
      11,
      `${headSentinel}\n${"z".repeat(200_000)}\nFormat issues found in above 1 files.\nError: Process completed with exit code 1.`,
    );
    const context = await fetchCiAuthorContext({
      prSurface: fake.surface,
      headSha: "abc",
      checks: {
        lint: {
          name: "lint",
          source: "check_run",
          status: "completed",
          conclusion: "failure",
          url: null,
          external_id: null,
          app_id: 1,
          check_run_id: 11,
          observed_at: "2026-01-01T00:00:00.000Z",
        },
      },
    });
    expect(context.condensedLogs).toContain("Format issues found");
    expect(context.condensedLogs).not.toContain(headSentinel);
  });

  it("lists failing Actions jobs when check_run_id logs are empty", async () => {
    const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    fake.controls.setFailingJobs("abc", [
      {
        id: 99,
        name: "lint",
        conclusion: "failure",
        htmlUrl: "https://github.com/o/r/actions/runs/99",
      },
    ]);
    fake.controls.setJobLogs(
      99,
      ["Format issues found in above 1 files.", "Error: Process completed with exit code 1."].join(
        "\n",
      ),
    );
    const context = await fetchCiAuthorContext({
      prSurface: fake.surface,
      headSha: "abc",
      checks: {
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
      },
    });
    expect(context.condensedLogs).toContain("Format issues found");
    expect(
      fake.controls.events
        .filter((event) => event.kind === "downloadActionsJobLogs")
        .map((event) => (event.kind === "downloadActionsJobLogs" ? event.jobId : null)),
    ).toEqual([11, 99]);
    expect(fake.controls.events.some((event) => event.kind === "listFailingActionsJobs")).toBe(
      true,
    );
  });

  it("downloads multiple failing job logs concurrently while preserving order", async () => {
    const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers = new Map<number, () => void>();
    const surface = {
      ...fake.surface,
      downloadActionsJobLogs: async (jobId: number) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise<void>((resolve) => {
          resolvers.set(jobId, resolve);
          if (resolvers.size === 3) {
            for (const release of resolvers.values()) release();
          }
        });
        inFlight -= 1;
        return {
          ok: true as const,
          text: `Error: failure in job ${jobId}`,
        };
      },
    };
    const makeFact = (name: string, id: number) => ({
      name,
      source: "check_run" as const,
      status: "completed",
      conclusion: "failure",
      url: `https://github.com/o/r/actions/runs/${id}`,
      external_id: null,
      app_id: 1,
      check_run_id: id,
      observed_at: "2026-01-01T00:00:00.000Z",
    });

    const context = await fetchCiAuthorContext({
      prSurface: surface,
      headSha: "abc",
      checks: {
        a: makeFact("job-a", 101),
        b: makeFact("job-b", 102),
        c: makeFact("job-c", 103),
      },
    });

    expect(peakInFlight).toBe(3);
    expect(context.condensedLogs.indexOf("Job: job-a")).toBeLessThan(
      context.condensedLogs.indexOf("Job: job-b"),
    );
    expect(context.condensedLogs.indexOf("Job: job-b")).toBeLessThan(
      context.condensedLogs.indexOf("Job: job-c"),
    );
  });

  it("sets permissionNote and truncates at actions_permission across concurrent downloads", async () => {
    const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    let listCalled = false;
    const surface = {
      ...fake.surface,
      downloadActionsJobLogs: async (jobId: number) => {
        if (jobId === 102) {
          return { ok: false as const, reason: "actions_permission" as const };
        }
        return { ok: true as const, text: `Error: failure in job ${jobId}` };
      },
      listFailingActionsJobs: async () => {
        listCalled = true;
        return { ok: true as const, jobs: [] };
      },
    };
    const makeFact = (name: string, id: number) => ({
      name,
      source: "check_run" as const,
      status: "completed",
      conclusion: "failure",
      url: `https://github.com/o/r/actions/runs/${id}`,
      external_id: null,
      app_id: 1,
      check_run_id: id,
      observed_at: "2026-01-01T00:00:00.000Z",
    });

    const context = await fetchCiAuthorContext({
      prSurface: surface,
      headSha: "abc",
      checks: {
        a: makeFact("job-a", 101),
        b: makeFact("job-b", 102),
        c: makeFact("job-c", 103),
      },
    });

    expect(context.permissionNote).toBeDefined();
    expect(context.condensedLogs).toContain("Job: job-a");
    expect(context.condensedLogs).not.toContain("Job: job-c");
    expect(listCalled).toBe(false);
  });

  it("propagates download errors cleanly after settling concurrent workers", async () => {
    const fake = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    let settledOther = false;
    const surface = {
      ...fake.surface,
      downloadActionsJobLogs: async (jobId: number) => {
        if (jobId === 101) {
          throw new Error("network reset");
        }
        await Promise.resolve();
        settledOther = true;
        return { ok: true as const, text: `Error: failure in job ${jobId}` };
      },
    };
    const makeFact = (name: string, id: number) => ({
      name,
      source: "check_run" as const,
      status: "completed",
      conclusion: "failure",
      url: `https://github.com/o/r/actions/runs/${id}`,
      external_id: null,
      app_id: 1,
      check_run_id: id,
      observed_at: "2026-01-01T00:00:00.000Z",
    });

    await expect(
      fetchCiAuthorContext({
        prSurface: surface,
        headSha: "abc",
        checks: {
          a: makeFact("job-a", 101),
          b: makeFact("job-b", 102),
        },
      }),
    ).rejects.toThrow("network reset");
    expect(settledOther).toBe(true);
  });
});
