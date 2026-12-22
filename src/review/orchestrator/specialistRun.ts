import {
  classifyProviderError,
  isCancelAbortError,
  isProviderRefusalError,
  type AgentRunnerToolExecutor,
  type AgentRunnerTurn,
  type ProviderErrorKind,
} from "../../agent/providers.ts";
import {
  emitWorkSpan,
  safeEmitEvidenceRejectEvent,
  type AgentEventsContext,
} from "../../agent/runtime/agentEvents.ts";
import {
  createFeaturePiSession,
  runSubmitOnlyRound,
  runValidationRepairLoop,
} from "../../agent/runtime/featureSession.ts";
import type { PiSession } from "../../agent/runtime/types.ts";
import { parseToolInput } from "../../agent/tools/toolHelpers.ts";
import { escalatedToolRounds, type EscalationPlan } from "../../agentWork/retryPolicy.ts";
import { specialistSpanFromContext } from "../../analytics/workSpan.ts";
import { AppError } from "../../errors/appError.ts";
import { classifyFailure } from "../../errors/classifiedFailure.ts";
import { MISSING_REPORT_ERROR, renderSpecialistReportRepair } from "../../prompts/shared.ts";
import {
  automatedQualitySystemPrompt,
  automatedReviewTestsSystemPrompt,
  automatedSecuritySystemPrompt,
  buildAutomatedSystemPrompt,
} from "../../prompts/specialistPrompts.ts";
import type { CheckoutCoverage } from "../../prWorkspace/repositoryReader.ts";
import { sanitizeTelemetryString } from "../../security/redact.ts";
import {
  MAX_TOOL_ROUNDS,
  SUBMIT_ONLY_MAX_TOOL_ROUNDS,
  VALIDATION_REPAIR_ROUNDS,
  type Config,
} from "../../settings/index.ts";
import { assertFindingsHaveEvidence, type EvidenceLedger } from "../evidenceLedger.ts";
import { recordAgentTurnMetrics } from "../run/reviewRunMetrics.ts";
import {
  buildSpecialistSessionTools,
  buildSubmitFindingsReportPiTool,
  type SpecialistWorkspaceTools,
} from "./orchestratorTools.ts";
import {
  settleBefore,
  specialistReportSchema,
  testsFindingError,
  type SpecialistId,
  type SpecialistOutcome,
  type SpecialistReport,
} from "./orchestratorTypes.ts";

const MAX_SESSION_ATTEMPTS = 3;
const INITIAL_JITTER_MAX_MS = 0;
const RETRY_BACKOFF_BASE_MS = 500;
const EVIDENCE_REPAIR_MAX_TOOL_ROUNDS = Math.max(SUBMIT_ONLY_MAX_TOOL_ROUNDS + 2, 4);

export const SPECIALIST_SYSTEM_PROMPTS = {
  correctness: buildAutomatedSystemPrompt(),
  security: automatedSecuritySystemPrompt,
  quality: automatedQualitySystemPrompt,
  tests: automatedReviewTestsSystemPrompt,
} satisfies Readonly<Record<SpecialistId, string>>;

export type RunSpecialistParams = {
  readonly onValidatedReport?: (report: SpecialistReport) => Promise<void>;
  readonly cfg: Config;
  readonly cwd: string;
  readonly specialist: SpecialistId;
  readonly briefMessage: string;
  readonly workspaceTools: SpecialistWorkspaceTools;
  readonly timeoutMs: number;
  readonly shouldContinue: () => boolean;
  readonly signal?: AbortSignal;
  readonly evidenceLedger?: EvidenceLedger;
  readonly headSha?: string;
  readonly checkoutCoverage?: CheckoutCoverage;
  readonly isPathInCheckout?: (path: string) => boolean;
  readonly agentEvents?: AgentEventsContext;
  readonly escalation?: EscalationPlan;
  readonly createSession?: typeof createFeaturePiSession;
};

type SubmissionState = {
  report: SpecialistReport | null;
  validationError: string | null;
  evidenceRepairNeeded: boolean;
};

function emitSpecialistStage(
  params: RunSpecialistParams,
  input: Omit<Parameters<typeof specialistSpanFromContext>[0], "context" | "specialistId">,
) {
  if (!params.agentEvents) return;
  emitWorkSpan(
    params.agentEvents,
    params.cfg,
    specialistSpanFromContext({
      ...input,
      context: params.agentEvents,
      specialistId: params.specialist,
    }),
  );
}

function timeoutError(): AppError {
  return new AppError({
    domain: "review",
    kind: "specialist_timeout",
    message: "Specialist timeout deadline exceeded",
  });
}

