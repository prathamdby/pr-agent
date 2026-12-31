import type { Usage } from "@earendil-works/pi-ai";
import { AppError, isAppError, type AppErrorCode } from "../errors/appError.ts";
import { isRecord } from "../util/typeGuards.ts";
import type { AgentSessionRole } from "./runtime/types.ts";

export function combineAbortSignals(signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal {
  const defined = signals.filter((signal): signal is AbortSignal => signal != null);
  const [first] = defined;
  if (first == null) return new AbortController().signal;
  if (defined.length === 1) return first;
  return AbortSignal.any(defined);
}

export type AgentRunnerUsageMetadata = {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cacheWrite1hTokens?: number;
  readonly totalTokens?: number;
  readonly estimated: boolean;
};

export type AgentRunnerPromptMetadata = {
  readonly inputCharacters: number;
  readonly inputBytes: number;
};

export type TurnEnd = "completed" | "output_limit" | "tool_budget";

export type AgentRunnerTurn = {
  readonly text: string;
  readonly end: TurnEnd;
  readonly usage?: AgentRunnerUsageMetadata;
  readonly prompt?: AgentRunnerPromptMetadata;
};

export type AgentToolCallContext = {
  readonly signal: AbortSignal;
  readonly toolCallId: string;
  readonly role?: AgentSessionRole;
  readonly provider?: string;
  readonly model?: string;
  readonly nestedInCodemode?: boolean;
  readonly stageCodemodeCommit?: (key: string, commit: () => void) => void;
};

export type AgentRunnerToolExecutor = (
  args: Record<string, unknown>,
  ctx?: AgentToolCallContext,
) => Promise<unknown>;

export function promptMetadataFromText(text: string): AgentRunnerPromptMetadata {
  return {
    inputCharacters: text.length,
    inputBytes: Buffer.byteLength(text, "utf8"),
  };
}

type ProviderUsageInput = Omit<Usage, "cacheRead" | "cacheWrite"> & {
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
};

export function exactUsageFromProviderUsage(
  usage: ProviderUsageInput | undefined,
): AgentRunnerUsageMetadata | undefined {
  if (usage == null || !(usage.totalTokens > 0 || usage.input > 0 || usage.output > 0)) {
    return undefined;
  }
  return {
    estimated: false,
    inputTokens: usage.input,
    outputTokens: usage.output,
    ...(usage.cacheRead != null ? { cacheReadTokens: usage.cacheRead } : {}),
    ...(usage.cacheWrite != null ? { cacheWriteTokens: usage.cacheWrite } : {}),
    ...(usage.cacheWrite1h != null ? { cacheWrite1hTokens: usage.cacheWrite1h } : {}),
    totalTokens: usage.totalTokens,
  };
}

function mergeOptionalCount(left?: number, right?: number): number | undefined {
  if (left === undefined && right === undefined) return undefined;
  return (left ?? 0) + (right ?? 0);
}

export function mergeExactUsage(
  left: AgentRunnerUsageMetadata | undefined,
  right: AgentRunnerUsageMetadata | undefined,
): AgentRunnerUsageMetadata | undefined {
  if (!left) return right;
  if (!right) return left;
  const cacheReadTokens = mergeOptionalCount(left.cacheReadTokens, right.cacheReadTokens);
  const cacheWriteTokens = mergeOptionalCount(left.cacheWriteTokens, right.cacheWriteTokens);
  const cacheWrite1hTokens = mergeOptionalCount(left.cacheWrite1hTokens, right.cacheWrite1hTokens);
  return {
    estimated: false,
    inputTokens: mergeOptionalCount(left.inputTokens, right.inputTokens),
    outputTokens: mergeOptionalCount(left.outputTokens, right.outputTokens),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens } : {}),
    totalTokens: mergeOptionalCount(left.totalTokens, right.totalTokens),
  };
}

export type ProviderErrorKind =
  | "auth"
  | "quota"
  | "billing"
  | "rate_limit"
  | "timeout"
  | "cancelled"
  | "unknown";

export type ProviderAppErrorKind =
  | "billing_exhausted"
  | "auth_failed"
  | "rate_limited"
  | "request_failed";

export type ProviderBillingReason =
  | "http_402"
  | "credit_balance"
  | "insufficient_quota"
  | "usage_limit"
  | "billing_limit";

export type StructuredProviderErrorInput = {
  readonly httpStatus?: number;
  readonly providerErrorCode?: string;
  readonly providerErrorType?: string;
  readonly message: string;
  readonly provider?: string;
  readonly model?: string;
};

