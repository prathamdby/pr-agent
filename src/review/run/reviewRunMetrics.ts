import type { AgentRunnerTurn } from "../../agent/providers.ts";
import type { AgentSessionRole } from "../../agent/runtime/types.ts";
import type { PromptCacheBreak } from "../../agent/runtime/promptCachePolicy.ts";
import { isAppError, type AppErrorCode } from "../../errors/appError.ts";
import { classifyFailure, type ClassifiedFailure } from "../../errors/classifiedFailure.ts";
import { logInfo, logWarn, tryUseLogger, type RequestLogger } from "../../evlog.ts";
import type { ReviewPhase, ReviewValidationFailureKind } from "../../settings/index.ts";

const MAX_RECENT_TOOL_ERRORS = 3;
const CACHE_HIT_DROP_BASELINE = 0.5;
const CACHE_HIT_DROP_DELTA = 0.3;
const metricsByLogger = new WeakMap<RequestLogger, MutableReviewRunMetrics>();

const TOOL_FEEDBACK_ERROR_CODES: ReadonlySet<AppErrorCode> = new Set<AppErrorCode>([
  "ask.sensitive_path_blocked",
  "description.validation_failed",
  "pr_workspace.path_traversal",
  "pr_workspace.sensitive_path",
  "pr_workspace.symlink_escape",
  "review.declare_duplicate_validation_failed",
  "review.publish_summary_semantic_validation_failed",
  "review.publish_summary_validation_failed",
  "review.publish_thread_overlap_unanswered",
  "review.publish_thread_validation_failed",
  "review.tool_wrong_phase",
  "tool.input_validation_failed",
  "tool.submit_rejected",
  "triage.commit_fix_duplicate",
  "triage.control_path_blocked",
  "triage.fix_budget_reached",
  "triage.old_text_ambiguous",
  "triage.old_text_not_found",
  "triage.path_exists",
  "triage.path_not_implicated",
  "triage.sensitive_path_blocked",
  "triage.symlink_escape_blocked",
  "triage.unknown_thread",
  "triage.unsafe_new_file_blocked",
  "triage.validation_failed",
  "verification.sensitive_path_blocked",
  "verification.validation_failed",
]);

export function isToolFeedbackError(error: unknown): boolean {
  return isAppError(error) && TOOL_FEEDBACK_ERROR_CODES.has(error.code);
}

export type ReviewMetricEvent =
  | { readonly kind: "phase_enter"; readonly phase: ReviewPhase }
  | {
      readonly kind: "phase_span";
      readonly phase: string;
      readonly durationMs: number;
    }
  | {
      readonly kind: "tool_call";
      readonly name: string;
      readonly ok: boolean;
      readonly feedback?: boolean;
      readonly durationMs?: number;
      readonly resultBytes?: number;
      readonly resultCharacters?: number;
      readonly errorMessage?: string;
      readonly error?: unknown;
    }
  | {
      readonly kind: "session_send_span";
      readonly sendMs: number;
    }
  | {
      readonly kind: "external_failure";
      readonly failure: ClassifiedFailure;
    }
  | {
      readonly kind: "model_turn";
      readonly usage?: {
        readonly estimated: boolean;
        readonly inputTokens?: number;
        readonly outputTokens?: number;
        readonly cacheReadTokens?: number;
        readonly cacheWriteTokens?: number;
        readonly cacheWrite1hTokens?: number;
        readonly totalTokens?: number;
      };
      readonly prompt?: {
        readonly inputCharacters: number;
        readonly inputBytes: number;
      };
    }
  | { readonly kind: "submit_validated"; readonly coercions: readonly string[] }
  | {
      readonly kind: "tool_input_repaired";
      readonly tool: string;
      readonly repairs: readonly string[];
    }
  | {
      readonly kind: "validation_failed";
      readonly failureKind: ReviewValidationFailureKind;
      readonly paths: readonly string[];
    }
  | {
      readonly kind: "anchor_failure";
      readonly count: number;
      readonly files: readonly string[];
    }
  | { readonly kind: "prose_only"; readonly phase: ReviewPhase }
  | { readonly kind: "rate_limit_circuit_opened" }
  | { readonly kind: "token_near_expiry_guard" }
  | { readonly kind: "diff_cache_empty_at_submit" }
  | { readonly kind: "publish_attempted" }
  | {
      readonly kind: "published";
      readonly findingsCount: number;
      readonly severities: readonly string[];
    };

