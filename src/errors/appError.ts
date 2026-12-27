import { isRecord } from "../util/typeGuards.ts";
import { sanitizeTelemetryString, sanitizeTelemetryValue } from "../security/redact.ts";

export const APP_ERROR_KINDS = {
  agent: ["session_aborted"],
  agent_work: [
    "admission_unavailable",
    "ask_conflict_no_row",
    "ask_quota_bucket_missing",
    "ask_quota_bucket_missing_on_release",
    "ask_quota_execution_conflict",
    "ask_quota_execution_id_missing",
    "ask_quota_provider_bucket_missing",
    "ask_quota_receipt_application_unknown",
    "ask_quota_scope_missing",
    "artifact_oversized",
    "ask_publish_lock_capacity",
    "ask_publish_lock_failed",
    "ask_publish_lock_timeout",
    "attempts_exhausted",
    "publication_attempts_exhausted",
    "ci_projection_correlation_missing",
    "enqueue_failed",
    "execution_aborted",
    "invalid_payload",
    "lease_watchdog_arm_failed",
    "own_verdict_capacity",
    "own_verdict_invalid",
    "own_verdict_receipt_rejected",
    "pr_actor_lease_lost",
    "progress_comment_ownership_conflict",
    "publish_lens_mismatch",
    "publish_owner_missing",
    "replacement_cancel_rejected",
    "reschedule_enqueue_failed",
    "rescheduled_parent_complete_failed",
    "slash_active_conflict_no_winner",
    "slash_triage_conflict_no_winner",
    "stale_head_marker_persist_failed",
    "stale_head_parent_not_reschedulable",
    "thread_mutation_lock_capacity",
    "thread_mutation_lock_failed",
    "thread_mutation_lock_timeout",
    "unreachable_insert",
  ],
  ask: ["sensitive_path_blocked"],
  ci: ["head_state_lock_missed", "head_state_missing", "head_state_unseeded", "summary_no_json"],
  config: [
    "fallback_model_incomplete",
    "invalid_cron",
    "invalid_enum",
    "invalid_github_app_private_key",
    "invalid_number",
    "missing_env",
  ],
  db: [
    "advisory_lock_timeout",
    "advisory_unlock_failed",
    "index_build_in_progress",
    "index_definition_mismatch",
    "index_postcondition_failed",
    "index_recovery_unsafe",
    "invalid_migration_directive",
    "migration_statement_disallowed",
    "partition_index_attach_failed",
    "unsupported_partition_layout",
  ],
  description: ["publish_superseded", "validation_failed"],
  github: [
    "essential_access_denied",
    "head_sha_mismatch",
    "missing_app_slug",
    "preflight_exhausted",
    "preflight_unavailable",
    "recovery_scan_truncated",
    "review_check_lookup_incomplete",
    "review_thread_resolution_denied",
  ],
  operation_intent: [
    "description_identity_conflict",
    "mutation_failed",
    "mutation_outcome_unknown",
    "persist_no_row",
    "publish_record_lookup_failed",
    "reconcile_no_row",
    "recovery_failed",
  ],
  pi: ["prompt_idle_timeout", "prompt_wall_clock_timeout"],
  pr_workspace: [
    "commit_body_capitalization",
    "commit_body_invalid",
    "commit_body_invalid_prefix",
    "commit_body_too_many_bullets",
    "commit_body_trailing_period",
    "commit_diff_not_minimal",
    "commit_fix_no_files",
    "commit_fix_too_many_files",
    "commit_identity_invalid",
    "commit_subject_invalid",
    "commit_subject_too_long",
    "commit_subject_trailing_period",
    "fetch_timeout",
    "fetch_too_large",
    "git_failed",
    "head_sha_mismatch",
    "insufficient_free_space",
    "invalid_sha",
    "path_traversal",
    "search_hit_invalid",
    "sensitive_path",
    "symlink_escape",
    "unsafe_head_ref",
    "unsafe_repo_part",
    "unsafe_root_prefix",
  ],
  provider: [
    "missing_tool_executor",
    "model_not_found",
    "protocol_invalid",
    "refusal",
    "request_failed",
    "tool_call_arguments_exceeded",
  ],
  publish_store: ["invalid_detail"],
  review: [
    "declare_duplicate_validation_failed",
    "deterministic_finding_publish_failed",
    "finding_batch_invalid",
    "orchestrator_model_deadline",
    "orchestrator_outcome_handler_failed",
    "orchestrator_outcome_unhandled",
    "orchestrator_report_handler_failed",
    "orchestrator_run_failed",
    "orchestrator_send_failed",
    "orchestrator_session_create_deadline",
    "orchestrator_session_create_failed",
    "orchestrator_session_retired",
    "orchestrator_stopped",
    "payload_redaction",
    "posted_placement_missing_line",
    "progress_comment_lookup_failed",
    "progress_comment_url_required",
    "progress_lock_capacity",
    "progress_lock_failed",
    "progress_lock_timeout",
    "publish_summary_failed",
    "publish_summary_semantic_validation_failed",
    "publish_summary_validation_failed",
    "publish_thread_failed",
    "publish_thread_overlap_unanswered",
    "publish_thread_source_required",
    "publish_thread_validation_failed",
    "specialist_aborted",
    "specialist_failed",
    "specialist_invalid_report",
    "specialist_not_started",
    "specialist_promise_rejected",
    "specialist_stopped",
    "specialist_timeout",
    "stale_head_replacement_exhausted",
    "submit_tool_mismatch",
    "summary_coverage_none",
    "tool_wrong_phase",
    "work_item_id_required",
  ],
  runtime: ["session_disposed", "session_send_failed", "session_send_in_progress"],
  settings: [
    "models_json_load_error",
    "models_json_model_not_found",
    "models_json_path_not_found",
    "models_json_unknown_provider_no_catalog",
    "models_json_unresolvable_api",
  ],
  tool: ["codemode_worker_busy", "input_validation_failed", "submit_rejected"],
  triage: [
    "cancelled",
    "closed_pull_request",
    "commit_fix_duplicate",
    "control_path_blocked",
    "file_changed_since_read",
    "file_not_read",
    "fix_budget_reached",
    "invalid_preview",
    "invalid_stored_push",
    "missing_submit",
    "old_text_ambiguous",
    "old_text_not_found",
    "path_exists",
    "path_not_implicated",
    "preview_push_blocked",
    "produce_push_blocked",
    "sensitive_path_blocked",
    "stale_head_push",
    "symlink_escape_blocked",
    "unknown_thread",
    "unsafe_new_file_blocked",
    "validation_failed",
  ],
  verification: ["missing_submit", "sensitive_path_blocked", "validation_failed"],
  webhook: ["parse_failed"],
} as const satisfies Record<string, readonly string[]>;

