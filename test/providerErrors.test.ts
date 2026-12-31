import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors/appError.ts";
import {
  classifyProviderError,
  classifyProviderFailure,
  createProviderAppError,
  isNonRetryableProviderError,
  isProviderAuthFailedError,
  isProviderBillingExhaustedError,
} from "../src/agent/providers.ts";

describe("classifyProviderError", () => {
  it("classifies auth failures", () => {
    expect(classifyProviderError(new Error("401 Unauthorized"))).toBe("auth");
  });

  it("classifies rate limits", () => {
    expect(classifyProviderError(new Error("429 rate limit exceeded"))).toBe("rate_limit");
  });

  it("classifies quota failures", () => {
    expect(classifyProviderError(new Error("quota exceeded"))).toBe("quota");
  });

  it("classifies insufficient credits as quota", () => {
    expect(classifyProviderError(new Error("Insufficient credits for model"))).toBe("quota");
  });

  it("classifies out of credits / balance as quota", () => {
    expect(classifyProviderError(new Error("out of credits: balance is zero"))).toBe("quota");
  });

  it("classifies billing failures", () => {
    expect(classifyProviderError(new Error("payment required"))).toBe("billing");
  });

  it("classifies 402 payment_required as billing", () => {
    expect(classifyProviderError(new Error("402 Payment Required: balance depleted"))).toBe(
      "billing",
    );
  });

  it("classifies timeouts", () => {
    expect(classifyProviderError(new Error("request timed out"))).toBe("timeout");
  });

  it("classifies host-signal abort as cancelled, not timeout", () => {
    expect(
      classifyProviderError(
        new AppError({ domain: "agent", kind: "session_aborted", message: "Session aborted" }),
      ),
    ).toBe("cancelled");
    expect(
      classifyProviderError(
        new AppError({
          domain: "review",
          kind: "specialist_aborted",
          message: "Specialist run aborted by external signal",
        }),
      ),
    ).toBe("cancelled");
  });

  it("returns unknown for unclassified errors", () => {
    expect(classifyProviderError(new Error("something else"))).toBe("unknown");
  });

  it("does not classify structured internal or GitHub failures from ambiguous wording", () => {
    expect(
      classifyProviderError(
        new AppError({
          domain: "operation_intent",
          kind: "mutation_outcome_unknown",
          message: "Automatic retry is forbidden",
        }),
      ),
    ).toBe("unknown");
    expect(
      classifyProviderError(
        new AppError({
          domain: "github",
          kind: "review_check_lookup_incomplete",
          message: "401 Unauthorized",
        }),
      ),
    ).toBe("unknown");
  });

  it("still classifies messages within a typed provider domain", () => {
    expect(
      classifyProviderError(
        new AppError({
          domain: "provider",
          kind: "request_failed",
          message: "Insufficient credits",
        }),
      ),
    ).toBe("quota");
  });

  it("classifies HTTP 402 without status text in message as billing_exhausted", () => {
    const classified = classifyProviderFailure({
      httpStatus: 402,
      message: '{"error":{"message":"Account disabled"}}',
      provider: "google",
      model: "gemini-2.5-pro",
    });
    expect(classified).toEqual({
      appErrorKind: "billing_exhausted",
      errorKind: "billing",
      retryable: false,
      httpStatus: 402,
      billingReason: "http_402",
    });
  });

  it("distinguishes OpenAI 429 insufficient_quota from transient 429 rate_limit_exceeded", () => {
    const quota = classifyProviderFailure({
      httpStatus: 429,
      message:
        '429 {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}',
      provider: "openai",
      model: "gpt-4o",
    });
    expect(quota).toMatchObject({
      appErrorKind: "billing_exhausted",
      errorKind: "quota",
      retryable: false,
      httpStatus: 429,
      providerErrorCode: "insufficient_quota",
      billingReason: "insufficient_quota",
    });

    const rateLimit = classifyProviderFailure({
      httpStatus: 429,
      message:
        '429 {"error":{"message":"Rate limit reached for gpt-4o in organization org-1 on tokens per min","type":"tokens","code":"rate_limit_exceeded"}}',
      provider: "openai",
      model: "gpt-4o",
    });
    expect(rateLimit).toMatchObject({
      appErrorKind: "rate_limited",
      errorKind: "rate_limit",
      retryable: true,
      httpStatus: 429,
      providerErrorCode: "rate_limit_exceeded",
    });
  });

  it("keeps generic Google 429 RESOURCE_EXHAUSTED transient while classifying Anthropic 400 credit balance as billing_exhausted", () => {
    const googleRate = classifyProviderFailure({
      httpStatus: 429,
      message:
        '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}',
      provider: "google",
      model: "gemini-2.5-pro",
    });
    expect(googleRate).toMatchObject({
      appErrorKind: "rate_limited",
      errorKind: "rate_limit",
      retryable: true,
      httpStatus: 429,
    });

    const anthropicCredit = classifyProviderFailure({
      httpStatus: 400,
      message:
        '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}',
      provider: "anthropic",
      model: "claude-sonnet-4",
    });
    expect(anthropicCredit).toMatchObject({
      appErrorKind: "billing_exhausted",
      errorKind: "billing",
      retryable: false,
      httpStatus: 400,
      billingReason: "credit_balance",
    });
  });

  it("does not misclassify 500 request IDs containing 402 or context overflow as billing_exhausted", () => {
    expect(
      classifyProviderFailure({
        httpStatus: 500,
        message: "Internal error request 402 failed",
      }),
    ).toMatchObject({
      appErrorKind: "request_failed",
      errorKind: "unknown",
      retryable: true,
      httpStatus: 500,
    });

    expect(
      classifyProviderFailure({
        httpStatus: 400,
        message: "This model's maximum context length is 128000 tokens (prompt is too long)",
      }),
    ).toMatchObject({
      appErrorKind: "request_failed",
      errorKind: "unknown",
      retryable: false,
      httpStatus: 400,
    });
  });

  it("walks wrapped cause chains for typed provider billing and auth predicates", () => {
    const billing = createProviderAppError({
      httpStatus: 402,
      message: "402 Payment Required: insufficient credits",
      provider: "openrouter",
      model: "openai/gpt-4o",
    });
    const wrappedBilling = new AppError({
      domain: "review",
      kind: "specialist_failed",
      message: "correctness specialist failed after 1 attempt(s)",
      cause: billing,
    });
    expect(billing.code).toBe("provider.billing_exhausted");
    expect(billing.context.httpStatus).toBe(402);
    expect(classifyProviderError(billing)).toBe("billing");
    expect(isProviderBillingExhaustedError(wrappedBilling)).toBe(true);
    expect(isNonRetryableProviderError(wrappedBilling)).toBe(true);
    expect(isProviderAuthFailedError(wrappedBilling)).toBe(false);

    const auth = createProviderAppError({
      httpStatus: 401,
      message: "401 Unauthorized: invalid_api_key",
      provider: "openai",
      model: "gpt-4o",
    });
    expect(auth.code).toBe("provider.auth_failed");
    expect(classifyProviderError(auth)).toBe("auth");
    expect(isProviderAuthFailedError(auth)).toBe(true);
    expect(isNonRetryableProviderError(auth)).toBe(true);
  });
});