export type ReviewRunMetricsSnapshot = {
  readonly provider: string;
  readonly model: string;
  readonly mode: string;
  readonly startedAtMs: number;
  readonly published: boolean;
  readonly publishAttempts: number;
  readonly publishStepCount: number;
  readonly submitCallCount: number;
  readonly validationFailureCount: number;
  readonly validationFailureKinds: Record<string, number>;
  readonly coercionsApplied: Record<string, number>;
  readonly toolInputRepairs: Record<string, number>;
  readonly anchorFailureCount: number;
  readonly anchorFailureFiles: readonly string[];
  readonly proseOnlyCollapsesByPhase: Record<string, number>;
  readonly phaseRoundCounts: Record<string, number>;
  readonly phaseSpansMs: Record<string, number>;
  readonly rateLimitCircuitOpened: boolean;
  readonly tokenNearExpiryGuardHits: number;
  readonly diffCacheEmptyAtFirstSubmit: boolean;
  readonly toolCallCount: number;
  readonly toolCallErrors: number;
  readonly toolCallFeedback: number;
  readonly lastFailure: ClassifiedFailure | null;
  readonly recentToolErrors: readonly ClassifiedFailure[];
  readonly toolResultBytes: number;
  readonly toolResultCharacters: number;
  readonly modelTurnCount: number;
  readonly cacheBreakSection: PromptCacheBreak["section"] | null;
  readonly cacheBreakByte: number | null;
  readonly cacheBreakSession: AgentSessionRole | null;
  readonly cacheBreakCount: number;
  readonly promptBytes: number;
  readonly promptCharacters: number;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly providerInputTokens: number;
  readonly providerOutputTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly cacheWrite1hTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly cacheWriteAmplification: number | null;
  readonly estimatedTurnCount: number;
  readonly findingsCount: number;
  readonly severities: readonly string[];
  readonly wallClockMs: number;
  readonly lightweight?: boolean;
  readonly specialistOutcomes: Record<string, number>;
  readonly threadBatches: number;
  readonly briefFallback: boolean;
  readonly judgmentDegraded: boolean;
  readonly providerSendMs: number;
  readonly toolMs: number;
  readonly generationMs: number;
  readonly providerOutputTps?: number;
  readonly tokenCoverage: "full_run" | "orchestrator_only";
};

type MutableReviewRunMetrics = {
  provider: string;
  model: string;
  mode: string;
  startedAtMs: number;
  published: boolean;
  publishAttempts: number;
  publishStepCount: number;
  submitCallCount: number;
  validationFailureCount: number;
  validationFailureKinds: Record<string, number>;
  coercionsApplied: Record<string, number>;
  toolInputRepairs: Record<string, number>;
  anchorFailureCount: number;
  anchorFailureFiles: string[];
  proseOnlyCollapsesByPhase: Record<string, number>;
  phaseRoundCounts: Record<string, number>;
  phaseSpansMs: Record<string, number>;
  rateLimitCircuitOpened: boolean;
  tokenNearExpiryGuardHits: number;
  diffCacheEmptyAtFirstSubmit: boolean;
  toolCallCount: number;
  toolCallErrors: number;
  toolCallFeedback: number;
  lastFailure: ClassifiedFailure | null;
  recentToolErrors: ClassifiedFailure[];
  toolResultBytes: number;
  toolResultCharacters: number;
  modelTurnCount: number;
  cacheBreakSection: PromptCacheBreak["section"] | null;
  cacheBreakByte: number | null;
  cacheBreakSession: AgentSessionRole | null;
  cacheBreakCount: number;
  lastTurnCacheHitRate: number | null;
  promptBytes: number;
  promptCharacters: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  providerInputTokens: number;
  providerOutputTokens: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheWrite1hTokens: number | null;
  estimatedTurnCount: number;
  findingsCount: number;
  severities: string[];
  lightweight?: boolean;
  specialistOutcomes: Record<string, number>;
  threadBatches: number;
  briefFallback: boolean;
  judgmentDegraded: boolean;
  toolMs: number;
  providerSendMs: number;
  specialistTokensRecorded: boolean;
};