export type AppErrorDomain = keyof typeof APP_ERROR_KINDS;
export type AppErrorKind<D extends AppErrorDomain = AppErrorDomain> =
  (typeof APP_ERROR_KINDS)[D][number];
export type AppErrorShape = {
  readonly [D in AppErrorDomain]: { readonly domain: D; readonly kind: AppErrorKind<D> };
}[AppErrorDomain];
export type AppErrorCode = {
  readonly [D in AppErrorDomain]: `${D}.${AppErrorKind<D>}`;
}[AppErrorDomain];

export type AppErrorContext = Record<string, unknown>;
export type AppErrorInit = AppErrorShape & {
  readonly message: string;
  readonly context?: AppErrorContext;
  readonly cause?: unknown;
};

type SerializedCause =
  | SerializedAppError
  | {
      readonly errorMessage: string;
      readonly errorName?: string;
      readonly errorCause?: SerializedCause;
      readonly rawValue?: unknown;
    };

export type SerializedAppError = {
  readonly errorCode: AppErrorCode;
  readonly errorMessage: string;
  readonly errorContext: AppErrorContext;
  readonly errorCause?: SerializedCause;
};

export class AppError extends Error {
  readonly domain: AppErrorShape["domain"];
  readonly kind: AppErrorShape["kind"];
  readonly code: AppErrorCode;
  readonly context: AppErrorContext;

