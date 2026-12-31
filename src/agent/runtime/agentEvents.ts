import type { Pool, PoolClient } from "pg";
import type { Config } from "../../settings/index.ts";
import {
  llmSpanFromSession,
  publishSpanFromContext,
  projectWorkSpanToAgentEventRow,
  type WorkSpan,
} from "../../analytics/workSpan.ts";
import { recordExecutionSpan } from "../../traces/recorder.ts";
import {
  safeAppendAgentEvents,
  type AgentEventInsertRow,
} from "../../agentWork/agentEventsRepository.ts";
import { errorCode } from "../../errors/appError.ts";
import { logWarn } from "../../evlog.ts";
import { sanitizeLogMessage, sanitizeTelemetryString } from "../../security/redact.ts";
import { isPlainObject, nonEmptyString } from "../../util/typeGuards.ts";
import type { FindingSource } from "../../review/orchestrator/orchestratorTypes.ts";
import type { TurnEnd } from "../providers.ts";
import type { AgentSessionPhase, AgentSessionRole } from "./types.ts";

type TokenCounts = {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cacheWrite1hTokens?: number;
  readonly totalTokens?: number;
};

type BaseEvent = {
  readonly role: AgentSessionRole;
  readonly provider: string;
  readonly model: string;
  readonly traceSpanId?: string;
  readonly sessionId?: string;
  readonly generationId?: string;
  readonly specialistId?: string;
};

export type AgentLifecycleEvent = BaseEvent &
  (
    | { readonly kind: "turn"; readonly phase: AgentSessionPhase; readonly checkpointId: string }
    | {
        readonly kind: "tool";
        readonly phase?: AgentSessionPhase;
        readonly checkpointId?: string;
        readonly toolName: string;
        readonly ok?: boolean;
      }
    | {
        readonly kind: "retry";
        readonly checkpointId?: string;
        readonly attempt?: number;
        readonly reason: string;
      }
    | { readonly kind: "compaction"; readonly reason: string }
    | ({ readonly kind: "usage"; readonly phase?: AgentSessionPhase } & TokenCounts)
    | { readonly kind: "cancellation"; readonly reason: string }
    | ({
        readonly kind: "completion";
        readonly phase?: AgentSessionPhase;
        readonly checkpointId?: string;
        readonly ok: true;
        readonly end?: TurnEnd;
        readonly durationMs?: number;
      } & TokenCounts)
    | ({
        readonly kind: "failure";
        readonly phase?: AgentSessionPhase;
        readonly checkpointId?: string;
        readonly ok: false;
        readonly failureCode: string;
        readonly failureDomain?: string;
        readonly errorKind?: string;
        readonly httpStatus?: number;
        readonly durationMs?: number;
      } & TokenCounts)
  );

const ALLOWED_KINDS = new Set<string>([
  "turn",
  "tool",
  "retry",
  "compaction",
  "usage",
  "cancellation",
  "completion",
  "failure",
]);

const ALLOWED_ROLES = new Set<string>([
  "orchestrator",
  "specialist",
  "ask",
  "description",
  "verification",
  "ci_summary",
]);

const ALLOWED_PHASES = new Set<string>([
  "recon",
  "specialist",
  "judgment",
  "synthesis",
  "validation_repair",
  "publish_recovery",
  "ask",
  "description",
  "verification",
  "ci_summary",
]);

const ALLOWED_ENDS = new Set<string>(["completed", "output_limit", "tool_budget"]);

const FORBIDDEN_KEY_RE =
  /prompt|message|text|reasoning|content|argument|result|payload|token|secret|key|authorization|cookie|body|diff|patch|errorMessage|stack|cause/i;

const TOKEN_KEYS = new Set([
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "cacheWrite1hTokens",
  "totalTokens",
]);

export function isAgentLifecycleEventKind(value: string): value is AgentLifecycleEvent["kind"] {
  return ALLOWED_KINDS.has(value);
}

function asFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function matchStr(value: unknown, pattern: RegExp): string | undefined {
  const s = nonEmptyString(value);
  return s && pattern.test(s) ? s : undefined;
}