function createEmptyMetrics(meta: {
  provider: string;
  model: string;
  mode: string;
  startedAtMs?: number;
}): MutableReviewRunMetrics {
  return {
    provider: meta.provider,
    model: meta.model,
    mode: meta.mode,
    startedAtMs:
      typeof meta.startedAtMs === "number" && Number.isFinite(meta.startedAtMs)
        ? meta.startedAtMs
        : Date.now(),
    published: false,
    publishAttempts: 0,
    publishStepCount: 0,
    submitCallCount: 0,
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
    cacheBreakSection: null,
    cacheBreakByte: null,
    cacheBreakSession: null,
    cacheBreakCount: 0,
    lastTurnCacheHitRate: null,
    promptBytes: 0,
    promptCharacters: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    providerInputTokens: 0,
    providerOutputTokens: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheWrite1hTokens: null,
    estimatedTurnCount: 0,
    findingsCount: 0,
    severities: [],
    specialistOutcomes: {},
    threadBatches: 0,
    briefFallback: false,
    judgmentDegraded: false,
    toolMs: 0,
    providerSendMs: 0,
    specialistTokensRecorded: false,
  };
}

function getOrInitMetrics(meta?: {
  provider: string;
  model: string;
  mode: string;
}): MutableReviewRunMetrics | null {
  const logger = tryUseLogger();
  if (!logger) return null;
  const existing = metricsByLogger.get(logger);
  if (existing) return existing;
  if (!meta) return null;
  const created = createEmptyMetrics(meta);
  metricsByLogger.set(logger, created);
  logger.set({ reviewRunMetrics: created });
  return created;
}

function bumpRecord(map: Record<string, number>, key: string, delta = 1) {
  map[key] = (map[key] ?? 0) + delta;
}

function addKnownCacheTotal(current: number | null, delta: number | undefined): number | null {
  if (delta === undefined) return current;
  if (current === null) return delta;
  return current + delta;
}

function recordModelTurnUsage(
  metrics: MutableReviewRunMetrics,
  usage: NonNullable<Extract<ReviewMetricEvent, { kind: "model_turn" }>["usage"]>,
) {
  if (usage.estimated) {
    metrics.estimatedTurnCount += 1;
    metrics.estimatedInputTokens += usage.inputTokens ?? 0;
    metrics.estimatedOutputTokens += usage.outputTokens ?? 0;
  } else {
    metrics.providerInputTokens += usage.inputTokens ?? 0;
    metrics.providerOutputTokens += usage.outputTokens ?? 0;
    metrics.cacheReadTokens = addKnownCacheTotal(metrics.cacheReadTokens, usage.cacheReadTokens);
    metrics.cacheWriteTokens = addKnownCacheTotal(metrics.cacheWriteTokens, usage.cacheWriteTokens);
    metrics.cacheWrite1hTokens = addKnownCacheTotal(
      metrics.cacheWrite1hTokens,
      usage.cacheWrite1hTokens,
    );
    const turnCache = deriveCacheExcellenceMetrics({
      providerInputTokens: usage.inputTokens ?? 0,
      cacheReadTokens: usage.cacheReadTokens ?? null,
      cacheWriteTokens: usage.cacheWriteTokens ?? null,
    });
    if (turnCache.cacheHitRate != null) {
      if (
        metrics.lastTurnCacheHitRate != null &&
        metrics.lastTurnCacheHitRate >= CACHE_HIT_DROP_BASELINE &&
        metrics.lastTurnCacheHitRate - turnCache.cacheHitRate >= CACHE_HIT_DROP_DELTA
      ) {
        logWarn("prompt_cache_degraded", {
          mode: metrics.mode,
          provider: metrics.provider,
          model: metrics.model,
          previousHitRate: metrics.lastTurnCacheHitRate,
          currentHitRate: turnCache.cacheHitRate,
          cacheBreakCount: metrics.cacheBreakCount,
        });
      }
      metrics.lastTurnCacheHitRate = turnCache.cacheHitRate;
    }
  }
}

