import { errorCode } from "../errors/appError.ts";
import { posthogSafePhase, type ClassifiedFailure } from "../errors/classifiedFailure.ts";
import { logWarn } from "../evlog.ts";
import type { ReviewRunMetricsSnapshot } from "../review/run/reviewRunMetrics.ts";
import { sanitizeTelemetryString } from "../security/redact.ts";
import { MAX_LOG_MESSAGE_LEN } from "../settings/index.ts";
import { captureEvent } from "./index.ts";

export type TelemetryWorkType = "review" | "ask" | "description" | "triage" | "verification";
export type WorkCompletedOutcome =
  | "published"
  | "degraded"
  | "failed"
  | "superseded"
  | "lightweight";
export type DegradedReason =
  | "publish_retry"
  | "judgment_degraded"
  | "brief_fallback"
  | "rate_limit_circuit"
  | "validation_failure"
  | "tool_call_error"
  | "durable_degradation"
  | "ci_unavailable";

export type CiWorkTelemetry = {
  readonly rollup: string;
  readonly failingCount: number;
  readonly authored: boolean;
  readonly unavailableReason?: string;
};

export type WorkFailureReason = {
  readonly failureDomain: string;
  readonly errorKind: string;
  readonly providerErrorKind?: string;
  readonly phase?: string;
  readonly errorMessage?: string;
  readonly httpStatus?: number;
  readonly requestPath?: string;
};

export type WorkspaceCheckoutAnalytics = Readonly<Record<string, string | number | boolean | null>>;

export type WorkIdentity = {
  readonly workItemId: string;
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly workType: TelemetryWorkType;
};

export type AnalyticsDistinctId = `installation:${number}` | "server";
export const installationDistinctId = (installationId: number): AnalyticsDistinctId =>
  `installation:${installationId}`;

export type PublishTelemetry = {
  readonly publishAttempts: number;
  readonly publishStepCount: number;
};
type PublishedCompletion = { readonly outcome: "published" };
type DurableDegradedCompletion = {
  readonly outcome: "degraded";
  readonly durableDegradation: string;
  readonly durableDegradations?: readonly string[];
};

export type ReviewProfileFields = {
  readonly reviewLens: string;
  readonly source: "auto" | "slash";
  readonly model?: string;
  readonly provider?: string;
  readonly findingsCount?: number;
  readonly specialistReport?: number;
  readonly specialistEmpty?: number;
  readonly specialistError?: number;
  readonly specialistSkipped?: number;
};

export type WorkCompletion =
  | ({ readonly kind: "ask"; readonly replyTargetKind: string } & (
      | PublishedCompletion
      | DurableDegradedCompletion
    ))
  | ({ readonly kind: "description"; readonly source: "auto" | "slash" } & (
      | PublishedCompletion
      | DurableDegradedCompletion
      | { readonly outcome: "superseded" }
    ))
  | ({ readonly kind: "triage"; readonly scope: "all" | "thread" } & (
      | PublishedCompletion
      | DurableDegradedCompletion
    ))
  | ({
      readonly kind: "verification";
      readonly inventoryNarrowed: boolean;
      readonly objectionsPresented?: number;
      readonly objectionsAnswered?: number;
      readonly objectionsNotObjection?: number;
      readonly objectionsDeferredByCap?: number;
      readonly objectionsSkippedIncomplete?: number;
    } & (PublishedCompletion | DurableDegradedCompletion))
  | ({
      readonly kind: "review-profile";
      readonly durationMs: number;
      readonly attemptCount: number;
      readonly publish: PublishTelemetry;
    } & ReviewProfileFields &
      (
        | PublishedCompletion
        | {
            readonly outcome: "degraded";
            readonly degradedReason: DegradedReason;
            readonly degradedReasons?: readonly DegradedReason[];
          }
        | { readonly outcome: "superseded" }
        | { readonly outcome: "lightweight" }
        | { readonly outcome: "failed"; readonly failure: WorkFailureReason }
      ))
  | { readonly kind: "failure"; readonly failure: WorkFailureReason }
  | { readonly kind: "cancelled"; readonly reason: string }
  | { readonly kind: "superseded"; readonly reason: string };

