import { describe, expect, it } from "vitest";
import {
  degradedReasonFromReviewFlags,
  degradedReasonsFromReviewFlags,
  reviewWorkOutcome,
  workFailureReasonFromClassified,
} from "../src/analytics/workCompleted.ts";
import type { ReviewRunMetricsSnapshot } from "../src/review/run/reviewRunMetrics.ts";

function snapshot(overrides: Partial<ReviewRunMetricsSnapshot> = {}): ReviewRunMetricsSnapshot {
  return {
    provider: "openai",
    model: "test",
    mode: "review",
    startedAtMs: Date.parse("2026-01-01T00:00:10.000Z"),
    published: true,
    publishAttempts: 0,
    publishStepCount: 5,
    submitCallCount: 1,
    validationFailureCount: 0,
    validationFailureKinds: {},
    coercionsApplied: {},
    toolInputRepairs: {},
    anchorFailureCount: 0,
    anchorFailureFiles: [],
    proseOnlyCollapsesByPhase: {},
    phaseRoundCounts: {},
    phaseSpansMs: {},
    rateLimitCircuitOpened: false,
    tokenNearExpiryGuardHits: 0,
    diffCacheEmptyAtFirstSubmit: false,
    toolCallCount: 0,
    toolCallErrors: 0,
    toolCallFeedback: 0,
    lastFailure: null,
    recentToolErrors: [],
    toolResultBytes: 0,
    toolResultCharacters: 0,
    modelTurnCount: 0,
    promptBytes: 0,
    promptCharacters: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    providerInputTokens: 0,
    providerOutputTokens: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheWrite1hTokens: null,
    cacheHitRate: null,
    cacheWriteAmplification: null,
    estimatedTurnCount: 0,
    findingsCount: 0,
    severities: [],
    wallClockMs: 60_000,
    specialistOutcomes: { report: 4 },
    threadBatches: 0,
    briefFallback: false,
    judgmentDegraded: false,
    cacheBreakSection: null,
    cacheBreakByte: null,
    cacheBreakSession: null,
    cacheBreakCount: 0,
    providerSendMs: 0,
    toolMs: 0,
    generationMs: 0,
    tokenCoverage: "orchestrator_only",
    ...overrides,
  };
}

describe("reviewWorkOutcome", () => {
  it("returns every supported outcome", () => {
    expect(reviewWorkOutcome({ published: false, publishSuperseded: true })).toBe("superseded");
    expect(reviewWorkOutcome({ published: true, lightweight: true })).toBe("lightweight");
    expect(reviewWorkOutcome({ published: false, lightweight: true })).toBe("lightweight");
    expect(reviewWorkOutcome({ published: false })).toBe("failed");
    expect(
      reviewWorkOutcome({
        published: true,
        publishAttempts: 0,
        snapshot: snapshot({ toolCallErrors: 1 }),
      }),
    ).toBe("degraded");
    expect(reviewWorkOutcome({ published: true, publishAttempts: 0, snapshot: snapshot() })).toBe(
      "published",
    );
  });

  it("does not treat a clean four-report publish as degraded", () => {
    expect(
      reviewWorkOutcome({
        published: true,
        publishAttempts: 0,
        snapshot: snapshot({ publishStepCount: 5, specialistOutcomes: { report: 4 } }),
      }),
    ).toBe("published");
    expect(
      degradedReasonFromReviewFlags({
        publishAttempts: 0,
        snapshot: snapshot({ publishStepCount: 5 }),
      }),
    ).toBeNull();
  });

  it("ranks judgment_degraded after publish_retry and before brief_fallback", () => {
    const both = snapshot({ judgmentDegraded: true, briefFallback: true });
    expect(degradedReasonFromReviewFlags({ publishAttempts: 0, snapshot: both })).toBe(
      "judgment_degraded",
    );
    expect(degradedReasonFromReviewFlags({ publishAttempts: 1, snapshot: both })).toBe(
      "publish_retry",
    );
    expect(
      degradedReasonFromReviewFlags({
        publishAttempts: 0,
        snapshot: snapshot({ briefFallback: true }),
      }),
    ).toBe("brief_fallback");
    expect(
      reviewWorkOutcome({
        published: true,
        publishAttempts: 0,
        snapshot: snapshot({ judgmentDegraded: true }),
      }),
    ).toBe("degraded");
  });

  it("does not degrade a published review for recoverable toolCallFeedback", () => {
    const snap = snapshot({ toolCallCount: 5, toolCallFeedback: 2, toolCallErrors: 0 });
    expect(degradedReasonFromReviewFlags({ publishAttempts: 0, snapshot: snap })).toBeNull();
    expect(reviewWorkOutcome({ published: true, publishAttempts: 0, snapshot: snap })).toBe(
      "published",
    );
  });

  it("treats recovery publishes as publish_retry", () => {
    expect(
      reviewWorkOutcome({
        published: true,
        publishAttempts: 1,
        snapshot: snapshot({ publishStepCount: 5 }),
      }),
    ).toBe("degraded");
    expect(degradedReasonFromReviewFlags({ publishAttempts: 1, snapshot: snapshot() })).toBe(
      "publish_retry",
    );
  });

  it("collects all active degradation reasons in priority order", () => {
    const compound = snapshot({
      judgmentDegraded: true,
      briefFallback: true,
      rateLimitCircuitOpened: true,
      validationFailureCount: 2,
      toolCallErrors: 1,
    });
    expect(degradedReasonsFromReviewFlags({ publishAttempts: 1, snapshot: compound })).toEqual([
      "publish_retry",
      "judgment_degraded",
      "brief_fallback",
      "rate_limit_circuit",
      "validation_failure",
      "tool_call_error",
    ]);
    expect(degradedReasonsFromReviewFlags({ publishAttempts: 0, snapshot: snapshot() })).toEqual(
      [],
    );
  });
});

describe("workFailureReasonFromClassified", () => {
  it("keeps only bounded classified failure fields", () => {
    const failure = workFailureReasonFromClassified({
      failureDomain: "provider",
      errorKind: "quota",
      errorMessage: "Insufficient credits at /tmp/secret.ts https://example.com/err",
      phase: "synthesis",
    });
    expect(failure).toEqual({
      failureDomain: "provider",
      errorKind: "quota",
      providerErrorKind: "quota",
      phase: "synthesis",
      errorMessage: "Insufficient credits at /tmp/secret.ts https://example.com/err",
    });
    expect(failure).not.toHaveProperty("httpStatus");
    expect(failure).not.toHaveProperty("requestPath");
  });

  it("omits unsafe phase text from the work failure reason", () => {
    const classified = {
      failureDomain: "github" as const,
      errorKind: "rate_limit" as const,
      errorMessage: "API rate limit exceeded",
      phase: "/tmp/secret.ts",
    };
    expect(workFailureReasonFromClassified(classified)).toEqual({
      failureDomain: "github",
      errorKind: "rate_limit",
      errorMessage: "API rate limit exceeded",
    });
  });
});
