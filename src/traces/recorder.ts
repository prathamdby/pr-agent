import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { AiCapture } from "../analytics/posthogSink.ts";
import { isAppError } from "../errors/appError.ts";
import { logWarn } from "../evlog.ts";
import { type Config, SHUTDOWN_SETTLE_TIMEOUT_MS } from "../settings/index.ts";
import { isPlainObject } from "../util/typeGuards.ts";
import { createTraceRedactor, redactTraceValue } from "./content.ts";

export const TRACE_EVENT_BYTES = 1024 * 1024;
const MAX_QUEUED = 400;
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
const RESERVE_QUEUED = 50;
const RESERVE_QUEUED_BYTES = 64 * 1024;
const METADATA_STRING_CHARS = 256;
const FLUSH_MS = 500;
const MARKER = "[trace content truncated]";
const CONTENT_KEYS: ReadonlySet<string> = new Set([
  "$ai_input",
  "$ai_output_choices",
  "$ai_tools",
  "$ai_input_state",
  "$ai_output_state",
  "codemode_host_calls",
]);

export type TraceStatus = "ok" | "error" | "cancelled";

export type TraceDraft = {
  readonly event: "$ai_generation" | "$ai_span";
  readonly spanId: string;
  readonly parentId: string | null;
  readonly spanName: string;
  readonly provider: string;
  readonly model: string;
  readonly status: TraceStatus;
  readonly latencyMs: number;
  readonly ttftMs?: number;
  readonly reasoningMs?: number;
  readonly isError?: boolean;
  readonly phase?: string;
  readonly role?: string;
  readonly specialist?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cacheWrite1hTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly input?: unknown;
  readonly outputChoices?: unknown;
  readonly error?: string | { readonly code: string; readonly message: string };
  readonly tools?: unknown;
  readonly inputState?: unknown;
  readonly outputState?: unknown;
  readonly hostCalls?: unknown;
  readonly extra?: Readonly<Record<string, string | number | boolean | null>>;
};

export type TraceWork = {
  readonly executionId: string;
  readonly workItemId: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly installationId: number;
  readonly provider: string;
  readonly model: string;
};

type ExecutionState = {
  readonly executionId: string;
  readonly executionSpanId: string;
  readonly workItemId: string | null;
  readonly owner?: string;
  readonly repo?: string;
  readonly prNumber?: number;
  readonly headSha?: string;
  readonly installationId?: number;
  readonly provider: string;
  readonly model: string;
  readonly startedAt: number;
  status: TraceStatus;
  errorCode: string | null;
  errorDetail: { readonly code: string; readonly message: string } | null;
  readonly annotations: Record<string, string | number | boolean | null>;
  dropped: number;
  degraded: number;
  truncated: number;
};

type QueuedEvent = {
  readonly event: string;
  readonly distinctId: string;
  readonly properties: Record<string, unknown>;
  readonly bytes: number;
  readonly reserve: boolean;
};

const context = new AsyncLocalStorage<ExecutionState>();

class TraceRecorder {
  private readonly redactor;
  private readonly queue: QueuedEvent[] = [];
  private queued = 0;
  private queuedBytes = 0;
  private reserveQueued = 0;
  private reserveBytes = 0;
  private flushing: Promise<void> | undefined;
  private closed = false;
  private readonly timer;
  private resolvedCapture: AiCapture | undefined;
  private readonly loadCapture: (() => Promise<AiCapture>) | undefined;
  private loadingCapture: Promise<AiCapture> | undefined;