  constructor(init: AppErrorInit) {
    super(init.message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = "AppError";
    this.domain = init.domain;
    this.kind = init.kind;
    this.code = `${init.domain}.${init.kind}` as AppErrorCode;
    this.context = init.context ?? {};
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function stringifyUnknown(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "symbol") return value.description ?? "Symbol";
  try {
    return JSON.stringify(value) || fallback;
  } catch {
    return fallback;
  }
}

export function throwIfAborted(
  signal: AbortSignal | undefined,
  init: { readonly message: string; readonly context?: AppErrorContext },
) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (isAppError(reason)) throw reason;
  if (reason !== undefined) {
    throw toAppError(reason, {
      domain: "agent_work",
      kind: "execution_aborted",
      ...(init.context !== undefined ? { context: init.context } : {}),
    });
  }
  throw new AppError({
    domain: "agent_work",
    kind: "execution_aborted",
    message: init.message,
    ...(init.context !== undefined ? { context: init.context } : {}),
  });
}

export function toAppError(
  error: unknown,
  fallback: AppErrorShape & { readonly context?: AppErrorContext },
): AppError {
  if (isAppError(error)) return error;
  if (error instanceof Error) {
    return new AppError({ ...fallback, message: error.message, cause: error });
  }
  let rawValue: unknown = typeof error;
  if (
    error === null ||
    typeof error === "string" ||
    typeof error === "number" ||
    typeof error === "boolean"
  ) {
    rawValue = error;
  } else if (typeof error === "bigint") {
    rawValue = error.toString();
  } else {
    try {
      rawValue = JSON.parse(stringifyUnknown(error, ""));
    } catch {
      rawValue = typeof error;
    }
  }
  return new AppError({
    ...fallback,
    message: stringifyUnknown(error, Object.prototype.toString.call(error)),
    context: { ...fallback.context, rawValue },
  });
}

function serializeCause(cause: unknown, seen: WeakSet<object>): SerializedCause | undefined {
  if (cause == null) return undefined;
  if (isAppError(cause)) return serializeAppErrorInner(cause, seen);
  if (cause instanceof Error) {
    if (seen.has(cause)) return { errorMessage: "[circular]" };
    seen.add(cause);
    try {
      const errorCause = serializeCause(cause.cause, seen);
      return {
        errorMessage: sanitizeTelemetryString(cause.message),
        errorName: sanitizeTelemetryString(cause.name),
        ...(errorCause !== undefined ? { errorCause } : {}),
      };
    } finally {
      seen.delete(cause);
    }
  }
  const rawValue = sanitizeTelemetryValue(cause);
  return {
    errorMessage: stringifyUnknown(rawValue, "[unsupported]"),
    ...(typeof rawValue === "object" && rawValue !== null ? { rawValue } : {}),
  };
}

function serializeAppErrorInner(error: AppError, seen: WeakSet<object>): SerializedAppError {
  if (seen.has(error)) {
    return { errorCode: error.code, errorMessage: "[circular]", errorContext: {} };
  }
  seen.add(error);
  try {
    const errorCause = serializeCause(error.cause, seen);
    const context = sanitizeTelemetryValue(error.context);
    return {
      errorCode: error.code,
      errorMessage: sanitizeTelemetryString(error.message),
      errorContext: isRecord(context) ? context : {},
      ...(errorCause !== undefined ? { errorCause } : {}),
    };
  } finally {
    seen.delete(error);
  }
}

export function serializeAppError(error: AppError): SerializedAppError {
  return serializeAppErrorInner(error, new WeakSet());
}

function setField(target: object, key: string, value: unknown) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

export function sanitizeErrorForTelemetry(error: unknown): Error {
  const serialized = isAppError(error) ? serializeAppError(error) : undefined;
  const rawSanitized = error instanceof Error ? undefined : sanitizeTelemetryValue(error);
  const message =
    serialized?.errorMessage ??
    sanitizeTelemetryString(
      error instanceof Error ? error.message : stringifyUnknown(rawSanitized, "[unsupported]"),
    );
  const safe = new Error(message);
  safe.name = serialized
    ? "AppError"
    : sanitizeTelemetryString(error instanceof Error ? error.name : "Error");

  if (serialized) {
    setField(safe, "code", serialized.errorCode);
    setField(safe, "context", serialized.errorContext);
    setField(safe, "errorCode", serialized.errorCode);
    setField(safe, "errorMessage", serialized.errorMessage);
    setField(safe, "errorContext", serialized.errorContext);
    if (serialized.errorCause !== undefined) {
      setField(safe, "cause", serialized.errorCause);
      setField(safe, "errorCause", serialized.errorCause);
    }
    return safe;
  }
  if (error instanceof Error) {
    const sanitized = sanitizeTelemetryValue(error);
    if (isRecord(sanitized)) {
      for (const [key, value] of Object.entries(sanitized)) {
        if (key !== "name" && key !== "message") setField(safe, key, value);
      }
    }
  } else if (typeof error === "object" && error !== null) {
    setField(safe, "rawValue", rawSanitized);
  }
  return safe;
}

export function errorLogFields(error: unknown): Partial<SerializedAppError> {
  return isAppError(error) ? serializeAppError(error) : {};
}

export function errorAnalyticsFields(error: unknown): Record<string, unknown> {
  return { ...errorLogFields(error) };
}