export type RecordWorkCompletedInput = {
  readonly item: {
    readonly id: string;
    readonly installationId: number;
    readonly owner: string;
    readonly repo: string;
    readonly prNumber: number;
    readonly headSha: string;
  };
  readonly workType: TelemetryWorkType;
  readonly completion: WorkCompletion;
  readonly durationMs: number;
  readonly attemptCount: number;
  readonly ci?: CiWorkTelemetry;
  readonly workspaceCheckout?: WorkspaceCheckoutAnalytics;
};

function definedProps(entries: Record<string, string | number | boolean | undefined>) {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function workFailureReasonFromClassified(failure: ClassifiedFailure): WorkFailureReason {
  const phase = posthogSafePhase(failure.phase);
  const errorMessage = failure.errorMessage
    ? failure.errorMessage.slice(0, MAX_LOG_MESSAGE_LEN)
    : undefined;
  return {
    failureDomain: failure.failureDomain,
    errorKind: failure.errorKind,
    ...(failure.failureDomain === "provider" ? { providerErrorKind: failure.errorKind } : {}),
    ...(phase != null ? { phase } : {}),
    ...(errorMessage != null ? { errorMessage } : {}),
    ...(failure.httpStatus != null ? { httpStatus: failure.httpStatus } : {}),
    ...(failure.requestPath != null ? { requestPath: failure.requestPath } : {}),
  };
}

function failureProps(failure: WorkFailureReason) {
  return definedProps({
    failure_domain: failure.failureDomain,
    error_kind: failure.errorKind,
    provider_error_kind: failure.providerErrorKind,
    phase: failure.phase,
    error_message: failure.errorMessage
      ? failure.errorMessage.slice(0, MAX_LOG_MESSAGE_LEN)
      : undefined,
    http_status: failure.httpStatus,
    request_path: failure.requestPath,
  });
}

export function degradedReasonsFromReviewFlags(input: {
  readonly publishAttempts: number;
  readonly snapshot?: ReviewRunMetricsSnapshot | null;
}): readonly DegradedReason[] {
  const reasons: DegradedReason[] = [];
  if (input.publishAttempts > 0) reasons.push("publish_retry");
  const s = input.snapshot;
  if (s) {
    if (s.judgmentDegraded) reasons.push("judgment_degraded");
    if (s.briefFallback) reasons.push("brief_fallback");
    if (s.rateLimitCircuitOpened) reasons.push("rate_limit_circuit");
    if (s.validationFailureCount > 0) reasons.push("validation_failure");
    if (s.toolCallErrors > 0) reasons.push("tool_call_error");
  }
  return reasons;
}

export function degradedReasonFromReviewFlags(input: {
  readonly publishAttempts: number;
  readonly snapshot?: ReviewRunMetricsSnapshot | null;
}): DegradedReason | null {
  return degradedReasonsFromReviewFlags(input)[0] ?? null;
}

export function reviewWorkOutcome(input: {
  readonly published: boolean;
  readonly publishSuperseded?: boolean;
  readonly lightweight?: boolean;
  readonly publishAttempts?: number;
  readonly snapshot?: ReviewRunMetricsSnapshot | null;
}): WorkCompletedOutcome {
  if (input.publishSuperseded) return "superseded";
  if (input.lightweight) return "lightweight";
  if (!input.published) return "failed";
  return degradedReasonFromReviewFlags({
    publishAttempts: input.publishAttempts ?? 0,
    snapshot: input.snapshot,
  }) != null
    ? "degraded"
    : "published";
}

export function durationMsFromClaim(
  claim: { readonly startedAt: Date } | null | undefined,
  nowMs = Date.now(),
): number {
  return claim ? Math.max(0, nowMs - claim.startedAt.getTime()) : 0;
}

function completionProps(c: WorkCompletion) {
  switch (c.kind) {
    case "ask":
      return { reply_target_kind: c.replyTargetKind };
    case "description":
      return { source: c.source };
    case "triage":
      return { scope: c.scope };
    case "verification":
      return definedProps({
        inventory_narrowed: c.inventoryNarrowed,
        objections_presented: c.objectionsPresented,
        objections_answered: c.objectionsAnswered,
        objections_not_objection: c.objectionsNotObjection,
        objections_deferred_by_cap: c.objectionsDeferredByCap,
        objections_skipped_incomplete: c.objectionsSkippedIncomplete,
      });
    case "review-profile":
      return definedProps({
        review_lens: c.reviewLens,
        source: c.source,
        model: c.model,
        provider: c.provider,
        findings_count: c.findingsCount,
        specialist_report: c.specialistReport,
        specialist_empty: c.specialistEmpty,
        specialist_error: c.specialistError,
        specialist_skipped: c.specialistSkipped,
      });
    case "failure":
    case "cancelled":
    case "superseded":
      return {};
    default: {
      const exhaustive: never = c;
      return exhaustive;
    }
  }
}

function uniqueNonEmpty(values: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const value of values) {
    if (value.length > 0 && !out.includes(value)) out.push(value);
  }
  return out;
}

