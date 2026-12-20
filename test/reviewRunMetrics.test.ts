import { afterEach, describe, expect, it, vi } from "vitest";
import * as evlog from "../src/evlog.ts";
import {
  comparePromptCacheSections,
  promptCacheSections,
} from "../src/agent/runtime/promptCachePolicy.ts";
import { specialistSharedPrefix } from "../src/prompts/shared.ts";
import { AppError } from "../src/errors/appError.ts";
import {
  deriveCacheExcellenceMetrics,
  initReviewRunMetrics,
  logFeatureRunCompleted,
  logReviewRunCompleted,
  recordAgentTurnMetrics,
  recordPromptCacheBreak,
  recordReviewMetric,
  setReviewRunMetricFields,
  snapshotReviewRunMetrics,
} from "../src/review/run/reviewRunMetrics.ts";

describe("reviewRunMetrics", () => {
  afterEach(() => {
    evlog.initEvlog("error", { silent: true, suppressDrainWarning: true });
  });

  it("is a no-op without ambient operation logger", () => {
    expect(() =>
      recordReviewMetric({
        kind: "tool_call",
        name: "getPullRequest",
        ok: true,
      }),
    ).not.toThrow();
    expect(snapshotReviewRunMetrics()).toBeNull();
  });

  it("records discriminated union events on ambient context", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "review",
      });
      recordReviewMetric({ kind: "phase_enter", phase: "investigation" });
      recordReviewMetric({
        kind: "tool_call",
        name: "listPullRequestFiles",
        ok: true,
        resultBytes: 120,
        resultCharacters: 118,
      });
      recordReviewMetric({
        kind: "tool_call",
        name: "submitReview",
        ok: false,
      });
      recordReviewMetric({
        kind: "submit_validated",
        coercions: ["finding_severity_alias"],
      });
      recordReviewMetric({
        kind: "tool_input_repaired",
        tool: "submitReview",
        repairs: ["object_wrapped_as_array", "stringified_json_array"],
      });
      recordReviewMetric({
        kind: "tool_input_repaired",
        tool: "readWorkspaceFile",
        repairs: ["string_wrapped_as_array"],
      });
      recordReviewMetric({
        kind: "tool_input_repaired",
        tool: "readWorkspaceFile",
        repairs: ["string_wrapped_as_array"],
      });
      recordReviewMetric({
        kind: "validation_failed",
        failureKind: "missing_field",
        paths: ["findings"],
      });
      recordReviewMetric({
        kind: "anchor_failure",
        count: 2,
        files: ["a.ts", "b.ts"],
      });
      recordReviewMetric({ kind: "prose_only", phase: "pre_submit" });
      recordReviewMetric({ kind: "rate_limit_circuit_opened" });
      recordReviewMetric({ kind: "token_near_expiry_guard" });
      recordReviewMetric({ kind: "diff_cache_empty_at_submit" });
      recordReviewMetric({ kind: "publish_attempted" });
      recordReviewMetric({
        kind: "published",
        findingsCount: 1,
        severities: ["P1"],
      });
      recordReviewMetric({
        kind: "model_turn",
        prompt: { inputCharacters: 100, inputBytes: 104 },
        usage: {
          estimated: true,
          inputTokens: 25,
          outputTokens: 10,
          totalTokens: 35,
        },
      });
      recordReviewMetric({
        kind: "model_turn",
        prompt: { inputCharacters: 40, inputBytes: 40 },
        usage: {
          estimated: false,
          inputTokens: 12,
          outputTokens: 6,
          cacheReadTokens: 0,
          cacheWriteTokens: 3,
          cacheWrite1hTokens: 2,
          totalTokens: 18,
        },
      });
      setReviewRunMetricFields({
        published: true,
        publishAttempts: 1,
        specialistOutcomes: { report: 2, empty: 1, error: 1 },
        threadBatches: 2,
        briefFallback: true,
      });

      const snapshot = snapshotReviewRunMetrics();
      expect(snapshot).toMatchObject({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "review",
        published: true,
        publishAttempts: 1,
        submitCallCount: 1,
        validationFailureCount: 1,
        validationFailureKinds: { missing_field: 1 },
        coercionsApplied: { finding_severity_alias: 1 },
        toolInputRepairs: {
          "submitReview:object_wrapped_as_array": 1,
          "submitReview:stringified_json_array": 1,
          "readWorkspaceFile:string_wrapped_as_array": 2,
        },
        anchorFailureCount: 2,
        anchorFailureFiles: ["a.ts", "b.ts"],
        proseOnlyCollapsesByPhase: { pre_submit: 1 },
        phaseRoundCounts: { investigation: 1 },
        rateLimitCircuitOpened: true,
        tokenNearExpiryGuardHits: 1,
        diffCacheEmptyAtFirstSubmit: true,
        toolCallCount: 2,
        toolCallErrors: 1,
        toolResultBytes: 120,
        toolResultCharacters: 118,
        modelTurnCount: 2,
        promptBytes: 144,
        promptCharacters: 140,
        estimatedInputTokens: 25,
        estimatedOutputTokens: 10,
        providerInputTokens: 12,
        providerOutputTokens: 6,
        cacheReadTokens: 0,
        cacheWriteTokens: 3,
        cacheWrite1hTokens: 2,
        cacheHitRate: 0,
        cacheWriteAmplification: 3,
        estimatedTurnCount: 1,
        findingsCount: 1,
        severities: ["P1"],
        specialistOutcomes: { report: 2, empty: 1, error: 1 },
        threadBatches: 2,
        briefFallback: true,
      });
      expect(snapshot?.wallClockMs).toBeGreaterThanOrEqual(0);
    });
  });

  it("derives cache hit rate and write amplification", () => {
    expect(
      deriveCacheExcellenceMetrics({
        providerInputTokens: 10,
        cacheReadTokens: 30,
        cacheWriteTokens: 5,
      }),
    ).toEqual({
      cacheHitRate: 30 / 45,
      cacheWriteAmplification: 5 / 30,
    });
    expect(
      deriveCacheExcellenceMetrics({
        providerInputTokens: 20,
        cacheReadTokens: 80,
        cacheWriteTokens: null,
      }),
    ).toEqual({
      cacheHitRate: 0.8,
      cacheWriteAmplification: null,
    });
    expect(
      deriveCacheExcellenceMetrics({
        providerInputTokens: 10,
        cacheReadTokens: null,
        cacheWriteTokens: 5,
      }),
    ).toEqual({
      cacheHitRate: null,
      cacheWriteAmplification: 5,
    });
    expect(
      deriveCacheExcellenceMetrics({
        providerInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: null,
      }),
    ).toEqual({
      cacheHitRate: null,
      cacheWriteAmplification: null,
    });
  });

  it("emits review_run_completed envelope from snapshot", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const infoSpy = vi.spyOn(evlog, "logInfo");
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "review",
      });
      setReviewRunMetricFields({ published: false, publishAttempts: 2 });
      logReviewRunCompleted({ extra: true });
    });
    const payload = infoSpy.mock.calls.find(([event]) => event === "review_run_completed")?.[1];
    expect(payload).toMatchObject({
      provider: "openai",
      model: "gpt-4o-mini",
      mode: "review",
      published: false,
      publishAttempts: 2,
      extra: true,
      modelTurnCount: 0,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheWrite1hTokens: null,
      cacheHitRate: null,
      cacheWriteAmplification: null,
    });
    expect(JSON.stringify(payload)).not.toMatch(/submitReview|password|BEGIN RSA/i);
    expect(payload).toMatchObject({
      cacheBreakSection: null,
      cacheBreakByte: null,
      cacheBreakSession: null,
      cacheBreakCount: 0,
    });
    infoSpy.mockRestore();
  });

  it("names the first role-body cache break without the prompt", async () => {
    const fixture = "role-body-fixture-not-for-logs";
    const changed = `${fixture.slice(0, 4)}X${fixture.slice(5)}`;
    const base = promptCacheSections({
      systemText: `${specialistSharedPrefix}\n\n${fixture}`,
      tools: [],
      history: [{ role: "user", text: "hello" }],
    });
    const next = promptCacheSections({
      systemText: `${specialistSharedPrefix}\n\n${changed}`,
      tools: [],
      history: [{ role: "user", text: "hello" }],
    });
    const observed = comparePromptCacheSections(base, next);
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const infoSpy = vi.spyOn(evlog, "logInfo");
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "review",
      });
      recordPromptCacheBreak({ section: "append_only", byte: null, session: "orchestrator" });
      recordPromptCacheBreak({ ...observed, session: "specialist" });
      recordPromptCacheBreak({ section: "history", byte: 1, session: "orchestrator" });
      logReviewRunCompleted();
    });
    const payload = infoSpy.mock.calls.find(([event]) => event === "review_run_completed")?.[1];
    expect(observed).toEqual({ section: "role_body", byte: 4 });
    expect(payload).toMatchObject({
      cacheBreakSection: "role_body",
      cacheBreakByte: 4,
      cacheBreakSession: "specialist",
      cacheBreakCount: 2,
      modelTurnCount: 0,
    });
    expect(JSON.stringify(payload)).not.toContain(fixture);
    expect(JSON.stringify(payload)).not.toContain(specialistSharedPrefix);
    infoSpy.mockRestore();
  });

  it("counts repeated cache breaks and warns after the first break", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const warnSpy = vi.spyOn(evlog, "logWarn");
    await evlog.runWithOperationLogger({ method: "JOB", path: "/ask" }, async () => {
      initReviewRunMetrics({
        provider: "anthropic",
        model: "claude-sonnet-4",
        mode: "ask",
      });
      recordPromptCacheBreak({ section: "role_body", byte: 12, session: "ask" });
      recordPromptCacheBreak({ section: "history", byte: 4, session: "ask" });
      recordPromptCacheBreak({ section: "tool_definitions", byte: 9, session: "ask" });
      const snap = snapshotReviewRunMetrics();
      expect(snap?.cacheBreakSection).toBe("role_body");
      expect(snap?.cacheBreakByte).toBe(12);
      expect(snap?.cacheBreakSession).toBe("ask");
      expect(snap?.cacheBreakCount).toBe(3);
    });
    const repeated = warnSpy.mock.calls.filter(
      ([event]) => event === "prompt_cache_break_repeated",
    );
    expect(repeated).toHaveLength(2);
    expect(repeated[0]?.[1]).toMatchObject({
      section: "history",
      cacheBreakCount: 2,
      firstBreakSection: "role_body",
    });
    expect(repeated[1]?.[1]).toMatchObject({
      section: "tool_definitions",
      cacheBreakCount: 3,
      firstBreakSection: "role_body",
    });
    warnSpy.mockRestore();
  });

  it("warns when turn cache hit rate drops sharply", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const warnSpy = vi.spyOn(evlog, "logWarn");
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "anthropic",
        model: "claude-sonnet-4",
        mode: "review",
      });
      recordReviewMetric({
        kind: "model_turn",
        usage: { estimated: false, inputTokens: 20, cacheReadTokens: 80 },
      });
      recordReviewMetric({
        kind: "model_turn",
        usage: { estimated: false, inputTokens: 90, cacheReadTokens: 10 },
      });
    });
    const degraded = warnSpy.mock.calls.filter(([event]) => event === "prompt_cache_degraded");
    expect(degraded).toHaveLength(1);
    expect(degraded[0]?.[1]).toMatchObject({
      previousHitRate: 0.8,
      currentHitRate: 0.1,
    });
    warnSpy.mockRestore();
  });

  it("preserves typed AppError fields on failed tool_call events", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "anthropic",
        model: "claude-sonnet-4",
        mode: "review",
      });
      const cause = new Error("upstream 503");
      const err = new AppError({
        domain: "github",
        kind: "preflight_unavailable",
        message: "GitHub preflight failed",
        cause,
      });
      recordReviewMetric({
        kind: "tool_call",
        name: "listPullRequestFiles",
        ok: false,
        error: err,
        errorMessage: err.message,
      });
      const snap = snapshotReviewRunMetrics();
      expect(snap?.toolCallErrors).toBe(1);
      expect(snap?.lastFailure).toMatchObject({
        failureDomain: "github",
        errorCode: "github.preflight_unavailable",
        toolName: "listPullRequestFiles",
        causeChain: ["upstream 503"],
      });
      expect(snap?.recentToolErrors).toHaveLength(1);
    });
  });

  it("emits enriched non-review completion events with logFeatureRunCompleted", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const infoSpy = vi.spyOn(evlog, "logInfo");
    await evlog.runWithOperationLogger({ method: "JOB", path: "/triage" }, async () => {
      initReviewRunMetrics({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "triage",
      });
      recordReviewMetric({
        kind: "tool_call",
        name: "readWorkspaceFile",
        ok: true,
        durationMs: 25,
      });
      recordReviewMetric({
        kind: "tool_input_repaired",
        tool: "submitTriage",
        repairs: ["stringified_json_array"],
      });
      logFeatureRunCompleted("triage_run_completed", {
        owner: "o",
        repo: "r",
        pr: 1,
        submitted: true,
      });
    });
    const payload = infoSpy.mock.calls.find(([event]) => event === "triage_run_completed")?.[1];
    expect(payload).toMatchObject({
      mode: "triage",
      owner: "o",
      repo: "r",
      pr: 1,
      submitted: true,
      toolCallCount: 1,
      toolMs: 25,
      toolInputRepairs: { "submitTriage:stringified_json_array": 1 },
      cacheBreakCount: 0,
    });
    infoSpy.mockRestore();
  });

  it("seeds startedAtMs when provided at init", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "review",
        startedAtMs: 1_000,
      });
      const snapshot = snapshotReviewRunMetrics();
      expect(snapshot?.startedAtMs).toBe(1_000);
      expect(snapshot?.wallClockMs).toBeGreaterThanOrEqual(0);
    });
  });

  it("retains lastFailure and recent tool errors when tool_call fails with error text", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "pi",
        model: "m",
        mode: "review",
      });
      recordReviewMetric({
        kind: "tool_call",
        name: "publish_summary",
        ok: false,
        errorMessage: "Insufficient credits",
      });
      const snap = snapshotReviewRunMetrics();
      expect(snap?.toolCallErrors).toBe(1);
      expect(snap?.lastFailure?.errorKind).toBe("quota");
      expect(snap?.lastFailure?.toolName).toBe("publish_summary");
      expect(snap?.lastFailure?.errorMessage.toLowerCase()).toContain("credit");
      expect(snap?.recentToolErrors).toHaveLength(1);
    });
  });

  it("counts recoverable tool feedback separately from runtime toolCallErrors", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "pi",
        model: "m",
        mode: "review",
      });
      recordReviewMetric({
        kind: "tool_call",
        name: "publish_thread",
        ok: false,
        feedback: true,
        errorMessage: "publish_thread published nothing: overlap unanswered",
      });
      const snap = snapshotReviewRunMetrics();
      expect(snap?.toolCallCount).toBe(1);
      expect(snap?.toolCallFeedback).toBe(1);
      expect(snap?.toolCallErrors).toBe(0);
      expect(snap?.lastFailure).toBeNull();
      expect(snap?.recentToolErrors).toEqual([]);
    });
  });

  it("accumulates toolMs and providerSendMs into formula-B snapshot fields", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "review",
      });
      recordReviewMetric({
        kind: "tool_call",
        name: "listPullRequestFiles",
        ok: true,
        durationMs: 400,
      });
      recordReviewMetric({
        kind: "tool_call",
        name: "getFile",
        ok: true,
        durationMs: 100,
      });
      recordReviewMetric({ kind: "session_send_span", sendMs: 2_000 });
      recordReviewMetric({
        kind: "model_turn",
        usage: {
          estimated: false,
          inputTokens: 10,
          outputTokens: 50,
          totalTokens: 60,
        },
      });

      const snapshot = snapshotReviewRunMetrics();
      expect(snapshot).toMatchObject({
        toolMs: 500,
        providerSendMs: 2_000,
        generationMs: 1_500,
        providerOutputTokens: 50,
        providerOutputTps: 50 / 1.5,
        tokenCoverage: "orchestrator_only",
      });
    });
  });

  it("clamps generationMs to 0 and omits providerOutputTps", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "review",
      });
      recordReviewMetric({
        kind: "tool_call",
        name: "listPullRequestFiles",
        ok: true,
        durationMs: 800,
      });
      recordReviewMetric({ kind: "session_send_span", sendMs: 500 });
      recordReviewMetric({
        kind: "model_turn",
        usage: {
          estimated: false,
          outputTokens: 20,
          totalTokens: 20,
        },
      });

      const snapshot = snapshotReviewRunMetrics();
      expect(snapshot?.providerSendMs).toBe(500);
      expect(snapshot?.toolMs).toBe(800);
      expect(snapshot?.generationMs).toBe(0);
      expect(snapshot?.providerOutputTokens).toBe(20);
      expect(snapshot).not.toHaveProperty("providerOutputTps");
      expect(snapshot?.tokenCoverage).toBe("orchestrator_only");
    });
  });

  it("marks tokenCoverage full_run after specialist recordAgentTurnMetrics", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "review",
      });
      expect(snapshotReviewRunMetrics()?.tokenCoverage).toBe("orchestrator_only");

      recordAgentTurnMetrics(
        {
          text: "specialist report",
          end: "completed",
          usage: {
            estimated: false,
            inputTokens: 8,
            outputTokens: 12,
            totalTokens: 20,
          },
        },
        { specialist: true },
      );

      const snapshot = snapshotReviewRunMetrics();
      expect(snapshot?.tokenCoverage).toBe("full_run");
      expect(snapshot?.providerOutputTokens).toBe(12);
      expect(snapshot?.modelTurnCount).toBe(1);
    });
  });

  it("counts one workspace-call halt beside model turns", async () => {
    evlog.initEvlog("info", { silent: true, suppressDrainWarning: true });
    const infoSpy = vi.spyOn(evlog, "logInfo");
    await evlog.runWithOperationLogger({ method: "JOB", path: "/review" }, async () => {
      initReviewRunMetrics({
        provider: "openai",
        model: "gpt-4o-mini",
        mode: "review",
      });
      logReviewRunCompleted();
      const snapshot = snapshotReviewRunMetrics();
      expect(snapshot?.modelTurnCount).toBe(0);
    });
    const payload = infoSpy.mock.calls.find(([event]) => event === "review_run_completed")?.[1];
    expect(payload).toMatchObject({
      modelTurnCount: 0,
    });
    infoSpy.mockRestore();
  });
});