export function deriveCacheExcellenceMetrics(params: {
  readonly providerInputTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
}): {
  readonly cacheHitRate: number | null;
  readonly cacheWriteAmplification: number | null;
} {
  const denominator =
    params.cacheReadTokens == null
      ? 0
      : params.providerInputTokens + params.cacheReadTokens + (params.cacheWriteTokens ?? 0);
  const cacheHitRate =
    params.cacheReadTokens != null && denominator > 0 ? params.cacheReadTokens / denominator : null;
  const cacheWriteAmplification =
    params.cacheWriteTokens != null
      ? params.cacheWriteTokens / Math.max(params.cacheReadTokens ?? 0, 1)
      : null;
  return {
    cacheHitRate,
    cacheWriteAmplification,
  };
}

export function recordReviewMetric(event: ReviewMetricEvent) {
  const metrics = getOrInitMetrics();
  if (!metrics) return;

  switch (event.kind) {
    case "phase_enter":
      bumpRecord(metrics.phaseRoundCounts, event.phase);
      break;
    case "phase_span":
      bumpRecord(metrics.phaseSpansMs, event.phase, event.durationMs);
      break;
    case "tool_call":
      metrics.toolCallCount += 1;
      if (!event.ok) {
        if (event.feedback) {
          metrics.toolCallFeedback += 1;
        } else {
          metrics.toolCallErrors += 1;
          if (
            event.error !== undefined ||
            (event.errorMessage != null && event.errorMessage.length > 0)
          ) {
            const sourceError =
              event.error !== undefined ? event.error : new Error(event.errorMessage ?? "");
            const failure = classifyFailure(sourceError, {
              toolName: event.name,
              provider: metrics.provider,
              model: metrics.model,
              errorCount: metrics.toolCallErrors,
            });
            metrics.lastFailure = failure;
            metrics.recentToolErrors.push(failure);
            const excess = metrics.recentToolErrors.length - MAX_RECENT_TOOL_ERRORS;
            if (excess > 0) metrics.recentToolErrors.splice(0, excess);
          }
        }
      }
      if (event.durationMs != null) metrics.toolMs += event.durationMs;
      if (event.resultBytes != null) metrics.toolResultBytes += event.resultBytes;
      if (event.resultCharacters != null) {
        metrics.toolResultCharacters += event.resultCharacters;
      }
      break;
    case "session_send_span":
      metrics.providerSendMs += event.sendMs;
      break;
    case "external_failure":
      metrics.lastFailure = {
        ...event.failure,
        errorCount: event.failure.errorCount ?? metrics.toolCallErrors,
      };
      break;
    case "submit_validated":
      for (const rule of event.coercions) {
        bumpRecord(metrics.coercionsApplied, rule);
      }
      break;
    case "tool_input_repaired":
      for (const repair of event.repairs) {
        bumpRecord(metrics.toolInputRepairs, `${event.tool}:${repair}`);
      }
      break;
    case "validation_failed":
      metrics.validationFailureCount += 1;
      bumpRecord(metrics.validationFailureKinds, event.failureKind);
      break;
    case "anchor_failure":
      metrics.anchorFailureCount += event.count;
      for (const file of event.files) {
        if (!metrics.anchorFailureFiles.includes(file)) {
          metrics.anchorFailureFiles.push(file);
        }
      }
      break;
    case "prose_only":
      bumpRecord(metrics.proseOnlyCollapsesByPhase, event.phase);
      break;
    case "rate_limit_circuit_opened":
      metrics.rateLimitCircuitOpened = true;
      break;
    case "token_near_expiry_guard":
      metrics.tokenNearExpiryGuardHits += 1;
      break;
    case "diff_cache_empty_at_submit":
      if (!metrics.diffCacheEmptyAtFirstSubmit) {
        metrics.diffCacheEmptyAtFirstSubmit = true;
      }
      break;
    case "publish_attempted":
      metrics.submitCallCount += 1;
      break;
    case "published":
      metrics.published = true;
      metrics.findingsCount = event.findingsCount;
      metrics.severities = [...event.severities];
      break;
    case "model_turn":
      metrics.modelTurnCount += 1;
      if (event.prompt) {
        metrics.promptBytes += event.prompt.inputBytes;
        metrics.promptCharacters += event.prompt.inputCharacters;
      }
      if (event.usage) recordModelTurnUsage(metrics, event.usage);
      break;
    default: {
      const exhaustive: never = event;
      void exhaustive;
    }
  }
}