export type ClassifiedProviderFailure = {
  readonly appErrorKind: ProviderAppErrorKind;
  readonly errorKind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly providerErrorCode?: string;
  readonly billingReason?: ProviderBillingReason;
};

const CANCEL_ABORT_CODES: Partial<Record<AppErrorCode, true>> = {
  "agent.session_aborted": true,
  "review.specialist_aborted": true,
};

const BILLING_ERROR_CODES: Partial<Record<AppErrorCode, true>> = {
  "provider.billing_exhausted": true,
};

const AUTH_ERROR_CODES: Partial<Record<AppErrorCode, true>> = {
  "provider.auth_failed": true,
};

const FATAL_PROVIDER_ERROR_CODES: Partial<Record<AppErrorCode, true>> = {
  "provider.billing_exhausted": true,
  "provider.auth_failed": true,
};

const NON_RETRYABLE_PROVIDER_ERROR_CODES: Partial<Record<AppErrorCode, true>> = {
  "provider.billing_exhausted": true,
  "provider.auth_failed": true,
  "provider.refusal": true,
  "provider.model_not_found": true,
  "provider.missing_tool_executor": true,
};

const BILLING_CODE_TOKENS: Record<string, true> = {
  payment_required: true,
  billing_hard_limit_reached: true,
  billing_not_active: true,
  billing_error: true,
  credit_balance_too_low: true,
  insufficient_balance: true,
};

const QUOTA_CODE_TOKENS: Record<string, true> = {
  insufficient_quota: true,
  insufficient_credits: true,
  quota_exceeded: true,
  gousagelimiterror: true,
  freeusagelimiterror: true,
  subscription_sharing_usage_limit_exceeded: true,
  subscription_sharing_workplace_individual_usage_limit_exceeded: true,
};

const AUTH_CODE_TOKENS: Record<string, true> = {
  invalid_api_key: true,
  authentication_error: true,
  permission_error: true,
  unauthorized: true,
  api_key_invalid: true,
};

const RATE_LIMIT_CODE_TOKENS: Record<string, true> = {
  rate_limit_exceeded: true,
  rate_limit_error: true,
  resource_exhausted: true,
  too_many_requests: true,
  throttling_exception: true,
  slow_down: true,
};

const CONTEXT_OVERFLOW_RE =
  /context_length_exceeded|maximum context length|prompt is too long|input is too long|too many tokens|exceeds? the context window|max(?:imum)? token limit/i;

const PAYMENT_REQUIRED_RE = /payment required|payment_required/i;

const BILLING_PHRASE_RE =
  /credit balance is too low|your credit balance|billing hard limit|billing_not_active|check your plan and billing|billing account|billing disabled|billing not enabled|billing limit|spend(?:ing)? limit reached|monthly spend limit|add a payment method|upgrade your billing|account is not active/i;

const QUOTA_EXHAUSTION_RE =
  /insufficient_quota|exceeded your current quota|quota exceeded|insufficient credits|out of credits|no credits remaining|not enough credits|credits? (?:exhausted|depleted)|balance (?:is zero|depleted|too low)|insufficient balance|out of budget|budget exceeded|monthly usage limit|usage limit reached|available balance.*(?:insufficient|low|zero|depleted)|purchase more credits|add more credits|top up.*(?:credit|balance)/i;

const RATE_LIMIT_PHRASE_RE =
  /rate[ _-]limit|too many requests|secondary rate|resource_exhausted|throttl|requests per (?:minute|second|day)|tokens per (?:minute|second)/i;

const AUTH_PHRASE_RE =
  /no api key for provider|invalid[_ ]api[_ ]key|incorrect api key|invalid x-api-key|api key not valid|api_key_invalid|authentication(?:_error| failed)|bad credentials|\bunauthorized\b|\bforbidden\b/i;

const TIMEOUT_PHRASE_RE = /timeout|timed out|deadline exceeded|stalled/i;

function validHttpStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function normalizedCodeToken(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(trimmed)
    ? trimmed
    : undefined;
}

type EmbeddedProviderError = {
  readonly status?: number;
  readonly code?: string;
  readonly type?: string;
};