  constructor(cfg: Config, capture: AiCapture | (() => Promise<AiCapture>)) {
    if (typeof capture === "function") {
      this.loadCapture = capture;
    } else {
      this.resolvedCapture = capture;
    }
    this.redactor = createTraceRedactor(cfg);
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  private async ensureCapture() {
    if (this.resolvedCapture !== undefined) return this.resolvedCapture;
    if (this.loadingCapture === undefined) {
      const loader = this.loadCapture;
      if (loader === undefined) return undefined;
      this.loadingCapture = loader()
        .then((sink) => {
          this.resolvedCapture = sink;
          return sink;
        })
        .catch((error) => {
          this.loadingCapture = undefined;
          throw error;
        });
    }
    return this.loadingCapture;
  }

  addSecret(value: string | undefined) {
    this.redactor.addSecret(value);
  }

  redact(value: unknown) {
    return ((pinnedReturn: unknown) => pinnedReturn)(
      redactTraceValue(value, (text) => this.redactor.redact(text)),
    );
  }

  emit(execution: ExecutionState, draft: TraceDraft) {
    if (this.closed) return;
    try {
      const full = propertiesFor(execution, draft, (value) => this.redact(value));
      const fitted = fitProperties(full);
      if (!fitted) {
        logWarn("agent_trace_event_degraded", { kind: draft.spanName, bytes: TRACE_EVENT_BYTES });
      }
      let properties = fitted ? fitted.properties : metadataOnly(full);
      let degraded = fitted === undefined;
      let bytes = fitted ? fitted.bytes : eventBytes(properties);
      const reserve = this.queued >= MAX_QUEUED || this.queuedBytes + bytes > MAX_QUEUED_BYTES;
      if (reserve && !degraded && !isExecutionSpan(draft)) {
        logWarn("agent_trace_span_degraded", { kind: draft.spanName, bytes });
        properties = metadataOnly(properties);
        degraded = true;
        bytes = eventBytes(properties);
      }
      if (
        bytes > TRACE_EVENT_BYTES ||
        (reserve &&
          (this.reserveQueued >= RESERVE_QUEUED ||
            this.reserveBytes + bytes > RESERVE_QUEUED_BYTES))
      ) {
        execution.dropped += 1;
        logWarn("agent_trace_span_dropped", { kind: draft.spanName, bytes });
        return;
      }
      if (degraded) execution.degraded += 1;
      else if (fitted && fitted.properties !== full) execution.truncated += 1;
      this.queue.push({
        event: draft.event,
        distinctId: distinctId(execution),
        properties,
        bytes,
        reserve,
      });
      if (reserve) {
        this.reserveQueued += 1;
        this.reserveBytes += bytes;
      } else {
        this.queued += 1;
        this.queuedBytes += bytes;
      }
    } catch {
      logWarn("agent_trace_observer_failed");
    }
  }

  async flush() {
    if (this.flushing) {
      await this.flushing;
      if (this.queue.length === 0) return;
    }
    const run = this.flushBatch();
    this.flushing = run;
    try {
      await run;
    } finally {
      if (this.flushing === run) this.flushing = undefined;
    }
  }

  private async flushBatch() {
    const batch = this.queue.splice(0, this.queue.length);
    if (batch.length === 0) return;
    let bytes = 0;
    let reserveBytes = 0;
    for (const entry of batch) {
      if (entry.reserve) reserveBytes += entry.bytes;
      else bytes += entry.bytes;
    }
    try {
      const capture = await this.ensureCapture();
      if (capture === undefined) return;
      for (const entry of batch) {
        capture.capture({
          distinctId: entry.distinctId,
          event: entry.event,
          properties: entry.properties,
        });
      }
      await capture.flush();
    } catch {
      logWarn("agent_trace_send_failed", { count: batch.length });
    } finally {
      this.queuedBytes -= bytes;
      this.reserveBytes -= reserveBytes;
      for (const entry of batch) {
        if (entry.reserve) this.reserveQueued -= 1;
        else this.queued -= 1;
      }
    }
  }

  async drain() {
    clearInterval(this.timer);
    this.closed = true;
    const deadline = Date.now() + SHUTDOWN_SETTLE_TIMEOUT_MS;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          await this.flushing;
          while (this.queue.length > 0) await this.flush();
          const capture = this.resolvedCapture;
          if (capture !== undefined) {
            const remaining = Math.max(0, deadline - Date.now());
            await capture.shutdown(remaining);
          }
        })(),
        new Promise<void>((resolve) => {
          timeout = setTimeout(
            () => {
              logWarn("agent_trace_shutdown_incomplete", { queued: this.queue.length });
              resolve();
            },
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}

let recorder: TraceRecorder | undefined;

export function initTraces(cfg: Config, capture?: AiCapture) {
  if (cfg.runtime.role !== "worker")
    return ((pinnedReturn: () => Promise<void>) => pinnedReturn)(async () => undefined);
  const token = cfg.posthog.projectToken.trim();
  if (!capture && token.length === 0)
    return ((pinnedReturn: () => Promise<void>) => pinnedReturn)(async () => undefined);
  const previous = recorder;
  recorder = undefined;
  let active: TraceRecorder | undefined;
  try {
    active = new TraceRecorder(
      cfg,
      capture ??
        (async () => {
          const { createPostHogAiCapture } = await import("../analytics/posthogSink.ts");
          return createPostHogAiCapture({ projectToken: token, host: cfg.posthog.host });
        }),
    );
    recorder = active;
  } catch {
    logWarn("agent_trace_init_failed");
  }
  if (previous) void previous.drain().catch(() => logWarn("agent_trace_drain_failed"));
  return ((pinnedReturn: () => Promise<void>) => pinnedReturn)(async () => {
    if (recorder === active) recorder = undefined;
    await active?.drain().catch(() => logWarn("agent_trace_drain_failed"));
  });
}

export type TraceHandle = {
  readonly executionId: string;
  readonly workItemId: string | null;
  readonly executionSpanId: string;
  readonly provider: string;
  readonly model: string;
  addSecret(value: string | undefined): void;
  redact(value: unknown): unknown;
  emit(draft: TraceDraft): void;
  fail(status: Exclude<TraceStatus, "ok">, errorCode: string): void;
  closeOwnedExecution(): void;
};

export function openTraceSession(input: { readonly provider: string; readonly model: string }) {
  const active = recorder;
  if (!active) return ((pinnedReturn: TraceHandle | undefined) => pinnedReturn)(undefined);
  const current = context.getStore();
  const execution =
    current ??
    executionState({
      executionId: randomUUID(),
      workItemId: null,
      provider: input.provider,
      model: input.model,
    });
  const owned = current == null;
  return ((pinnedReturn: TraceHandle | undefined) => pinnedReturn)(
    handle(active, execution, input.provider, input.model, owned),
  );
}

export function recordExecutionSpan(draft: Omit<TraceDraft, "provider" | "model" | "parentId">) {
  const active = recorder;
  const execution = context.getStore();
  if (!active || !execution) return;
  active.emit(execution, {
    ...draft,
    provider: execution.provider,
    model: execution.model,
    parentId: execution.executionSpanId,
  });
}

export function annotateExecution(input: {
  readonly extra: Readonly<Record<string, string | number | boolean | null>>;
}) {
  const execution = context.getStore();
  if (!execution) return;
  Object.assign(execution.annotations, input.extra);
}

export async function startWorkTrace<T>(work: TraceWork, run: () => Promise<T>) {
  const active = recorder;
  if (!active) return ((pinnedReturn: T | Promise<T>) => pinnedReturn)(run());
  const execution = executionState({
    executionId: work.executionId,
    workItemId: work.workItemId,
    owner: work.owner,
    repo: work.repo,
    prNumber: work.prNumber,
    headSha: work.headSha,
    installationId: work.installationId,
    provider: work.provider,
    model: work.model,
  });
  try {
    return ((pinnedReturn: T | Promise<T>) => pinnedReturn)(await context.run(execution, run));
  } catch (error) {
    if (execution.status === "ok") {
      execution.status = "error";
      execution.errorCode = "execution_failed";
      if (isAppError(error)) execution.errorDetail = { code: error.code, message: error.message };
    }
    throw error;
  } finally {
    active.emit(execution, executionDraft(execution));
  }
}

function handle(
  active: TraceRecorder,
  execution: ExecutionState,
  provider: string,
  model: string,
  owned: boolean,
) {
  return ((pinnedReturn: TraceHandle) => pinnedReturn)({
    executionId: execution.executionId,
    workItemId: execution.workItemId,
    executionSpanId: execution.executionSpanId,
    provider,
    model,
    addSecret(value) {
      active.addSecret(value);
    },
    redact(value) {
      return active.redact(value);
    },
    emit(draft) {
      active.emit(execution, draft);
    },
    fail(status, errorCode) {
      if (execution.status === "ok") {
        execution.status = status;
        execution.errorCode = errorCode;
      }
    },
    closeOwnedExecution() {
      if (!owned) return;
      active.emit(execution, executionDraft(execution));
    },
  });
}

function executionState(input: {
  readonly executionId: string;
  readonly workItemId: string | null;
  readonly owner?: string;
  readonly repo?: string;
  readonly prNumber?: number;
  readonly headSha?: string;
  readonly installationId?: number;
  readonly provider: string;
  readonly model: string;
}) {
  return ((pinnedReturn: ExecutionState) => pinnedReturn)({
    ...input,
    executionSpanId: randomUUID(),
    startedAt: Date.now(),
    status: "ok",
    errorCode: null,
    errorDetail: null,
    annotations: {},
    dropped: 0,
    degraded: 0,
    truncated: 0,
  });
}

function executionDraft(execution: ExecutionState) {
  return ((pinnedReturn: TraceDraft) => pinnedReturn)({
    event: "$ai_span",
    spanId: execution.executionSpanId,
    parentId: null,
    spanName: "execution",
    provider: execution.provider,
    model: execution.model,
    status: execution.status,
    latencyMs: Date.now() - execution.startedAt,
    ...(execution.status === "error"
      ? { isError: true, error: execution.errorDetail ?? execution.errorCode ?? "error" }
      : {}),
    extra: {
      ...execution.annotations,
      trace_events_dropped: execution.dropped,
      trace_events_degraded: execution.degraded,
      trace_events_truncated: execution.truncated,
    },
  });
}

function isExecutionSpan(draft: TraceDraft) {
  return ((pinnedReturn: boolean) => pinnedReturn)(
    draft.spanName === "execution" && draft.parentId === null,
  );
}

function distinctId(execution: ExecutionState) {
  return ((pinnedReturn: string) => pinnedReturn)(
    execution.installationId != null ? `installation:${execution.installationId}` : "pr-agent",
  );
}

function propertiesFor(
  execution: ExecutionState,
  draft: TraceDraft,
  redact: (value: unknown) => unknown,
) {
  const properties: Record<string, unknown> = {
    $ai_trace_id: execution.executionId,
    $ai_session_id: execution.workItemId,
    $ai_span_id: draft.spanId,
    $ai_span_name: draft.spanName,
    $ai_provider: draft.provider,
    $ai_model: draft.model,
    $ai_latency: draft.latencyMs / 1000,
    $process_person_profile: false,
    status: draft.status,
  };
  if (draft.parentId != null) properties.$ai_parent_id = draft.parentId;
  if (draft.ttftMs != null) properties.$ai_time_to_first_token = draft.ttftMs / 1000;
  if (draft.reasoningMs != null) properties.reasoning_seconds = draft.reasoningMs / 1000;
  if (draft.isError) properties.$ai_is_error = true;
  if (draft.error != null) properties.$ai_error = redact(draft.error);
  if (draft.phase != null) properties.phase = draft.phase;
  if (draft.role != null) properties.session_role = draft.role;
  if (draft.specialist != null) properties.specialist_id = draft.specialist;

  assignCount(properties, "$ai_input_tokens", draft.inputTokens);
  assignCount(properties, "$ai_output_tokens", draft.outputTokens);
  assignCount(properties, "$ai_cache_read_tokens", draft.cacheReadTokens);
  assignCount(properties, "$ai_cache_write_tokens", draft.cacheWriteTokens);
  assignCount(properties, "$ai_cache_write_1h_tokens", draft.cacheWrite1hTokens);
  assignCount(properties, "$ai_total_tokens", draft.totalTokens);
  if (draft.costUsd != null && draft.costUsd > 0) properties.$ai_total_cost_usd = draft.costUsd;

  if (execution.owner != null) properties.owner = execution.owner;
  if (execution.repo != null) properties.repo = execution.repo;
  if (execution.prNumber != null) properties.pr_number = execution.prNumber;
  if (execution.headSha != null) properties.head_sha = execution.headSha;

  if (draft.input !== undefined) properties.$ai_input = redact(draft.input);
  if (draft.outputChoices !== undefined)
    properties.$ai_output_choices = redact(draft.outputChoices);
  if (draft.tools !== undefined) properties.$ai_tools = redact(draft.tools);
  if (draft.inputState !== undefined) properties.$ai_input_state = redact(draft.inputState);
  if (draft.outputState !== undefined) properties.$ai_output_state = redact(draft.outputState);
  if (draft.hostCalls !== undefined) properties.codemode_host_calls = redact(draft.hostCalls);
  const extra = draft.extra == null ? undefined : redact(draft.extra);
  if (isPlainObject(extra)) Object.assign(properties, extra);
  return ((pinnedReturn: Record<string, unknown>) => pinnedReturn)(properties);
}

function assignCount(properties: Record<string, unknown>, key: string, value: number | undefined) {
  if (value != null) properties[key] = value;
}

function eventBytes(properties: Record<string, unknown>) {
  return ((pinnedReturn: number) => pinnedReturn)(Buffer.byteLength(JSON.stringify(properties)));
}

type FittedProperties = {
  readonly properties: Record<string, unknown>;
  readonly bytes: number;
};

function fitProperties(properties: Record<string, unknown>) {
  let bytes = eventBytes(properties);
  if (bytes <= TRACE_EVENT_BYTES)
    return ((pinnedReturn: FittedProperties | undefined) => pinnedReturn)({ properties, bytes });
  let next = properties;
  if (next.$ai_input !== undefined) {
    next = { ...next, $ai_input: elideInput(next.$ai_input) };
    bytes = eventBytes(next);
    if (bytes <= TRACE_EVENT_BYTES)
      return ((pinnedReturn: FittedProperties | undefined) => pinnedReturn)({
        properties: next,
        bytes,
      });
    next = { ...next, $ai_input: [{ role: "user", content: MARKER }] };
    bytes = eventBytes(next);
    if (bytes <= TRACE_EVENT_BYTES)
      return ((pinnedReturn: FittedProperties | undefined) => pinnedReturn)({
        properties: next,
        bytes,
      });
  }
  if (next.codemode_host_calls !== undefined) {
    next = { ...next, codemode_host_calls: shrinkHostCalls(next.codemode_host_calls) };
    bytes = eventBytes(next);
    if (bytes <= TRACE_EVENT_BYTES)
      return ((pinnedReturn: FittedProperties | undefined) => pinnedReturn)({
        properties: next,
        bytes,
      });
    next = { ...next, codemode_host_calls: MARKER };
    bytes = eventBytes(next);
    if (bytes <= TRACE_EVENT_BYTES)
      return ((pinnedReturn: FittedProperties | undefined) => pinnedReturn)({
        properties: next,
        bytes,
      });
  }
  if (next.$ai_tools !== undefined) {
    next = { ...next, $ai_tools: MARKER };
    bytes = eventBytes(next);
    if (bytes <= TRACE_EVENT_BYTES)
      return ((pinnedReturn: FittedProperties | undefined) => pinnedReturn)({
        properties: next,
        bytes,
      });
  }
  for (const key of ["$ai_input_state", "$ai_output_state"] as const) {
    if (next[key] !== undefined) {
      next = { ...next, [key]: MARKER };
      bytes = eventBytes(next);
      if (bytes <= TRACE_EVENT_BYTES)
        return ((pinnedReturn: FittedProperties | undefined) => pinnedReturn)({
          properties: next,
          bytes,
        });
    }
  }
  if (next.$ai_output_choices !== undefined) {
    next = { ...next, $ai_output_choices: truncateChoices(next.$ai_output_choices) };
    bytes = eventBytes(next);
    if (bytes <= TRACE_EVENT_BYTES)
      return ((pinnedReturn: FittedProperties | undefined) => pinnedReturn)({
        properties: next,
        bytes,
      });
  }
  return ((pinnedReturn: FittedProperties | undefined) => pinnedReturn)(undefined);
}

function metadataOnly(properties: Record<string, unknown>) {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(properties)) {
    if (CONTENT_KEYS.has(key)) continue;
    next[key] = typeof value === "string" && value.length > METADATA_STRING_CHARS ? MARKER : value;
  }
  next.trace_content_dropped = true;
  return ((pinnedReturn: Record<string, unknown>) => pinnedReturn)(next);
}

function elideInput(input: unknown) {
  if (!Array.isArray(input)) return ((pinnedReturn: unknown) => pinnedReturn)(markerValue(input));
  const bounded = input.map((message) => boundMessage(message));
  if (bounded.length < 3) return ((pinnedReturn: unknown) => pinnedReturn)(bounded);
  const head = bounded[0];
  const tail = bounded[bounded.length - 1];
  return ((pinnedReturn: unknown) => pinnedReturn)([head, { role: "user", content: MARKER }, tail]);
}

function boundMessage(message: unknown) {
  if (!isPlainObject(message))
    return ((pinnedReturn: unknown) => pinnedReturn)(markerValue(message));
  const next: Record<string, unknown> = { ...message };
  if (typeof next.content === "string") next.content = markerValue(next.content);
  else if (Array.isArray(next.content)) next.content = next.content.slice(0, 8).map(truncatePart);
  return ((pinnedReturn: unknown) => pinnedReturn)(next);
}

function markerValue(value: unknown) {
  if (typeof value === "string")
    return ((pinnedReturn: unknown) => pinnedReturn)(`${value.slice(0, 1024)}\n${MARKER}`);
  return ((pinnedReturn: unknown) => pinnedReturn)(MARKER);
}

function shrinkHostCalls(value: unknown) {
  if (!Array.isArray(value)) return ((pinnedReturn: unknown) => pinnedReturn)(markerValue(value));
  return ((pinnedReturn: unknown) => pinnedReturn)(
    value.map((call) => {
      if (!isPlainObject(call)) return call;
      const next: Record<string, unknown> = { ...call };
      for (const key of ["input", "output_preview"]) {
        const field = next[key];
        if (typeof field === "string" && field.length > 512) {
          next[key] = `${field.slice(0, 512)}\n${MARKER}`;
        }
      }
      return next;
    }),
  );
}

function truncateChoices(value: unknown) {
  if (!Array.isArray(value)) return ((pinnedReturn: unknown) => pinnedReturn)(markerValue(value));
  return ((pinnedReturn: unknown) => pinnedReturn)(value.map((choice) => truncatePart(choice)));
}

function truncatePart(part: unknown) {
  if (!isPlainObject(part)) return ((pinnedReturn: unknown) => pinnedReturn)(part);
  const next: Record<string, unknown> = { ...part };
  for (const key of ["text", "thinking", "content", "arguments"]) {
    const field = next[key];
    if (typeof field === "string" && field.length > 2048) {
      next[key] = `${field.slice(0, 2048)}\n${MARKER}`;
    } else if (Array.isArray(field)) {
      next[key] = field.slice(0, 8).map((item) => truncatePart(item));
    } else if (field != null && typeof field === "object") {
      try {
        const json = JSON.stringify(field);
        if (json.length > 2048) next[key] = `${json.slice(0, 2048)}\n${MARKER}`;
      } catch {
        next[key] = MARKER;
      }
    }
  }
  if (isPlainObject(next.function)) next.function = truncatePart(next.function);
  return ((pinnedReturn: unknown) => pinnedReturn)(next);
}