function cleanReason(value: unknown): string | undefined {
  const raw = nonEmptyString(value);
  if (!raw) return undefined;
  const cleaned = sanitizeLogMessage(raw);
  return cleaned ? cleaned.slice(0, 64) : undefined;
}

function pickMetrics(raw: Record<string, unknown>): TokenCounts & { readonly durationMs?: number } {
  const durationMs = asFinite(raw.durationMs);
  const inputTokens = asFinite(raw.inputTokens);
  const outputTokens = asFinite(raw.outputTokens);
  const cacheReadTokens = asFinite(raw.cacheReadTokens);
  const cacheWriteTokens = asFinite(raw.cacheWriteTokens);
  const cacheWrite1hTokens = asFinite(raw.cacheWrite1hTokens);
  const totalTokens = asFinite(raw.totalTokens);
  return {
    ...(durationMs != null ? { durationMs } : {}),
    ...(inputTokens != null ? { inputTokens } : {}),
    ...(outputTokens != null ? { outputTokens } : {}),
    ...(cacheReadTokens != null ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens != null ? { cacheWriteTokens } : {}),
    ...(cacheWrite1hTokens != null ? { cacheWrite1hTokens } : {}),
    ...(totalTokens != null ? { totalTokens } : {}),
  };
}

let droppedAgentLifecycleEvents = 0;

export function getDroppedAgentLifecycleEventCount(): number {
  return droppedAgentLifecycleEvents;
}

function dropLifecycleEvent(reason: string, eventKind?: string): null {
  droppedAgentLifecycleEvents += 1;
  logWarn("agent_lifecycle_event_dropped", {
    reason,
    ...(eventKind !== undefined ? { eventKind } : {}),
    droppedTotal: droppedAgentLifecycleEvents,
  });
  return null;
}

