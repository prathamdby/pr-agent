import { randomUUID } from "node:crypto";
import type { AgentEventInsertRow } from "../agentWork/agentEventsRepository.ts";

export type WorkSpanContext = {
  readonly workItemId: string;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly executionId?: string;
  readonly attemptCount?: number;
};

type WorkSpanBase = WorkSpanContext & {
  readonly traceSpanId?: string;
  readonly spanId: string;
  readonly spanName: string;
  readonly parentSpanId: string | null;
  readonly latencyMs: number;
  readonly isError: boolean;
  readonly errorReason?: string;
  readonly sessionId?: string;
  readonly specialistId?: string;
};

export type LlmWorkSpan = WorkSpanBase & {
  readonly kind: "llm_generation";
  readonly provider: string;
  readonly model: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cacheWrite1hTokens?: number;
  readonly totalTokens?: number;
  readonly phase: string;
  readonly sessionRole?: string;
};

export type PublishWorkSpan = WorkSpanBase & {
  readonly kind: "publish_span";
  readonly publishStep: string;
};

export type CheckpointWorkSpan = WorkSpanBase & {
  readonly kind: "phase_checkpoint";
  readonly phase: string;
};

export type SpecialistWorkSpan = WorkSpanBase & {
  readonly kind: "specialist_span";
  readonly phase: "specialist";
  readonly specialistId: string;
  readonly stage: "schema" | "validation" | "run";
  readonly outcome: "accepted" | "rejected" | "report" | "empty" | "error";
  readonly submittedCount?: number;
  readonly acceptedCount?: number;
  readonly rejectedCount?: number;
  readonly classification?: string;
  readonly attempts?: number;
  readonly deadlineHit?: boolean;
  readonly errorMessage?: string;
};

export type WorkSpan = LlmWorkSpan | PublishWorkSpan | CheckpointWorkSpan | SpecialistWorkSpan;
export const newSpanId = (): string => randomUUID();

function compact(entries: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value != null) out[key] = value;
  }
  return out;
}

export function projectWorkSpanToAgentEventRow(
  context: WorkSpanContext,
  span: WorkSpan,
): AgentEventInsertRow {
  const base = {
    workItemId: context.workItemId,
    installationId: context.installationId,
    owner: context.owner,
    repo: context.repo,
    prNumber: context.prNumber,
    ok: !span.isError,
    failureCode: span.errorReason ?? null,
  };
  const detail = compact({
    spanId: span.spanId,
    spanName: span.spanName,
    latencyMs: span.latencyMs,
    isError: span.isError,
    parentSpanId: span.parentSpanId,
    errorReason: span.errorReason,
    sessionId: span.sessionId,
    specialistId: span.specialistId,
    executionId: span.executionId,
    attemptCount: span.attemptCount,
  });

  switch (span.kind) {
    case "llm_generation":
      return {
        ...base,
        sessionRole: span.sessionRole ?? null,
        eventKind: "generation",
        phase: span.phase,
        provider: span.provider,
        model: span.model,
        detail: {
          ...detail,
          ...compact({
            inputTokens: span.inputTokens,
            outputTokens: span.outputTokens,
            cacheReadTokens: span.cacheReadTokens,
            cacheWriteTokens: span.cacheWriteTokens,
            cacheWrite1hTokens: span.cacheWrite1hTokens,
            totalTokens: span.totalTokens,
          }),
        },
      };
    case "publish_span":
      return {
        ...base,
        sessionRole: "orchestrator",
        eventKind: "publish",
        phase: "publish",
        detail: { ...detail, publishStep: span.publishStep },
      };
    case "phase_checkpoint":
      return { ...base, eventKind: "checkpoint", phase: span.phase, detail };
    case "specialist_span":
      return {
        ...base,
        sessionRole: "specialist",
        eventKind: "specialist",
        phase: span.phase,
        detail: {
          ...detail,
          ...compact({
            stage: span.stage,
            outcome: span.outcome,
            submittedCount: span.submittedCount,
            acceptedCount: span.acceptedCount,
            rejectedCount: span.rejectedCount,
            classification: span.classification,
            attempts: span.attempts,
            deadlineHit: span.deadlineHit,
          }),
        },
      };
    default: {
      const exhaustive: never = span;
      return exhaustive;
    }
  }
}

export function llmSpanFromSession(
  input: Omit<
    LlmWorkSpan,
    | "kind"
    | "workItemId"
    | "installationId"
    | "owner"
    | "repo"
    | "prNumber"
    | "executionId"
    | "attemptCount"
    | "spanId"
    | "spanName"
    | "parentSpanId"
  > & {
    readonly context: WorkSpanContext;
    readonly spanId?: string;
    readonly parentSpanId?: string | null;
  },
): LlmWorkSpan {
  const { context, spanId, parentSpanId, ...rest } = input;
  return {
    ...context,
    ...rest,
    kind: "llm_generation",
    spanId: spanId ?? newSpanId(),
    spanName: rest.sessionRole != null ? `${rest.sessionRole}:${rest.phase}` : rest.phase,
    parentSpanId: parentSpanId === undefined ? context.workItemId : parentSpanId,
  };
}

export function specialistSpanFromContext(
  input: Omit<
    SpecialistWorkSpan,
    | "kind"
    | "phase"
    | "workItemId"
    | "installationId"
    | "owner"
    | "repo"
    | "prNumber"
    | "executionId"
    | "attemptCount"
    | "spanId"
    | "spanName"
    | "parentSpanId"
    | "isError"
  > & {
    readonly context: WorkSpanContext;
  },
): SpecialistWorkSpan {
  const { context, ...rest } = input;
  return {
    ...context,
    ...rest,
    kind: "specialist_span",
    phase: "specialist",
    spanId: newSpanId(),
    spanName: `specialist:${rest.specialistId}:${rest.stage}`,
    parentSpanId: context.workItemId,
    isError: rest.outcome === "error" || rest.outcome === "rejected",
  };
}

export function publishSpanFromContext(input: {
  readonly context: WorkSpanContext;
  readonly publishStep: string;
  readonly latencyMs: number;
  readonly isError: boolean;
  readonly parentSpanId?: string | null;
  readonly errorReason?: string;
}): PublishWorkSpan {
  const { context, parentSpanId, ...rest } = input;
  return {
    ...context,
    ...rest,
    kind: "publish_span",
    spanId: newSpanId(),
    spanName: `publish:${rest.publishStep}`,
    parentSpanId: parentSpanId === undefined ? context.workItemId : parentSpanId,
  };
}
