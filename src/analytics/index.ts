import { errorAnalyticsFields, sanitizeErrorForTelemetry } from "../errors/appError.ts";
import {
  TRACE_PRESERVED_KEYS,
  sanitizePostHogEvent,
  sanitizeTelemetryRecord,
  sanitizeTelemetryString,
  type PostHogEventMessage,
  type TelemetrySanitizeOptions,
} from "../security/redact.ts";
import { ANALYTICS_SHUTDOWN_TIMEOUT_MS } from "../settings/index.ts";

export type CaptureEventInput = {
  readonly distinctId: string;
  readonly event: string;
  readonly properties?: Record<string, unknown>;
};

export type AnalyticsSink = {
  readonly captureEvent: (input: CaptureEventInput) => void;
  readonly captureException: (
    error: unknown,
    distinctId: string,
    properties?: Record<string, unknown>,
  ) => void;
  readonly shutdown: () => Promise<void>;
};

export type AiCapture = {
  capture(input: {
    readonly distinctId: string;
    readonly event: string;
    readonly properties: Record<string, unknown>;
  }): void;
  flush(): Promise<void>;
  shutdown(timeoutMs: number): Promise<void>;
};

const NOOP_SINK: AnalyticsSink = {
  captureEvent() {},
  captureException() {},
  async shutdown() {},
};

let state: { readonly sink: AnalyticsSink; readonly enabled: boolean } = {
  sink: NOOP_SINK,
  enabled: false,
};

function sanitizeBeforeSend<T extends PostHogEventMessage>(
  event: T | null,
  options?: TelemetrySanitizeOptions,
):
  | T
  | {
      readonly [key: string]: unknown;
      readonly event: string;
      readonly properties: Record<string | number, unknown> | undefined;
    }
  | null {
  if (event == null) return null;
  const sanitized = sanitizePostHogEvent(event, options);
  if (sanitized === event) return event;
  if (sanitized == null || typeof sanitized.event !== "string") return null;
  return {
    ...sanitized,
    event: sanitized.event,
    properties: sanitized.properties ?? undefined,
  };
}

export async function createPostHogAiCapture(opts: {
  readonly projectToken: string;
  readonly host: string;
}): Promise<AiCapture> {
  const { PostHog } = await import("posthog-node");
  const client = new PostHog(opts.projectToken, {
    ...(opts.host ? { host: opts.host } : {}),
    flushInterval: 0,
    maxQueueSize: 1000,
    enableExceptionAutocapture: false,
    enableFullAiCapture: true,
    before_send: (event) => sanitizeBeforeSend(event, { preserveKeys: TRACE_PRESERVED_KEYS }),
  });
  return {
    capture(input) {
      client.captureAi({
        distinctId: sanitizeTelemetryString(input.distinctId),
        event: input.event,
        properties:
          sanitizeTelemetryRecord(input.properties, { preserveKeys: TRACE_PRESERVED_KEYS }) ?? {},
      });
    },
    flush: () => client.flush(),
    shutdown: (timeoutMs) => client.shutdown(timeoutMs),
  };
}

export async function initAnalytics(opts: {
  readonly projectToken: string;
  readonly host: string;
}) {
  const projectToken = opts.projectToken.trim();
  if (!projectToken) {
    state = { sink: NOOP_SINK, enabled: false };
    return;
  }
  try {
    const { PostHog } = await import("posthog-node");
    const host = opts.host.trim();
    const client = new PostHog(projectToken, {
      ...(host ? { host } : {}),
      enableExceptionAutocapture: true,
      before_send: (event) => sanitizeBeforeSend(event),
    });
    state = {
      enabled: true,
      sink: {
        captureEvent(input) {
          client.capture({
            distinctId: input.distinctId,
            event: input.event,
            ...(input.properties !== undefined ? { properties: input.properties } : {}),
          });
        },
        captureException(error, distinctId, properties) {
          client.captureException(error, distinctId, properties);
        },
        shutdown: () => client.shutdown(ANALYTICS_SHUTDOWN_TIMEOUT_MS),
      },
    };
  } catch (error) {
    state = { sink: NOOP_SINK, enabled: false };
    throw error;
  }
}

export function initNoOpAnalytics() {
  state = { sink: NOOP_SINK, enabled: false };
}

export function isAnalyticsEnabled(): boolean {
  return state.enabled;
}

export function captureEvent(input: CaptureEventInput) {
  state.sink.captureEvent({
    ...input,
    distinctId: sanitizeTelemetryString(input.distinctId),
    ...(input.properties !== undefined
      ? { properties: sanitizeTelemetryRecord(input.properties) ?? {} }
      : {}),
  });
}

export function captureException(
  error: unknown,
  distinctId: string,
  properties?: Record<string, unknown>,
) {
  const safeProperties = sanitizeTelemetryRecord(properties);
  const safeErrorFields = errorAnalyticsFields(error);
  const forwarded =
    safeProperties === undefined && Object.keys(safeErrorFields).length === 0
      ? undefined
      : { ...safeProperties, ...safeErrorFields };
  state.sink.captureException(
    sanitizeErrorForTelemetry(error),
    sanitizeTelemetryString(distinctId),
    forwarded,
  );
}

export function shutdownAnalytics(): Promise<void> {
  const current = state.sink;
  state = { sink: NOOP_SINK, enabled: false };
  return current.shutdown();
}
