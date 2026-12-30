import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { createPostHogAiCapture, type AiCapture } from "../analytics/index.ts";
import { errorCode, isAppError } from "../errors/appError.ts";
import { classifyFailure } from "../errors/classifiedFailure.ts";
import { logWarn } from "../evlog.ts";
import {
  createSecretRedactor,
  sanitizeTelemetryString,
  sanitizeTelemetryValue,
} from "../security/redact.ts";
import {
  type Config,
  SHUTDOWN_SETTLE_TIMEOUT_MS,
  TRACE_QUEUE_HIGH_WATER_RATIO,
  TRACE_QUEUE_HIGH_WATER_RESET_RATIO,
} from "../settings/index.ts";
import { isPlainObject } from "../util/typeGuards.ts";

export const TRACE_EVENT_BYTES = 1024 * 1024;
export const TRACE_CONTENT_TRUNCATED = "[trace content truncated]";
export const TRACE_MESSAGE_CHARS = 8_192;
export const TRACE_SYSTEM_CHARS = 24_576;
export const TRACE_TOOL_STATE_CHARS = 16_384;
export const TRACE_ERROR_CHARS = 2_000;
export const TRACE_FINDING_CHARS = 500;
export const TRACE_FINDING_LIMIT = 12;
export const TRACE_LAST_TURNS = 6;

const CONTENT_KEYS = new Set([
  "$ai_input",
  "$ai_output_choices",
  "$ai_tools",
  "$ai_input_state",
  "$ai_output_state",
  "codemode_host_calls",
]);

export type TraceStatus = "ok" | "error" | "cancelled";

export type PostHogPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "thinking"; readonly thinking: string }
  | {
      readonly type: "function";
      readonly id: string;
      readonly function: { readonly name: string; readonly arguments: unknown };
    }
  | { readonly type: "tool_result"; readonly tool_use_id: string; readonly content: string };

export type PostHogMessage = {
  readonly role: "system" | "user" | "assistant";
  readonly content: string | readonly PostHogPart[];
};

export type FindingSnapshot = {
  readonly file: string;
  readonly title: string;
  readonly severity?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly detail?: string;
};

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

export const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) || "";
  } catch {
    return TRACE_CONTENT_TRUNCATED;
  }
}

export function boundText(
  text: string,
  limit: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const marker = `\n${TRACE_CONTENT_TRUNCATED}`;
  return { text: `${text.slice(0, Math.max(0, limit - marker.length))}${marker}`, truncated: true };
}

function walkStrings(value: unknown, limit: number, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return boundText(value, limit).text;
  if (typeof value === "number" || typeof value === "boolean" || value == null) return value;
  if (depth >= 8 || typeof value !== "object" || seen.has(value)) return TRACE_CONTENT_TRUNCATED;
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => walkStrings(item, limit, depth + 1, seen));
  if (!isPlainObject(value)) return TRACE_CONTENT_TRUNCATED;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, walkStrings(v, limit, depth + 1, seen)]),
  );
}

export function boundTraceValue(value: unknown, stringLimit: number, totalLimit: number): unknown {
  try {
    const bounded = walkStrings(value, stringLimit, 0, new WeakSet());
    const json = safeJson(bounded);
    return json.length <= totalLimit ? bounded : boundText(json, totalLimit).text;
  } catch {
    return TRACE_CONTENT_TRUNCATED;
  }
}

export function toPostHogOutputChoices(parts: readonly PostHogPart[]): unknown[] {
  return parts.length === 0 ? [] : [{ role: "assistant", content: parts }];
}

export function findingSnapshots(value: unknown): FindingSnapshot[] {
  const found: FindingSnapshot[] = [];
  const visit = (current: unknown, depth: number, inFindings: boolean) => {
    if (found.length >= TRACE_FINDING_LIMIT || depth > 8) return;
    if (Array.isArray(current)) {
      for (const item of current) {
        if (
          inFindings &&
          isPlainObject(item) &&
          typeof item.file === "string" &&
          item.file.length > 0 &&
          typeof item.title === "string" &&
          item.title.length > 0 &&
          (typeof item.severity === "string" || typeof item.startLine === "number")
        ) {
          found.push({
            file: boundText(item.file, TRACE_FINDING_CHARS).text,
            title: boundText(item.title, TRACE_FINDING_CHARS).text,
            ...(typeof item.severity === "string" ? { severity: item.severity } : {}),
            ...(typeof item.startLine === "number" ? { startLine: item.startLine } : {}),
            ...(typeof item.endLine === "number" ? { endLine: item.endLine } : {}),
            ...(typeof item.detail === "string"
              ? { detail: boundText(item.detail, TRACE_FINDING_CHARS).text }
              : {}),
          });
        } else {
          visit(item, depth + 1, inFindings);
        }
      }
      return;
    }
    if (!isPlainObject(current)) return;
    for (const [key, item] of Object.entries(current)) {
      visit(item, depth + 1, inFindings || key === "findings");
    }
  };
  try {
    visit(value, 0, false);
  } catch {}
  return found;
}

