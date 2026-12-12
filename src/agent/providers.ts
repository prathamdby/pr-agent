import type { Usage } from "@earendil-works/pi-ai";
import { isAppError, type AppErrorCode } from "../errors/appError.ts";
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

const CANCEL_ABORT_CODES = new Set<AppErrorCode>([
  "agent.session_aborted",
  "review.specialist_aborted",
]);

export function isCancelAbortError(error: unknown): boolean {
  return isAppError(error) && CANCEL_ABORT_CODES.has(error.code);
}

export function isProviderRefusalError(error: unknown): boolean {
  return isAppError(error) && error.code === "provider.refusal";
}

export function classifyProviderError(error: unknown): ProviderErrorKind {
  if (isCancelAbortError(error)) return "cancelled";
  if (isAppError(error) && error.code === "review.specialist_timeout") return "timeout";
  if (isAppError(error) && error.domain !== "provider") return "unknown";
  const text =
    error instanceof Error
      ? `${error.name} ${error.message}`.toLowerCase()
      : String(error).toLowerCase();
  if (
    /\b401\b|\b403\b|unauthorized|forbidden|invalid api key|authentication|bad credentials/.test(
      text,
    )
  ) {
    return "auth";
  }
  if (/\b429\b|rate limit|too many requests|secondary rate/.test(text)) return "rate_limit";
  if (/billing|payment required|payment_required|\b402\b|subscription|plan limit/.test(text)) {
    return "billing";
  }
  if (
    /quota|insufficient credits|out of credits|usage limit|token limit exceeded|\bcredits?\b|\bbalance\b/.test(
      text,
    )
  ) {
    return "quota";
  }
  if (/timeout|timed out|deadline exceeded|hang|stalled/.test(text)) return "timeout";
  return "unknown";
}