function extractEmbeddedProviderError(message: string): EmbeddedProviderError {
  const start = message.indexOf("{");
  if (start < 0) return {};
  const end = message.lastIndexOf("}");
  if (end <= start) return {};
  const slice = message.slice(start, end + 1);
  if (slice.length > 16_384) return {};
  try {
    const parsed: unknown = JSON.parse(slice);
    if (!isRecord(parsed)) return {};
    const inner = isRecord(parsed.error) ? parsed.error : parsed;
    const rawCode = inner.code ?? parsed.code;
    const rawType = inner.type ?? parsed.type;
    const rawStatus = inner.status ?? parsed.status;
    const numericCode =
      typeof rawCode === "number" && rawCode >= 400 && rawCode <= 599 ? rawCode : undefined;
    const status = validHttpStatus(rawStatus) ?? validHttpStatus(numericCode);
    const code =
      normalizedCodeToken(typeof rawCode === "string" ? rawCode : undefined) ??
      normalizedCodeToken(typeof rawStatus === "string" ? rawStatus : undefined) ??
      (typeof rawCode === "number" && (rawCode < 400 || rawCode > 599)
        ? normalizedCodeToken(rawCode)
        : undefined);
    const type = normalizedCodeToken(rawType);
    return {
      ...(status !== undefined ? { status } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(type !== undefined ? { type } : {}),
    };
  } catch {
    return {};
  }
}

export function providerErrorHttpStatus(error: unknown): number | undefined {
  if (isAppError(error)) {
    return validHttpStatus(error.context.httpStatus) ?? validHttpStatus(error.context.status);
  }
  if (!isRecord(error)) return undefined;
  const direct = validHttpStatus(error.status) ?? validHttpStatus(error.statusCode);
  if (direct !== undefined) return direct;
  if (isRecord(error.response)) return validHttpStatus(error.response.status);
  return undefined;
}

export function classifyHttpStatusErrorKind(status: number): string {
  if (status === 402) return "billing";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status === 409) return "conflict";
  if (status === 503 || status === 529) return "overloaded";
  if (status >= 500) return "server_error";
  return "http_error";
}

export function classifyProviderFailure(
  input: StructuredProviderErrorInput,
): ClassifiedProviderFailure {
  const embedded = extractEmbeddedProviderError(input.message);
  const httpStatus = validHttpStatus(input.httpStatus) ?? embedded.status;
  const providerErrorCode = normalizedCodeToken(input.providerErrorCode) ?? embedded.code;
  const providerErrorType = normalizedCodeToken(input.providerErrorType) ?? embedded.type;
  const codeTokens: string[] = [];
  if (providerErrorCode !== undefined) codeTokens.push(providerErrorCode.toLowerCase());
  if (providerErrorType !== undefined) {
    const lowerType = providerErrorType.toLowerCase();
    if (!codeTokens.includes(lowerType)) codeTokens.push(lowerType);
  }
  const lower = input.message.toLowerCase();
  const base = {
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(providerErrorCode !== undefined ? { providerErrorCode } : {}),
  };

  if (httpStatus === 402) {
    return {
      ...base,
      appErrorKind: "billing_exhausted",
      errorKind: "billing",
      retryable: false,
      billingReason: "http_402",
    };
  }

  for (const token of codeTokens) {
    if (Object.hasOwn(BILLING_CODE_TOKENS, token)) {
      return {
        ...base,
        appErrorKind: "billing_exhausted",
        errorKind: "billing",
        retryable: false,
        billingReason:
          token === "credit_balance_too_low" || token === "insufficient_balance"
            ? "credit_balance"
            : token === "payment_required"
              ? "http_402"
              : "billing_limit",
      };
    }
  }

  const hasRateLimitCode = codeTokens.some((token) => Object.hasOwn(RATE_LIMIT_CODE_TOKENS, token));
  for (const token of codeTokens) {
    if (token === "1308" && /usage|limit|quota|credit|balance|billing/.test(lower)) {
      return {
        ...base,
        appErrorKind: "billing_exhausted",
        errorKind: "quota",
        retryable: false,
        billingReason: "usage_limit",
      };
    }
    if (
      Object.hasOwn(QUOTA_CODE_TOKENS, token) &&
      !(token === "quota_exceeded" && hasRateLimitCode)
    ) {
      return {
        ...base,
        appErrorKind: "billing_exhausted",
        errorKind: "quota",
        retryable: false,
        billingReason:
          token.includes("usage_limit") || token.includes("usagelimit")
            ? "usage_limit"
            : "insufficient_quota",
      };
    }
  }

  const contextOverflow = CONTEXT_OVERFLOW_RE.test(lower);
  if (!contextOverflow) {
    if (PAYMENT_REQUIRED_RE.test(lower) || (httpStatus === undefined && /\b402\b/.test(lower))) {
      return {
        ...base,
        appErrorKind: "billing_exhausted",
        errorKind: "billing",
        retryable: false,
        billingReason: "http_402",
      };
    }
    if (BILLING_PHRASE_RE.test(lower)) {
      return {
        ...base,
        appErrorKind: "billing_exhausted",
        errorKind: "billing",
        retryable: false,
        billingReason: /credit balance/.test(lower) ? "credit_balance" : "billing_limit",
      };
    }
    if (QUOTA_EXHAUSTION_RE.test(lower) && !hasRateLimitCode) {
      return {
        ...base,
        appErrorKind: "billing_exhausted",
        errorKind: "quota",
        retryable: false,
        billingReason: /usage limit/.test(lower) ? "usage_limit" : "insufficient_quota",
      };
    }
  }

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    codeTokens.some((token) => Object.hasOwn(AUTH_CODE_TOKENS, token)) ||
    AUTH_PHRASE_RE.test(lower) ||
    (httpStatus === undefined && /\b401\b|\b403\b/.test(lower))
  ) {
    return {
      ...base,
      appErrorKind: "auth_failed",
      errorKind: "auth",
      retryable: false,
    };
  }

  if (
    httpStatus === 429 ||
    hasRateLimitCode ||
    RATE_LIMIT_PHRASE_RE.test(lower) ||
    (httpStatus === undefined && /\b429\b/.test(lower))
  ) {
    return {
      ...base,
      appErrorKind: "rate_limited",
      errorKind: "rate_limit",
      retryable: true,
    };
  }

  if (httpStatus === 408 || httpStatus === 504 || TIMEOUT_PHRASE_RE.test(lower)) {
    return {
      ...base,
      appErrorKind: "request_failed",
      errorKind: "timeout",
      retryable: true,
    };
  }

  return {
    ...base,
    appErrorKind: "request_failed",
    errorKind: "unknown",
    retryable: httpStatus === 409 || (httpStatus !== undefined && httpStatus >= 500),
  };
}