export function sanitizeAgentLifecycleEvent(raw: unknown): AgentLifecycleEvent | null {
  if (!isPlainObject(raw)) return dropLifecycleEvent("not_plain_object");
  const kind = nonEmptyString(raw.kind);
  for (const key of Object.keys(raw)) {
    if (!TOKEN_KEYS.has(key) && FORBIDDEN_KEY_RE.test(key)) {
      return dropLifecycleEvent("forbidden_key", kind);
    }
  }
  const role = nonEmptyString(raw.role);
  const provider = nonEmptyString(raw.provider);
  const model = nonEmptyString(raw.model);
  if (
    !kind ||
    !isAgentLifecycleEventKind(kind) ||
    !role ||
    !ALLOWED_ROLES.has(role) ||
    !provider ||
    !model
  ) {
    return dropLifecycleEvent("invalid_base_fields", kind);
  }
  const typedRole = role as AgentSessionRole;
  const phaseRaw = nonEmptyString(raw.phase);
  const phase =
    phaseRaw && ALLOWED_PHASES.has(phaseRaw) ? (phaseRaw as AgentSessionPhase) : undefined;
  const checkpointId = nonEmptyString(raw.checkpointId);
  const base = { role: typedRole, provider, model };

  switch (kind) {
    case "turn":
      return phase && checkpointId
        ? { ...base, kind, phase, checkpointId }
        : dropLifecycleEvent("missing_turn_fields", kind);
    case "tool": {
      const toolName = matchStr(raw.toolName, /^[A-Za-z][A-Za-z0-9_./:-]{0,127}$/);
      if (!toolName) return dropLifecycleEvent("invalid_tool_name", kind);
      return {
        ...base,
        kind,
        ...(phase ? { phase } : {}),
        ...(checkpointId ? { checkpointId } : {}),
        toolName,
        ...(typeof raw.ok === "boolean" ? { ok: raw.ok } : {}),
      };
    }
    case "retry": {
      const reason = cleanReason(raw.reason);
      const attempt = asFinite(raw.attempt);
      return reason
        ? {
            ...base,
            kind,
            ...(checkpointId ? { checkpointId } : {}),
            ...(attempt != null ? { attempt } : {}),
            reason,
          }
        : dropLifecycleEvent("missing_retry_reason", kind);
    }
    case "compaction": {
      const reason = cleanReason(raw.reason);
      return reason
        ? { ...base, kind, reason }
        : dropLifecycleEvent("missing_compaction_reason", kind);
    }
    case "usage":
      return { ...base, kind, ...(phase ? { phase } : {}), ...pickMetrics(raw) };
    case "cancellation":
      return { ...base, kind, reason: cleanReason(raw.reason) ?? "abort" };
    case "completion": {
      const endRaw = nonEmptyString(raw.end);
      return {
        ...base,
        kind,
        ...(phase ? { phase } : {}),
        ...(checkpointId ? { checkpointId } : {}),
        ok: true,
        ...(endRaw && ALLOWED_ENDS.has(endRaw) ? { end: endRaw as TurnEnd } : {}),
        ...pickMetrics(raw),
      };
    }
    case "failure": {
      const failureCode = matchStr(raw.failureCode, /^[a-z][a-z0-9_.]{0,127}$/i);
      if (!failureCode) return dropLifecycleEvent("invalid_failure_code", kind);
      const failureDomain = matchStr(raw.failureDomain, /^[a-z][a-z0-9_.]{0,127}$/i);
      const errorKind = matchStr(raw.errorKind, /^[a-z][a-z0-9_.]{0,127}$/i);
      const rawHttpStatus = asFinite(raw.httpStatus);
      const httpStatus =
        rawHttpStatus != null &&
        Number.isInteger(rawHttpStatus) &&
        rawHttpStatus >= 100 &&
        rawHttpStatus <= 599
          ? rawHttpStatus
          : undefined;
      return {
        ...base,
        kind,
        ...(phase ? { phase } : {}),
        ...(checkpointId ? { checkpointId } : {}),
        ok: false,
        failureCode,
        ...(failureDomain ? { failureDomain } : {}),
        ...(errorKind ? { errorKind } : {}),
        ...(httpStatus != null ? { httpStatus } : {}),
        ...pickMetrics(raw),
      };
    }
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function createSanitizedEventSink(
  sink: (event: AgentLifecycleEvent) => void,
): (raw: unknown) => void {
  return (raw) => {
    const sanitized = sanitizeAgentLifecycleEvent(raw);
    if (sanitized) sink(sanitized);
  };
}

export type AgentEventsContext = {
  readonly pool: Pool | PoolClient;
  readonly workItemId: string;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly executionId?: string;
  readonly attemptCount?: number;
};

function baseInsertRow(context: AgentEventsContext): Omit<AgentEventInsertRow, "eventKind"> {
  return {
    workItemId: context.workItemId,
    installationId: context.installationId,
    owner: context.owner,
    repo: context.repo,
    prNumber: context.prNumber,
  };
}

export function lifecycleEventToInsertRow(
  context: AgentEventsContext,
  event: AgentLifecycleEvent,
): AgentEventInsertRow {
  const detail: Record<string, unknown> = {};
  if (event.sessionId != null) detail.sessionId = event.sessionId;
  if (event.generationId != null) detail.generationId = event.generationId;
  if (event.specialistId != null) detail.specialistId = event.specialistId;
  if (context.executionId != null) detail.executionId = context.executionId;
  if (context.attemptCount != null) detail.attemptCount = context.attemptCount;

  let phase: string | null = null;
  let checkpointId: string | null = null;
  let toolName: string | null = null;
  let ok: boolean | null = null;
  let failureCode: string | null = null;

  const copyTokens = (t: TokenCounts) => {
    if (t.inputTokens != null) detail.inputTokens = t.inputTokens;
    if (t.outputTokens != null) detail.outputTokens = t.outputTokens;
    if (t.cacheReadTokens != null) detail.cacheReadTokens = t.cacheReadTokens;
    if (t.cacheWriteTokens != null) detail.cacheWriteTokens = t.cacheWriteTokens;
    if (t.cacheWrite1hTokens != null) detail.cacheWrite1hTokens = t.cacheWrite1hTokens;
    if (t.totalTokens != null) detail.totalTokens = t.totalTokens;
  };

  switch (event.kind) {
    case "turn":
      phase = event.phase;
      checkpointId = event.checkpointId;
      break;
    case "tool":
      phase = event.phase ?? null;
      checkpointId = event.checkpointId ?? null;
      toolName = event.toolName;
      ok = event.ok ?? null;
      break;
    case "retry":
      checkpointId = event.checkpointId ?? null;
      detail.reason = event.reason;
      if (event.attempt != null) detail.attempt = event.attempt;
      break;
    case "compaction":
    case "cancellation":
      detail.reason = event.reason;
      break;
    case "usage":
      phase = event.phase ?? null;
      copyTokens(event);
      break;
    case "completion":
      phase = event.phase ?? null;
      checkpointId = event.checkpointId ?? null;
      ok = true;
      if (event.end != null) detail.end = event.end;
      if (event.durationMs != null) detail.durationMs = event.durationMs;
      copyTokens(event);
      break;
    case "failure":
      phase = event.phase ?? null;
      checkpointId = event.checkpointId ?? null;
      ok = false;
      failureCode = event.failureCode;
      if (event.failureDomain != null) detail.failureDomain = event.failureDomain;
      if (event.errorKind != null) detail.errorKind = event.errorKind;
      if (event.httpStatus != null) detail.httpStatus = event.httpStatus;
      if (event.durationMs != null) detail.durationMs = event.durationMs;
      copyTokens(event);
      break;
  }

  return {
    ...baseInsertRow(context),
    sessionRole: event.role,
    eventKind: event.kind,
    phase,
    checkpointId,
    toolName,
    provider: event.provider,
    model: event.model,
    ok,
    failureCode,
    detail,
  };
}

export function decisionEventRow(
  context: AgentEventsContext,
  params: {
    readonly sessionRole?: AgentSessionRole;
    readonly phase?: string;
    readonly specialist: FindingSource;
    readonly submittedCount: number;
    readonly acceptedCount: number;
    readonly rejectedCount: number;
    readonly degradedReason?: "judgment_failed" | "judgment_unpublished" | "judgment_unavailable";
    readonly turnEnd?: TurnEnd;
    readonly severityRaised: number;
    readonly severityLowered: number;
    readonly unjudgedCount?: number;
    readonly dispositions?: readonly {
      readonly id: string;
      readonly verdict: "accepted" | "rejected";
      readonly reason: string;
      readonly note?: string;
    }[];
  },
): AgentEventInsertRow {
  const detail: Record<string, unknown> = {
    specialist: params.specialist,
    submittedCount: params.submittedCount,
    acceptedCount: params.acceptedCount,
    rejectedCount: params.rejectedCount,
    severityRaised: params.severityRaised,
    severityLowered: params.severityLowered,
    ...(params.unjudgedCount != null ? { unjudgedCount: params.unjudgedCount } : {}),
    ...(params.dispositions != null ? { dispositions: params.dispositions } : {}),
    ...(params.degradedReason != null ? { degradedReason: params.degradedReason } : {}),
    ...(params.turnEnd != null ? { turnEnd: params.turnEnd } : {}),
  };
  return {
    ...baseInsertRow(context),
    sessionRole: params.sessionRole ?? "orchestrator",
    eventKind: "decision",
    phase: params.phase ?? "judgment",
    detail,
  };
}

export function publishEventRow(
  context: AgentEventsContext,
  params: {
    readonly sessionRole?: AgentSessionRole;
    readonly phase?: string;
    readonly specialist: FindingSource;
    readonly batchId: string;
    readonly postedCount: number;
    readonly suppressedCount?: number;
    readonly capDowngraded?: number;
    readonly anchorDropped?: number;
  },
): AgentEventInsertRow {
  const detail: Record<string, unknown> = {
    specialist: params.specialist,
    batchId: params.batchId,
    postedCount: params.postedCount,
    ...(params.suppressedCount != null ? { suppressedCount: params.suppressedCount } : {}),
    ...(params.capDowngraded != null ? { capDowngraded: params.capDowngraded } : {}),
    ...(params.anchorDropped != null ? { anchorDropped: params.anchorDropped } : {}),
  };
  return {
    ...baseInsertRow(context),
    sessionRole: params.sessionRole ?? "orchestrator",
    eventKind: "publish",
    phase: params.phase ?? "judgment",
    detail,
  };
}

export function checkoutCoverageEventRow(
  context: AgentEventsContext,
  params: {
    readonly sessionRole?: AgentSessionRole;
    readonly phase?: string;
    readonly coverageMode: "full" | "sparse";
    readonly pathsInCheckout: number;
    readonly truncated: boolean;
  },
): AgentEventInsertRow {
  return {
    ...baseInsertRow(context),
    sessionRole: params.sessionRole ?? "review",
    eventKind: "coverage",
    phase: params.phase ?? "prepare",
    detail: {
      coverageMode: params.coverageMode,
      pathsInCheckout: params.pathsInCheckout,
      truncated: params.truncated,
    },
  };
}

export function evidenceRejectEventRow(
  context: AgentEventsContext,
  params: {
    readonly sessionRole?: AgentSessionRole;
    readonly phase?: string;
    readonly specialist?: FindingSource;
    readonly rejectedCount: number;
    readonly reasonCode: string;
  },
): AgentEventInsertRow {
  return {
    ...baseInsertRow(context),
    sessionRole: params.sessionRole ?? "orchestrator",
    eventKind: "evidence_reject",
    phase: params.phase ?? null,
    detail: {
      rejectedCount: params.rejectedCount,
      reasonCode: params.reasonCode,
      ...(params.specialist != null ? { specialist: params.specialist } : {}),
    },
  };
}

export function createDurableLifecycleEventSink(
  context: AgentEventsContext,
  cfg: Pick<Config, "agentEvents">,
): (event: AgentLifecycleEvent) => void {
  return (event) => {
    safeEmitAgentEvent(context, cfg, lifecycleEventToInsertRow(context, event));
    if (event.kind !== "completion" && event.kind !== "failure") return;
    if (event.phase == null || event.durationMs == null) return;
    emitWorkSpan(
      context,
      cfg,
      llmSpanFromSession({
        traceSpanId: event.traceSpanId,
        context,
        phase: event.phase,
        sessionRole: event.role,
        provider: event.provider,
        model: event.model,
        ...(event.generationId != null ? { spanId: event.generationId } : {}),
        ...(event.sessionId != null ? { sessionId: event.sessionId } : {}),
        ...(event.specialistId != null ? { specialistId: event.specialistId } : {}),
        latencyMs: event.durationMs,
        isError: event.kind === "failure",
        ...(event.inputTokens != null ? { inputTokens: event.inputTokens } : {}),
        ...(event.outputTokens != null ? { outputTokens: event.outputTokens } : {}),
        ...(event.cacheReadTokens != null ? { cacheReadTokens: event.cacheReadTokens } : {}),
        ...(event.cacheWriteTokens != null ? { cacheWriteTokens: event.cacheWriteTokens } : {}),
        ...(event.cacheWrite1hTokens != null
          ? { cacheWrite1hTokens: event.cacheWrite1hTokens }
          : {}),
        ...(event.totalTokens != null ? { totalTokens: event.totalTokens } : {}),
        ...(event.kind === "failure" ? { errorReason: event.failureCode } : {}),
      }),
    );
  };
}

function recordNonGenerationSpan(span: WorkSpan) {
  if (span.kind === "llm_generation") return;
  const extra: Record<string, string | number | boolean | null> = {};
  const errorReason = span.errorReason ?? span.kind;
  if (span.kind === "publish_span") extra.publish_step = span.publishStep;
  if (span.kind === "specialist_span") {
    extra.stage = span.stage;
    extra.outcome = span.outcome;
    if (span.submittedCount != null) extra.submitted_count = span.submittedCount;
    if (span.acceptedCount != null) extra.accepted_count = span.acceptedCount;
    if (span.rejectedCount != null) extra.rejected_count = span.rejectedCount;
    if (span.classification != null) extra.classification = span.classification;
    if (span.attempts != null) extra.attempts = span.attempts;
    if (span.deadlineHit != null) extra.deadline_hit = span.deadlineHit;
  }
  if (span.attemptCount != null) extra.attempt_count = span.attemptCount;
  recordExecutionSpan({
    event: "$ai_span",
    spanId: span.spanId,
    spanName: span.spanName,
    status: span.isError ? "error" : "ok",
    latencyMs: span.latencyMs,
    ...(span.isError
      ? {
          isError: true,
          error:
            span.kind === "specialist_span" && span.errorMessage != null
              ? { code: errorReason, message: span.errorMessage }
              : errorReason,
        }
      : {}),
    ...("phase" in span ? { phase: span.phase } : {}),
    ...(span.specialistId != null ? { specialist: span.specialistId } : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  });
}

export function emitWorkSpan(
  context: AgentEventsContext | null,
  cfg: Pick<Config, "agentEvents">,
  span: WorkSpan,
) {
  recordNonGenerationSpan(span);
  if (!context) return;
  safeEmitAgentEvent(context, cfg, projectWorkSpanToAgentEventRow(context, span));
}

export function safeEmitAgentEvent(
  context: AgentEventsContext,
  cfg: Pick<Config, "agentEvents">,
  row: AgentEventInsertRow,
) {
  try {
    safeAppendAgentEvents(context.pool, cfg, [row]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = errorCode(error);
    try {
      logWarn("agent_event_emit_failed", {
        eventKind: row.eventKind,
        errorMessage: sanitizeTelemetryString(message),
        ...(code !== undefined ? { errorCode: code } : {}),
      });
    } catch {}
  }
}

export function safeEmitDecisionEvent(
  context: AgentEventsContext,
  cfg: Pick<Config, "agentEvents">,
  params: Parameters<typeof decisionEventRow>[1],
) {
  safeEmitAgentEvent(context, cfg, decisionEventRow(context, params));
}

export function safeEmitPublishEvent(
  context: AgentEventsContext,
  cfg: Pick<Config, "agentEvents">,
  params: Parameters<typeof publishEventRow>[1] & {
    readonly latencyMs: number;
    readonly parentSpanId?: string | null;
  },
) {
  const span = publishSpanFromContext({
    context,
    publishStep: params.batchId,
    latencyMs: params.latencyMs,
    isError: false,
    ...(params.parentSpanId !== undefined ? { parentSpanId: params.parentSpanId } : {}),
  });
  const row = publishEventRow(context, params);
  safeEmitAgentEvent(context, cfg, {
    ...row,
    detail: {
      ...row.detail,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      latencyMs: span.latencyMs,
    },
  });
  recordNonGenerationSpan(span);
}

export function safeEmitCoverageEvent(
  context: AgentEventsContext,
  cfg: Pick<Config, "agentEvents">,
  params: Parameters<typeof checkoutCoverageEventRow>[1],
) {
  safeEmitAgentEvent(context, cfg, checkoutCoverageEventRow(context, params));
}

export function safeEmitEvidenceRejectEvent(
  context: AgentEventsContext,
  cfg: Pick<Config, "agentEvents">,
  params: Parameters<typeof evidenceRejectEventRow>[1],
) {
  safeEmitAgentEvent(context, cfg, evidenceRejectEventRow(context, params));
}

export function resolveAgentEventsContext(
  _cfg: Pick<Config, "agentEvents">,
  sessionContext?: {
    readonly pool: Pool | PoolClient;
    readonly workItemId: string;
    readonly installationId: number;
    readonly owner?: string;
    readonly repo?: string;
    readonly prNumber?: number;
    readonly executionId?: string;
    readonly attemptCount?: number;
  },
): AgentEventsContext | null {
  if (!sessionContext) return null;
  const { owner, repo, prNumber } = sessionContext;
  if (!owner || !repo || prNumber == null) return null;
  return {
    pool: sessionContext.pool,
    workItemId: sessionContext.workItemId,
    installationId: sessionContext.installationId,
    owner,
    repo,
    prNumber,
    ...(sessionContext.executionId != null ? { executionId: sessionContext.executionId } : {}),
    ...(sessionContext.attemptCount != null ? { attemptCount: sessionContext.attemptCount } : {}),
  };
}