export function recordAgentTurnMetrics(
  turn: AgentRunnerTurn,
  opts?: { readonly specialist?: boolean },
) {
  recordReviewMetric({
    kind: "model_turn",
    ...(turn.usage ? { usage: turn.usage } : {}),
    ...(turn.prompt ? { prompt: turn.prompt } : {}),
  });
  if (opts?.specialist) {
    const metrics = getOrInitMetrics();
    if (metrics) metrics.specialistTokensRecorded = true;
  }
}

export async function recordReviewPhaseSpan<T>(phase: string, run: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  try {
    return await run();
  } finally {
    recordReviewMetric({
      kind: "phase_span",
      phase,
      durationMs: Date.now() - startedAt,
    });
  }
}

export function initReviewRunMetrics(meta: {
  provider: string;
  model: string;
  mode: string;
  startedAtMs?: number;
}) {
  const logger = tryUseLogger();
  if (!logger) return;
  const existing = metricsByLogger.get(logger);
  if (existing) return;
  const created = createEmptyMetrics(meta);
  metricsByLogger.set(logger, created);
  logger.set({ reviewRunMetrics: created });
}

export function setReviewRunMetricFields(
  fields: Partial<
    Pick<
      MutableReviewRunMetrics,
      | "published"
      | "publishAttempts"
      | "publishStepCount"
      | "lightweight"
      | "specialistOutcomes"
      | "threadBatches"
      | "briefFallback"
      | "judgmentDegraded"
      | "findingsCount"
      | "submitCallCount"
      | "severities"
    >
  >,
) {
  const metrics = getOrInitMetrics();
  if (!metrics) return;
  if (fields.published !== undefined) metrics.published = fields.published;
  if (fields.publishAttempts !== undefined) metrics.publishAttempts = fields.publishAttempts;
  if (fields.publishStepCount !== undefined) metrics.publishStepCount = fields.publishStepCount;
  if (fields.lightweight !== undefined) metrics.lightweight = fields.lightweight;
  if (fields.specialistOutcomes !== undefined) {
    metrics.specialistOutcomes = { ...fields.specialistOutcomes };
  }
  if (fields.threadBatches !== undefined) metrics.threadBatches = fields.threadBatches;
  if (fields.briefFallback !== undefined) metrics.briefFallback = fields.briefFallback;
  if (fields.judgmentDegraded !== undefined) metrics.judgmentDegraded = fields.judgmentDegraded;
  if (fields.findingsCount !== undefined) metrics.findingsCount = fields.findingsCount;
  if (fields.submitCallCount !== undefined) metrics.submitCallCount = fields.submitCallCount;
  if (fields.severities !== undefined) metrics.severities = [...fields.severities];
}

export function recordPromptCacheBreak(observed: {
  readonly section: PromptCacheBreak["section"];
  readonly byte: number | null;
  readonly session: AgentSessionRole;
}) {
  const metrics = getOrInitMetrics();
  if (!metrics) return;
  if (observed.section !== "append_only") {
    metrics.cacheBreakCount += 1;
    if (metrics.cacheBreakCount > 1) {
      logWarn("prompt_cache_break_repeated", {
        mode: metrics.mode,
        provider: metrics.provider,
        model: metrics.model,
        session: observed.session,
        section: observed.section,
        byte: observed.byte,
        cacheBreakCount: metrics.cacheBreakCount,
        firstBreakSection: metrics.cacheBreakSection,
      });
    }
  }
  if (metrics.cacheBreakSection != null && metrics.cacheBreakSection !== "append_only") return;
  metrics.cacheBreakSection = observed.section;
  metrics.cacheBreakByte = observed.byte;
  metrics.cacheBreakSession = observed.session;
}