function externalAbortError(): AppError {
  return new AppError({
    domain: "review",
    kind: "specialist_aborted",
    message: "Specialist run aborted by external signal",
  });
}

function assertCanContinue(params: RunSpecialistParams, deadlineMs: number) {
  if (params.signal?.aborted) throw externalAbortError();
  if (!params.shouldContinue()) {
    throw new AppError({
      domain: "review",
      kind: "specialist_stopped",
      message: "Specialist run stopped before completion",
    });
  }
  if (Date.now() >= deadlineMs) throw timeoutError();
}

function canContinue(params: RunSpecialistParams, deadlineMs: number): boolean {
  return !params.signal?.aborted && params.shouldContinue() && Date.now() < deadlineMs;
}

async function waitBeforeStage(delayMs: number, params: RunSpecialistParams, deadlineMs: number) {
  assertCanContinue(params, deadlineMs);
  if (delayMs <= 0) return;
  const result = await settleBefore(
    new Promise<void>((resolve) => setTimeout(resolve, Math.min(delayMs, deadlineMs - Date.now()))),
    deadlineMs,
    params.signal,
  );
  if (result.kind === "aborted") throw externalAbortError();
  if (result.kind === "deadline") throw timeoutError();
  assertCanContinue(params, deadlineMs);
}

async function runWithinDeadline<T>(params: {
  readonly run: () => Promise<T>;
  readonly signal?: AbortSignal;
  readonly deadlineMs: number;
  readonly cancel?: () => Promise<void>;
  readonly deferCleanup?: () => Promise<void>;
  readonly onCleanupDeferred?: () => void;
}): Promise<T> {
  const operation = params.run();
  const result = await settleBefore(operation, params.deadlineMs, params.signal);
  if (result.kind === "settled") return result.value;
  if (result.kind === "rejected") throw result.error;
  void params.cancel?.().catch(() => undefined);
  if (params.deferCleanup) {
    params.onCleanupDeferred?.();
    void operation
      .then(
        () => params.deferCleanup?.(),
        () => params.deferCleanup?.(),
      )
      .catch(() => undefined);
  } else {
    void operation.catch(() => undefined);
  }
  throw result.kind === "aborted" ? externalAbortError() : timeoutError();
}

function buildSubmitTool(
  state: SubmissionState,
  params: RunSpecialistParams,
): {
  readonly piTool: ReturnType<typeof buildSubmitFindingsReportPiTool>;
  readonly executor: AgentRunnerToolExecutor;
} {
  const piTool = buildSubmitFindingsReportPiTool();
  const executor: AgentRunnerToolExecutor = async (args) => {
    const schemaStartedAt = Date.now();
    const parsed = parseToolInput(specialistReportSchema, args, {
      toolName: "submit_findings_report",
      errorTitle: "SpecialistReport validation failed:",
    });
    emitSpecialistStage(params, {
      stage: "schema",
      outcome: parsed.ok ? "accepted" : "rejected",
      latencyMs: Date.now() - schemaStartedAt,
      ...(!parsed.ok ? { errorReason: "review.specialist_invalid_report" } : {}),
    });
    if (!parsed.ok) {
      state.evidenceRepairNeeded = false;
      state.validationError = parsed.error;
      return { accepted: false, error: state.validationError };
    }
    const testsError = testsFindingError({
      specialist: params.specialist,
      findings: parsed.value.findings,
      cwd: params.cwd,
      ledger: params.evidenceLedger,
      requireContentRead: params.cfg.review.testsEvidence,
    });
    if (testsError != null) {
      state.evidenceRepairNeeded = false;
      state.validationError = testsError;
      return { accepted: false, error: testsError };
    }

    const report = parsed.value;
    if (params.evidenceLedger && params.headSha && report.findings.length > 0) {
      const validationStartedAt = Date.now();
      const filtered = assertFindingsHaveEvidence(
        report.findings,
        params.evidenceLedger,
        params.headSha,
        {
          checkoutCoverage: params.checkoutCoverage,
          isPathInCheckout: params.isPathInCheckout,
        },
      );
      const reasonCode = filtered.rejected[0]?.reasonCode ?? "no_evidence";
      emitSpecialistStage(params, {
        stage: "validation",
        outcome: filtered.rejected.length > 0 ? "rejected" : "accepted",
        latencyMs: Date.now() - validationStartedAt,
        submittedCount: report.findings.length,
        acceptedCount: filtered.accepted.length,
        rejectedCount: filtered.rejected.length,
        ...(filtered.rejected.length > 0 ? { errorReason: reasonCode } : {}),
      });
      if (filtered.rejected.length > 0 && params.agentEvents) {
        safeEmitEvidenceRejectEvent(params.agentEvents, params.cfg, {
          specialist: params.specialist,
          phase: "specialist",
          rejectedCount: filtered.rejected.length,
          reasonCode,
        });
      }
      if (filtered.rejected.length > 0) {
        const droppedSummary = filtered.rejected
          .map(
            (entry) =>
              `${entry.finding.file}:${entry.finding.startLine}-${entry.finding.endLine} (${entry.reasonCode})`,
          )
          .join(", ");
        state.evidenceRepairNeeded = true;
        state.validationError = `These findings cite lines that no direct file read or diff result in this session returned, so the report was not accepted: ${droppedSummary}. To keep a dropped finding, read the cited lines directly, then call submit_findings_report again with the complete report. If the lines do not support it, leave it out.`;
        return {
          accepted: false,
          droppedFindings: filtered.rejected.map((entry) => ({
            title: entry.finding.title,
            file: entry.finding.file,
            startLine: entry.finding.startLine,
            endLine: entry.finding.endLine,
            reasonCode: entry.reasonCode,
          })),
          error: state.validationError,
        };
      }
    }

    state.report = report;
    state.validationError = null;
    state.evidenceRepairNeeded = false;
    return { accepted: true };
  };
  return { piTool, executor };
}