export function createProviderAppError(
  input: StructuredProviderErrorInput & { readonly cause?: unknown },
): AppError {
  const classified = classifyProviderFailure(input);
  return new AppError({
    domain: "provider",
    kind: classified.appErrorKind,
    message: input.message,
    context: {
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
      ...(classified.providerErrorCode !== undefined
        ? { providerErrorCode: classified.providerErrorCode }
        : {}),
      ...(classified.billingReason !== undefined
        ? { billingReason: classified.billingReason }
        : {}),
      ...(classified.appErrorKind === "billing_exhausted" && classified.errorKind === "quota"
        ? { providerErrorKind: "quota" }
        : {}),
    },
    ...(input.cause !== undefined ? { cause: input.cause } : {}),
  });
}

export function isCancelAbortError(error: unknown): boolean {
  return isAppError(error) && CANCEL_ABORT_CODES[error.code] === true;
}

export function isProviderRefusalError(error: unknown): boolean {
  return isAppError(error) && error.code === "provider.refusal";
}

export function findProviderAppError(
  error: unknown,
  codes: Partial<Record<AppErrorCode, true>>,
): AppError | undefined {
  let cur: unknown = error;
  for (let depth = 0; cur != null && depth < 6; depth += 1) {
    if (isAppError(cur) && codes[cur.code] === true) return cur;
    cur = cur instanceof Error ? cur.cause : undefined;
  }
  return undefined;
}

export function findFatalProviderError(error: unknown): AppError | undefined {
  return findProviderAppError(error, FATAL_PROVIDER_ERROR_CODES);
}

export function isProviderBillingExhaustedError(error: unknown): boolean {
  return findProviderAppError(error, BILLING_ERROR_CODES) !== undefined;
}

export function isProviderAuthFailedError(error: unknown): boolean {
  return findProviderAppError(error, AUTH_ERROR_CODES) !== undefined;
}

export function isNonRetryableProviderError(error: unknown): boolean {
  return findProviderAppError(error, NON_RETRYABLE_PROVIDER_ERROR_CODES) !== undefined;
}

export function classifyProviderError(error: unknown): ProviderErrorKind {
  if (isCancelAbortError(error)) return "cancelled";
  if (isAppError(error)) {
    if (error.code === "review.specialist_timeout") return "timeout";
    if (error.domain !== "provider") return "unknown";
    if (error.code === "provider.billing_exhausted") {
      return error.context.providerErrorKind === "quota" ? "quota" : "billing";
    }
    if (error.code === "provider.auth_failed") return "auth";
    if (error.code === "provider.rate_limited") return "rate_limit";
    if (error.code !== "provider.request_failed") return "unknown";
    return classifyProviderFailure({
      httpStatus: providerErrorHttpStatus(error),
      message: error.message,
    }).errorKind;
  }
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return classifyProviderFailure({
    httpStatus: providerErrorHttpStatus(error),
    message,
  }).errorKind;
}