export function snapshotReviewRunMetrics(): ReviewRunMetricsSnapshot | null {
  const metrics = getOrInitMetrics();
  if (!metrics) return null;
  const wallClockMs = Date.now() - metrics.startedAtMs;
  const generationMs = Math.max(0, metrics.providerSendMs - metrics.toolMs);
  const cacheExcellence = deriveCacheExcellenceMetrics({
    providerInputTokens: metrics.providerInputTokens,
    cacheReadTokens: metrics.cacheReadTokens,
    cacheWriteTokens: metrics.cacheWriteTokens,
  });
  return {
    provider: metrics.provider,
    model: metrics.model,
    mode: metrics.mode,
    startedAtMs: metrics.startedAtMs,
    published: metrics.published,
    publishAttempts: metrics.publishAttempts,
    publishStepCount: metrics.publishStepCount,
    submitCallCount: metrics.submitCallCount,
    validationFailureCount: metrics.validationFailureCount,
    validationFailureKinds: { ...metrics.validationFailureKinds },
    coercionsApplied: { ...metrics.coercionsApplied },
    toolInputRepairs: { ...metrics.toolInputRepairs },
    anchorFailureCount: metrics.anchorFailureCount,
    anchorFailureFiles: [...metrics.anchorFailureFiles],
    proseOnlyCollapsesByPhase: { ...metrics.proseOnlyCollapsesByPhase },
    phaseRoundCounts: { ...metrics.phaseRoundCounts },
    phaseSpansMs: { ...metrics.phaseSpansMs },
    rateLimitCircuitOpened: metrics.rateLimitCircuitOpened,
    tokenNearExpiryGuardHits: metrics.tokenNearExpiryGuardHits,
    diffCacheEmptyAtFirstSubmit: metrics.diffCacheEmptyAtFirstSubmit,
    toolCallCount: metrics.toolCallCount,
    toolCallErrors: metrics.toolCallErrors,
    toolCallFeedback: metrics.toolCallFeedback,
    lastFailure: metrics.lastFailure,
    recentToolErrors: [...metrics.recentToolErrors],
    toolResultBytes: metrics.toolResultBytes,
    toolResultCharacters: metrics.toolResultCharacters,
    modelTurnCount: metrics.modelTurnCount,
    cacheBreakSection: metrics.cacheBreakSection,
    cacheBreakByte: metrics.cacheBreakByte,
    cacheBreakSession: metrics.cacheBreakSession,
    cacheBreakCount: metrics.cacheBreakCount,
    promptBytes: metrics.promptBytes,
    promptCharacters: metrics.promptCharacters,
    estimatedInputTokens: metrics.estimatedInputTokens,
    estimatedOutputTokens: metrics.estimatedOutputTokens,
    providerInputTokens: metrics.providerInputTokens,
    providerOutputTokens: metrics.providerOutputTokens,
    cacheReadTokens: metrics.cacheReadTokens,
    cacheWriteTokens: metrics.cacheWriteTokens,
    cacheWrite1hTokens: metrics.cacheWrite1hTokens,
    cacheHitRate: cacheExcellence.cacheHitRate,
    cacheWriteAmplification: cacheExcellence.cacheWriteAmplification,
    estimatedTurnCount: metrics.estimatedTurnCount,
    findingsCount: metrics.findingsCount,
    severities: [...metrics.severities],
    wallClockMs,
    specialistOutcomes: { ...metrics.specialistOutcomes },
    threadBatches: metrics.threadBatches,
    briefFallback: metrics.briefFallback,
    judgmentDegraded: metrics.judgmentDegraded,
    providerSendMs: metrics.providerSendMs,
    toolMs: metrics.toolMs,
    generationMs,
    tokenCoverage: metrics.specialistTokensRecorded ? "full_run" : "orchestrator_only",
    ...(generationMs > 0
      ? { providerOutputTps: metrics.providerOutputTokens / (generationMs / 1000) }
      : {}),
    ...(metrics.lightweight !== undefined ? { lightweight: metrics.lightweight } : {}),
  };
}

export function logFeatureRunCompleted(event: string, extra?: Record<string, unknown>) {
  const snapshot = snapshotReviewRunMetrics();
  if (!snapshot) {
    if (extra) logInfo(event, extra);
    return;
  }
  logInfo(event, { ...snapshot, ...extra });
}

export function logReviewRunCompleted(extra?: Record<string, unknown>) {
  const snapshot = snapshotReviewRunMetrics();
  if (!snapshot) return;
  logInfo("review_run_completed", { ...snapshot, ...extra });
}

export function recordClassifiedFailure(failure: ClassifiedFailure) {
  recordReviewMetric({ kind: "external_failure", failure });
}