function resolveDegradedReasons(
  outcome: WorkCompletedOutcome | "cancelled",
  completion: WorkCompletion,
  ciUnavailable: boolean,
): readonly string[] {
  if (ciUnavailable) return ["ci_unavailable"];
  if (outcome !== "degraded") return [];
  if (completion.kind === "review-profile" && completion.outcome === "degraded") {
    return completion.degradedReasons != null && completion.degradedReasons.length > 0
      ? uniqueNonEmpty([completion.degradedReason, ...completion.degradedReasons])
      : [completion.degradedReason];
  }
  if ("durableDegradation" in completion) {
    const extra = completion.durableDegradations ?? [];
    const combined = uniqueNonEmpty([completion.durableDegradation, ...extra]);
    return combined.length > 0 ? combined : ["durable_degradation"];
  }
  return ["durable_degradation"];
}

export function recordWorkCompleted(input: RecordWorkCompletedInput) {
  const { item, completion, ci } = input;
  const profile = completion.kind === "review-profile" ? completion : undefined;
  const outcome =
    completion.kind === "failure"
      ? "failed"
      : completion.kind === "cancelled" || completion.kind === "superseded"
        ? completion.kind
        : completion.outcome;
  const ciUnavailable = profile?.outcome === "published" && ci?.unavailableReason != null;
  const degradedReasons = resolveDegradedReasons(outcome, completion, ciUnavailable);
  const effectiveDegraded = degradedReasons[0];
  const failure =
    completion.kind === "failure"
      ? completion.failure
      : profile != null && profile.outcome === "failed"
        ? profile.failure
        : undefined;
  safeCapture(installationDistinctId(item.installationId), "work completed", () => ({
    work_item_id: item.id,
    work_type: input.workType,
    outcome: ciUnavailable ? "degraded" : outcome,
    reason:
      completion.kind === "cancelled" || completion.kind === "superseded"
        ? completion.reason
        : (effectiveDegraded ?? failure?.errorKind ?? outcome),
    duration_ms: profile?.durationMs ?? input.durationMs,
    attempt_count: profile?.attemptCount ?? input.attemptCount,
    owner: item.owner,
    repo: item.repo,
    pr_number: item.prNumber,
    head_sha: item.headSha,
    publish_attempts: profile?.publish.publishAttempts ?? 0,
    publish_step_count: profile?.publish.publishStepCount ?? 0,
    ...completionProps(completion),
    ...(ci != null
      ? definedProps({
          ci_rollup: ci.rollup,
          ci_failing_count: ci.failingCount,
          ci_authored: ci.authored,
          ci_unavailable_reason: ci.unavailableReason,
        })
      : {}),
    ...(effectiveDegraded != null
      ? { degraded_reason: effectiveDegraded, degraded_reasons: [...degradedReasons] }
      : {}),
    ...("durableDegradation" in completion
      ? { durable_degradation: completion.durableDegradation }
      : {}),
    ...(failure != null ? failureProps(failure) : {}),
    ...input.workspaceCheckout,
  }));
}