function traceErrorFields(error: unknown): Record<string, unknown> {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  const code = errorCode(error);
  const statusRaw =
    error && typeof error === "object"
      ? (Reflect.get(error, "status") ?? Reflect.get(error, "statusCode"))
      : undefined;
  const httpStatus =
    typeof statusRaw === "number" && Number.isFinite(statusRaw) ? statusRaw : undefined;
  return {
    errorMessage: sanitizeTelemetryString(message),
    ...(code !== undefined ? { errorCode: code } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}

function metadataOnly(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { trace_content_dropped: true };
  for (const [k, v] of Object.entries(props)) {
    if (!CONTENT_KEYS.has(k)) {
      out[k] = typeof v === "string" && v.length > 256 ? TRACE_CONTENT_TRUNCATED : v;
    }
  }
  return out;
}

export type InitTracesOptions = {
  readonly captureAiContent?: boolean;
};

function buildProperties(
  exec: ExecutionState,
  draft: TraceDraft,
  redact: (v: unknown) => unknown,
  captureAiContent: boolean,
): Record<string, unknown> {
  const props: Record<string, unknown> = {
    $ai_trace_id: exec.executionId,
    $ai_session_id: exec.workItemId,
    $ai_span_id: draft.spanId,
    $ai_span_name: draft.spanName,
    $ai_provider: draft.provider,
    $ai_model: draft.model,
    $ai_latency: draft.latencyMs / 1000,
    $process_person_profile: false,
    status: draft.status,
    ...(draft.parentId != null ? { $ai_parent_id: draft.parentId } : {}),
    ...(draft.ttftMs != null ? { $ai_time_to_first_token: draft.ttftMs / 1000 } : {}),
    ...(draft.reasoningMs != null ? { reasoning_seconds: draft.reasoningMs / 1000 } : {}),
    ...(draft.isError ? { $ai_is_error: true } : {}),
    ...(draft.error != null ? { $ai_error: redact(draft.error) } : {}),
    ...(draft.phase != null ? { phase: draft.phase } : {}),
    ...(draft.role != null ? { session_role: draft.role } : {}),
    ...(draft.specialist != null ? { specialist_id: draft.specialist } : {}),
    ...(draft.inputTokens != null ? { $ai_input_tokens: draft.inputTokens } : {}),
    ...(draft.outputTokens != null ? { $ai_output_tokens: draft.outputTokens } : {}),
    ...(draft.cacheReadTokens != null ? { $ai_cache_read_tokens: draft.cacheReadTokens } : {}),
    ...(draft.cacheWriteTokens != null ? { $ai_cache_write_tokens: draft.cacheWriteTokens } : {}),
    ...(draft.cacheWrite1hTokens != null
      ? { $ai_cache_write_1h_tokens: draft.cacheWrite1hTokens }
      : {}),
    ...(draft.totalTokens != null ? { $ai_total_tokens: draft.totalTokens } : {}),
    ...(draft.costUsd != null && draft.costUsd > 0 ? { $ai_total_cost_usd: draft.costUsd } : {}),
    ...(exec.owner != null ? { owner: exec.owner } : {}),
    ...(exec.repo != null ? { repo: exec.repo } : {}),
    ...(exec.prNumber != null ? { pr_number: exec.prNumber } : {}),
    ...(exec.headSha != null ? { head_sha: exec.headSha } : {}),
    ...(captureAiContent && draft.input !== undefined ? { $ai_input: redact(draft.input) } : {}),
    ...(captureAiContent && draft.outputChoices !== undefined
      ? { $ai_output_choices: redact(draft.outputChoices) }
      : {}),
    ...(captureAiContent && draft.tools !== undefined ? { $ai_tools: redact(draft.tools) } : {}),
    ...(captureAiContent && draft.inputState !== undefined
      ? { $ai_input_state: redact(draft.inputState) }
      : {}),
    ...(captureAiContent && draft.outputState !== undefined
      ? { $ai_output_state: redact(draft.outputState) }
      : {}),
    ...(captureAiContent && draft.hostCalls !== undefined
      ? { codemode_host_calls: redact(draft.hostCalls) }
      : {}),
  };
  const extra = draft.extra == null ? undefined : redact({ ...draft.extra });
  if (isPlainObject(extra)) Object.assign(props, extra);
  return props;
}

const context = new AsyncLocalStorage<ExecutionState>();

const MAX_QUEUED = 400;
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
const RESERVE_QUEUED = 50;
const RESERVE_QUEUED_BYTES = 64 * 1024;
const FLUSH_MS = 500;

type QueuedEvent = {
  readonly event: string;
  readonly distinctId: string;
  readonly properties: Record<string, unknown>;
  readonly bytes: number;
  readonly reserve: boolean;
  readonly exec: ExecutionState;
};

function eventBytes(properties: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(properties));
}

function markerValue(value: unknown): string {
  return typeof value === "string"
    ? `${value.slice(0, 1024)}\n${TRACE_CONTENT_TRUNCATED}`
    : TRACE_CONTENT_TRUNCATED;
}

function truncatePart(part: unknown): unknown {
  if (!isPlainObject(part)) return part;
  const next: Record<string, unknown> = { ...part };
  for (const key of ["text", "thinking", "content", "arguments"]) {
    const field = next[key];
    if (typeof field === "string" && field.length > 2048) {
      next[key] = `${field.slice(0, 2048)}\n${TRACE_CONTENT_TRUNCATED}`;
    } else if (Array.isArray(field)) {
      next[key] = field.slice(0, 8).map(truncatePart);
    } else if (field != null && typeof field === "object") {
      try {
        const json = JSON.stringify(field);
        if (json.length > 2048) next[key] = `${json.slice(0, 2048)}\n${TRACE_CONTENT_TRUNCATED}`;
      } catch {
        next[key] = TRACE_CONTENT_TRUNCATED;
      }
    }
  }
  if (isPlainObject(next.function)) next.function = truncatePart(next.function);
  return next;
}

function elideInput(input: unknown): unknown {
  if (!Array.isArray(input)) return markerValue(input);
  const bounded = input.map((message) => {
    if (!isPlainObject(message)) return markerValue(message);
    const next: Record<string, unknown> = { ...message };
    if (typeof next.content === "string") next.content = markerValue(next.content);
    else if (Array.isArray(next.content)) next.content = next.content.slice(0, 8).map(truncatePart);
    return next;
  });
  return bounded.length < 3
    ? bounded
    : [bounded[0], { role: "user", content: TRACE_CONTENT_TRUNCATED }, bounded[bounded.length - 1]];
}

function shrinkHostCalls(value: unknown): unknown {
  if (!Array.isArray(value)) return markerValue(value);
  return value.map((call) => {
    if (!isPlainObject(call)) return call;
    const next: Record<string, unknown> = { ...call };
    for (const key of ["input", "output_preview"]) {
      const field = next[key];
      if (typeof field === "string" && field.length > 512) {
        next[key] = `${field.slice(0, 512)}\n${TRACE_CONTENT_TRUNCATED}`;
      }
    }
    return next;
  });
}

function fitProperties(
  properties: Record<string, unknown>,
): { readonly properties: Record<string, unknown>; readonly bytes: number } | undefined {
  let bytes = eventBytes(properties);
  if (bytes <= TRACE_EVENT_BYTES) return { properties, bytes };
  let next = properties;
  const check = () => {
    bytes = eventBytes(next);
    return bytes <= TRACE_EVENT_BYTES ? { properties: next, bytes } : undefined;
  };
  if (next.$ai_input !== undefined) {
    next = { ...next, $ai_input: elideInput(next.$ai_input) };
    const hit = check();
    if (hit) return hit;
    next = { ...next, $ai_input: [{ role: "user", content: TRACE_CONTENT_TRUNCATED }] };
    const hit2 = check();
    if (hit2) return hit2;
  }
  if (next.codemode_host_calls !== undefined) {
    next = { ...next, codemode_host_calls: shrinkHostCalls(next.codemode_host_calls) };
    const hit = check();
    if (hit) return hit;
    next = { ...next, codemode_host_calls: TRACE_CONTENT_TRUNCATED };
    const hit2 = check();
    if (hit2) return hit2;
  }
  for (const key of ["$ai_tools", "$ai_input_state", "$ai_output_state"] as const) {
    if (next[key] !== undefined) {
      next = { ...next, [key]: TRACE_CONTENT_TRUNCATED };
      const hit = check();
      if (hit) return hit;
    }
  }
  if (next.$ai_output_choices !== undefined) {
    const choices = Array.isArray(next.$ai_output_choices)
      ? next.$ai_output_choices.map(truncatePart)
      : markerValue(next.$ai_output_choices);
    next = { ...next, $ai_output_choices: choices };
    const hit = check();
    if (hit) return hit;
  }
  return undefined;
}

class TraceRecorder {
  private readonly redactor;
  private readonly captureAiContent: boolean;
  private capture: AiCapture | undefined;
  private loading: Promise<AiCapture> | undefined;
  private readonly loader: (() => Promise<AiCapture>) | undefined;
  private readonly queue: QueuedEvent[] = [];
  private queued = 0;
  private queuedBytes = 0;
  private reserveQueued = 0;
  private reserveBytes = 0;
  private queueHighWaterWarned = false;
  private flushing: Promise<void> | undefined;
  private closed = false;
  private readonly timer;

  constructor(
    cfg: Config,
    capture: AiCapture | (() => Promise<AiCapture>),
    options?: InitTracesOptions,
  ) {
    this.redactor = createSecretRedactor(cfg);
    this.captureAiContent = options?.captureAiContent === true;
    if (typeof capture === "function") this.loader = capture;
    else this.capture = capture;
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  addSecret(value: string | undefined) {
    this.redactor.addSecret(value);
  }

  redact(value: unknown): unknown {
    return sanitizeTelemetryValue(value, {
      redactString: (s) => this.redactor.redact(s),
    });
  }

  emit(exec: ExecutionState, draft: TraceDraft) {
    if (this.closed) return;
    try {
      const full = buildProperties(exec, draft, (v) => this.redact(v), this.captureAiContent);
      const fitted = fitProperties(full);
      if (!fitted) {
        logWarn("agent_trace_event_degraded", { kind: draft.spanName, bytes: TRACE_EVENT_BYTES });
      }
      let properties = fitted ? fitted.properties : metadataOnly(full);
      let degraded = fitted === undefined;
      let bytes = fitted ? fitted.bytes : eventBytes(properties);
      const isExec = draft.spanName === "execution" && draft.parentId === null;
      const reserve = this.queued >= MAX_QUEUED || this.queuedBytes + bytes > MAX_QUEUED_BYTES;
      if (reserve && !degraded && !isExec) {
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
        exec.dropped += 1;
        logWarn("agent_trace_span_dropped", { kind: draft.spanName, bytes });
        return;
      }
      if (degraded) exec.degraded += 1;
      else if (fitted && fitted.properties !== full) exec.truncated += 1;
      this.queue.push({
        distinctId:
          exec.installationId != null ? `installation:${exec.installationId}` : "pr-agent",
        event: draft.event,
        properties,
        bytes,
        reserve,
        exec,
      });
      if (reserve) {
        this.reserveQueued += 1;
        this.reserveBytes += bytes;
      } else {
        this.queued += 1;
        this.queuedBytes += bytes;
        if (
          !this.queueHighWaterWarned &&
          (this.queued >= MAX_QUEUED * TRACE_QUEUE_HIGH_WATER_RATIO ||
            this.queuedBytes >= MAX_QUEUED_BYTES * TRACE_QUEUE_HIGH_WATER_RATIO)
        ) {
          this.queueHighWaterWarned = true;
          logWarn("agent_trace_queue_high_water", {
            queued: this.queued,
            maxQueued: MAX_QUEUED,
            queuedBytes: this.queuedBytes,
            maxQueuedBytes: MAX_QUEUED_BYTES,
          });
        }
      }
    } catch (error) {
      logWarn("agent_trace_observer_failed", {
        spanName: draft.spanName,
        eventKind: draft.event,
        ...traceErrorFields(error),
      });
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
      const sink = await this.resolveCapture();
      if (!sink) return;
      for (const entry of batch) {
        sink.capture({
          distinctId: entry.distinctId,
          event: entry.event,
          properties: entry.properties,
        });
      }
      await sink.flush();
    } catch (error) {
      for (const entry of batch) {
        entry.exec.dropped += 1;
      }
      logWarn("agent_trace_send_failed", {
        count: batch.length,
        ...traceErrorFields(error),
      });
    } finally {
      this.queuedBytes -= bytes;
      this.reserveBytes -= reserveBytes;
      for (const entry of batch) {
        if (entry.reserve) this.reserveQueued -= 1;
        else this.queued -= 1;
      }
      if (
        this.queueHighWaterWarned &&
        this.queued < MAX_QUEUED * TRACE_QUEUE_HIGH_WATER_RESET_RATIO &&
        this.queuedBytes < MAX_QUEUED_BYTES * TRACE_QUEUE_HIGH_WATER_RESET_RATIO
      ) {
        this.queueHighWaterWarned = false;
      }
    }
  }

  private async resolveCapture(): Promise<AiCapture | undefined> {
    if (this.capture !== undefined) return this.capture;
    if (this.loading === undefined && this.loader !== undefined) {
      this.loading = this.loader()
        .then((sink) => {
          this.capture = sink;
          return sink;
        })
        .catch((error) => {
          this.loading = undefined;
          throw error;
        });
    }
    return this.loading;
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
          if (this.capture !== undefined) {
            await this.capture.shutdown(Math.max(0, deadline - Date.now()));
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

export function initTraces(
  cfg: Config,
  capture?: AiCapture,
  options?: InitTracesOptions,
): () => Promise<void> {
  if (cfg.runtime.role !== "worker") return async () => undefined;
  const token = cfg.posthog.projectToken.trim();
  if (!capture && token.length === 0) return async () => undefined;
  const previous = recorder;
  const active = new TraceRecorder(
    cfg,
    capture ?? (() => createPostHogAiCapture({ projectToken: token, host: cfg.posthog.host })),
    options,
  );
  recorder = active;
  if (previous) void previous.drain();
  return async () => {
    if (recorder === active) recorder = undefined;
    await active.drain();
  };
}

function makeExec(
  input: Omit<
    ExecutionState,
    | "executionSpanId"
    | "startedAt"
    | "status"
    | "errorCode"
    | "errorDetail"
    | "annotations"
    | "dropped"
    | "degraded"
    | "truncated"
  >,
): ExecutionState {
  return {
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
  };
}

function execDraft(exec: ExecutionState): TraceDraft {
  return {
    event: "$ai_span",
    spanId: exec.executionSpanId,
    parentId: null,
    spanName: "execution",
    provider: exec.provider,
    model: exec.model,
    status: exec.status,
    latencyMs: Date.now() - exec.startedAt,
    ...(exec.status === "error"
      ? { isError: true, error: exec.errorDetail ?? exec.errorCode ?? "error" }
      : {}),
    extra: {
      ...exec.annotations,
      trace_events_dropped: exec.dropped,
      trace_events_degraded: exec.degraded,
      trace_events_truncated: exec.truncated,
    },
  };
}

export function openTraceSession(input: {
  readonly provider: string;
  readonly model: string;
}): TraceHandle | undefined {
  const active = recorder;
  if (!active) return undefined;
  const current = context.getStore();
  const exec =
    current ??
    makeExec({
      executionId: randomUUID(),
      workItemId: null,
      provider: input.provider,
      model: input.model,
    });
  const owned = current == null;
  return {
    executionId: exec.executionId,
    workItemId: exec.workItemId,
    executionSpanId: exec.executionSpanId,
    provider: input.provider,
    model: input.model,
    addSecret: (v) => {
      active.addSecret(v);
    },
    redact: (v) => active.redact(v),
    emit: (draft) => {
      active.emit(exec, draft);
    },
    fail: (status, code) => {
      if (exec.status === "ok") {
        exec.status = status;
        exec.errorCode = code;
      }
    },
    closeOwnedExecution: () => {
      if (owned) active.emit(exec, execDraft(exec));
    },
  };
}

export function recordExecutionSpan(draft: Omit<TraceDraft, "provider" | "model" | "parentId">) {
  const active = recorder;
  const exec = context.getStore();
  if (!active || !exec) return;
  active.emit(exec, {
    ...draft,
    provider: exec.provider,
    model: exec.model,
    parentId: exec.executionSpanId,
  });
}

export function annotateExecution(input: {
  readonly extra: Readonly<Record<string, string | number | boolean | null>>;
}) {
  const exec = context.getStore();
  if (exec) Object.assign(exec.annotations, input.extra);
}

export async function startWorkTrace<T>(work: TraceWork, run: () => Promise<T>): Promise<T> {
  const active = recorder;
  if (!active) return run();
  const exec = makeExec(work);
  try {
    return await context.run(exec, run);
  } catch (error) {
    if (exec.status === "ok") {
      exec.status = "error";
      if (isAppError(error)) {
        exec.errorCode = error.code;
        exec.errorDetail = { code: error.code, message: error.message };
      } else {
        const classified = classifyFailure(error);
        exec.errorCode =
          classified.errorCode ?? `${classified.failureDomain}.${classified.errorKind}`;
        exec.errorDetail = {
          code: exec.errorCode,
          message: sanitizeTelemetryString(classified.errorMessage),
        };
      }
    }
    throw error;
  } finally {
    active.emit(exec, execDraft(exec));
  }
}