async function runAttempt(
  params: RunSpecialistParams,
  deadlineMs: number,
): Promise<SpecialistReport> {
  assertCanContinue(params, deadlineMs);
  const state: SubmissionState = {
    report: null,
    validationError: null,
    evidenceRepairNeeded: false,
  };
  const sessionTools = buildSpecialistSessionTools(
    params.workspaceTools,
    buildSubmitTool(state, params),
  );
  const creation = (params.createSession ?? createFeaturePiSession)({
    role: "specialist",
    specialistId: params.specialist,
    cfg: params.cfg,
    cwd: params.cwd,
    systemPrompt: SPECIALIST_SYSTEM_PROMPTS[params.specialist],
    tools: sessionTools.piTools,
    executors: sessionTools.executors,
    attemptModel: params.escalation?.model,
    hostSignal: params.signal,
    sessionContext: params.agentEvents,
  });
  const session = await runWithinDeadline({
    run: () => creation,
    signal: params.signal,
    deadlineMs,
    deferCleanup: async () => {
      const late = await creation;
      await late.abort().catch(() => undefined);
      await late.dispose().catch(() => undefined);
    },
  });
  const cleanup = { deferred: false };

  const send = async (
    activeSession: PiSession,
    prompt: string,
    opts?: { readonly maxToolRounds?: number; readonly traceValidationRepair?: boolean },
  ): Promise<AgentRunnerTurn> => {
    const turn = await runWithinDeadline({
      run: () =>
        activeSession.send(prompt, {
          ...opts,
          phase: "specialist",
          checkpointId: `${activeSession.role}:specialist`,
        }),
      signal: params.signal,
      deadlineMs,
      cancel: () => activeSession.abort(),
      deferCleanup: () => activeSession.dispose(),
      onCleanupDeferred: () => {
        cleanup.deferred = true;
      },
    });
    recordAgentTurnMetrics(turn, { specialist: true });
    return turn;
  };

  try {
    assertCanContinue(params, deadlineMs);
    await send(session, params.briefMessage, {
      maxToolRounds: escalatedToolRounds(MAX_TOOL_ROUNDS, params.escalation),
    });
    if (!state.report) {
      state.validationError ??= MISSING_REPORT_ERROR;
      assertCanContinue(params, deadlineMs);
      await runValidationRepairLoop({
        rounds: VALIDATION_REPAIR_ROUNDS,
        shouldContinue: () => canContinue(params, deadlineMs) && state.report === null,
        getValidationError: () => state.validationError,
        clearValidationError: () => {
          state.validationError = null;
        },
        restoreValidationError: (error) => {
          state.validationError = error;
        },
        repair: async (validationError) => {
          assertCanContinue(params, deadlineMs);
          const allowEvidenceReads = state.evidenceRepairNeeded;
          await runSubmitOnlyRound(
            session,
            renderSpecialistReportRepair(validationError, { allowEvidenceReads }),
            (active, prompt, options) =>
              send(active, prompt, { ...options, traceValidationRepair: true }),
            allowEvidenceReads ? EVIDENCE_REPAIR_MAX_TOOL_ROUNDS : SUBMIT_ONLY_MAX_TOOL_ROUNDS,
          );
        },
      });
    }
    if (!state.report) {
      assertCanContinue(params, deadlineMs);
      throw new AppError({
        domain: "review",
        kind: "specialist_invalid_report",
        message: state.validationError ?? "Specialist did not submit a valid report",
      });
    }
    return state.report;
  } finally {
    if (!cleanup.deferred) await session.dispose();
  }
}