export type WebhookOutcome = "accepted" | "duplicate" | "rejected";
export type WebhookReceived = {
  readonly githubEvent: string;
  readonly delivery: string;
  readonly elapsedMs: number;
  readonly outcome: WebhookOutcome;
  readonly reason?: string;
};

export function captureWebhookReceived(input: WebhookReceived) {
  safeCapture("server", "webhook received", () =>
    definedProps({
      github_event: input.githubEvent,
      delivery: input.delivery,
      elapsed_ms: input.elapsedMs,
      outcome: input.outcome,
      reason: input.reason,
    }),
  );
}

function safeCapture(
  distinctId: AnalyticsDistinctId,
  event: string,
  buildProperties: () => Record<string, unknown>,
) {
  try {
    captureEvent({ distinctId, event, properties: buildProperties() });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = errorCode(error);
    try {
      logWarn("analytics_capture_failed", {
        analyticsEvent: event,
        errorMessage: sanitizeTelemetryString(message),
        ...(code !== undefined ? { errorCode: code } : {}),
      });
    } catch {}
  }
}

export type WorkItemRetried = WorkIdentity & {
  readonly attemptCount: number;
  readonly nextAttempt: number;
  readonly retryDisposition: string;
  readonly escalationKinds: readonly string[];
  readonly failure: WorkFailureReason;
  readonly workspaceCheckout?: WorkspaceCheckoutAnalytics;
};

export function captureWorkRetried(input: WorkItemRetried) {
  safeCapture(installationDistinctId(input.installationId), "work item retried", () => ({
    work_item_id: input.workItemId,
    work_type: input.workType,
    owner: input.owner,
    repo: input.repo,
    pr_number: input.prNumber,
    head_sha: input.headSha,
    attempt_count: input.attemptCount,
    next_attempt: input.nextAttempt,
    retry_disposition: input.retryDisposition,
    escalation_kinds: [...input.escalationKinds],
    ...failureProps(input.failure),
    ...input.workspaceCheckout,
  }));
}

export type WorkExecutionStopReason =
  | "lease_lost"
  | "cancellation_observed"
  | "job_aborted"
  | "execution_aborted";

export function captureWorkExecutionStopped(
  input: WorkIdentity & {
    readonly executionId: string;
    readonly reason: WorkExecutionStopReason;
    readonly attemptCount: number;
    readonly leaseEpoch: number | null;
  },
) {
  safeCapture(installationDistinctId(input.installationId), "work execution stopped", () => ({
    work_item_id: input.workItemId,
    work_type: input.workType,
    execution_id: input.executionId,
    reason: input.reason,
    attempt_count: input.attemptCount,
    ...(input.leaseEpoch != null ? { lease_epoch: input.leaseEpoch } : {}),
    owner: input.owner,
    repo: input.repo,
    pr_number: input.prNumber,
    head_sha: input.headSha,
  }));
}

export function captureWorkTerminal(
  input: WorkIdentity & {
    readonly outcome: "cancelled" | "superseded";
    readonly reason: string;
    readonly source: "worker" | "intake";
    readonly executionId?: string;
    readonly attemptCount?: number;
  },
) {
  safeCapture(
    installationDistinctId(input.installationId),
    input.outcome === "cancelled" ? "work item cancelled" : "work item superseded",
    () => ({
      work_item_id: input.workItemId,
      work_type: input.workType,
      outcome: input.outcome,
      reason: input.reason,
      source: input.source,
      ...(input.executionId != null ? { execution_id: input.executionId } : {}),
      ...(input.attemptCount != null ? { attempt_count: input.attemptCount } : {}),
      owner: input.owner,
      repo: input.repo,
      pr_number: input.prNumber,
      head_sha: input.headSha,
    }),
  );
}

export type CiStateChanged = {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly fromRollup: string;
  readonly toRollup: string;
  readonly version: number;
};

export function captureCiStateChanged(input: CiStateChanged) {
  if (input.fromRollup === input.toRollup) return;
  safeCapture(installationDistinctId(input.installationId), "ci state changed", () => ({
    owner: input.owner,
    repo: input.repo,
    head_sha: input.headSha,
    from_rollup: input.fromRollup,
    to_rollup: input.toRollup,
    version: input.version,
  }));
}