function failureOutcome(
  specialist: SpecialistId,
  startedAtMs: number,
  deadlineMs: number,
  attempts: number,
  classification: ProviderErrorKind,
  cause: unknown,
): SpecialistOutcome {
  return {
    kind: "error",
    specialist,
    durationMs: Date.now() - startedAtMs,
    error: new AppError({
      domain: "review",
      kind: "specialist_failed",
      message: `${specialist} specialist failed after ${attempts} attempt(s)`,
      context: {
        specialist,
        classification,
        attempts,
        deadlineHit: Date.now() >= deadlineMs,
      },
      cause,
    }),
  };
}

async function runSpecialistOutcome(params: RunSpecialistParams): Promise<SpecialistOutcome> {
  const startedAtMs = Date.now();
  const deadlineMs = startedAtMs + params.timeoutMs;
  let attempts = 0;
  let ordinaryRetryUsed = false;
  let lastError: unknown = new AppError({
    domain: "review",
    kind: "specialist_not_started",
    message: "Specialist did not start",
  });
  let classification: ProviderErrorKind = "unknown";

  try {
    await waitBeforeStage(Math.floor(Math.random() * INITIAL_JITTER_MAX_MS), params, deadlineMs);
  } catch (error) {
    return failureOutcome(
      params.specialist,
      startedAtMs,
      deadlineMs,
      attempts,
      classifyProviderError(error),
      error,
    );
  }

  while (attempts < MAX_SESSION_ATTEMPTS) {
    try {
      assertCanContinue(params, deadlineMs);
      attempts += 1;
      const report = await runAttempt(params, deadlineMs);
      const durationMs = Date.now() - startedAtMs;
      return report.status === "no_findings"
        ? { kind: "empty", specialist: params.specialist, durationMs, report }
        : {
            kind: "report",
            specialist: params.specialist,
            report: { ...report, status: "findings" },
            durationMs,
          };
    } catch (error) {
      lastError = error;
      classification = classifyProviderError(error);
    }

    if (
      isCancelAbortError(lastError) ||
      isProviderRefusalError(lastError) ||
      classification === "cancelled" ||
      params.signal?.aborted ||
      attempts >= MAX_SESSION_ATTEMPTS ||
      !canContinue(params, deadlineMs)
    ) {
      break;
    }

    if (classification === "rate_limit" || classification === "timeout") {
      try {
        await waitBeforeStage(
          RETRY_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1),
          params,
          deadlineMs,
        );
      } catch (error) {
        lastError = error;
        classification = classifyProviderError(error);
        break;
      }
      continue;
    }

    if (ordinaryRetryUsed) break;
    ordinaryRetryUsed = true;
  }

  return failureOutcome(
    params.specialist,
    startedAtMs,
    deadlineMs,
    attempts,
    classification,
    lastError,
  );
}

function failureText(error: AppError): string {
  const { errorMessage, causeChain } = classifyFailure(error);
  return sanitizeTelemetryString([errorMessage, ...(causeChain ?? [])].join(": "));
}

export async function runSpecialist(params: RunSpecialistParams): Promise<SpecialistOutcome> {
  const outcome = await runSpecialistOutcome(params);
  if (outcome.kind !== "error") {
    await params.onValidatedReport?.(
      outcome.kind === "report"
        ? outcome.report
        : (outcome.report ?? { status: "no_findings", findings: [] }),
    );
  }
  const errorCtx = outcome.kind === "error" ? outcome.error.context : undefined;
  emitSpecialistStage(params, {
    stage: "run",
    outcome: outcome.kind,
    latencyMs: outcome.durationMs,
    ...(outcome.kind === "error"
      ? {
          errorReason: outcome.error.code,
          errorMessage: failureText(outcome.error),
        }
      : {}),
    ...(typeof errorCtx?.classification === "string"
      ? { classification: errorCtx.classification }
      : {}),
    ...(typeof errorCtx?.attempts === "number" ? { attempts: errorCtx.attempts } : {}),
    ...(typeof errorCtx?.deadlineHit === "boolean" ? { deadlineHit: errorCtx.deadlineHit } : {}),
  });
  return outcome;
}
