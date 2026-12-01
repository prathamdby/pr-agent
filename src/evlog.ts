import { AsyncLocalStorage } from "node:async_hooks";
import { captureException, isAnalyticsEnabled } from "./analytics/index.ts";
import { errorAnalyticsFields, sanitizeErrorForTelemetry } from "./errors/appError.ts";
import { sanitizeTelemetryRecord } from "./security/sanitizeTelemetryValue.ts";
import { LOG_MAX_WIDE_EVENTS, type Config } from "./settings/index.ts";
import { isPlainObject, isRecord } from "./util/typeGuards.ts";

export type WideEventLevel = "debug" | "info" | "warn" | "error";

export type RequestLogger = {
  set(data: Record<string, unknown>): void;
  getContext(): Record<string, unknown>;
  error(error: Error | string, context?: Record<string, unknown>): void;
  emit(
    overrides?: Record<string, unknown>,
  ): Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
};

const LEVEL_RANK: Record<WideEventLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const DEFAULT_MAX_WIDE_EVENTS = LOG_MAX_WIDE_EVENTS;
const ERROR_FIELDS = [
  "code",
  "status",
  "statusText",
  "statusCode",
  "statusMessage",
  "data",
  "cause",
  "internal",
] as const;

const EVLOG_CONFIG_KEY = Symbol.for("pr-agent.evlog.config");

type EvlogRuntimeConfig = {
  minLevel: WideEventLevel;
  maxWideEvents: number;
  silent: boolean;
  pretty: boolean;
  environment: string;
};

function isEvlogRuntimeConfig(value: unknown): value is EvlogRuntimeConfig {
  return (
    isRecord(value) &&
    isWideEventLevel(value.minLevel) &&
    typeof value.maxWideEvents === "number" &&
    typeof value.silent === "boolean" &&
    typeof value.pretty === "boolean" &&
    typeof value.environment === "string"
  );
}

function loadRuntimeConfig() {
  const existing = Reflect.get(globalThis, EVLOG_CONFIG_KEY);
  if (isEvlogRuntimeConfig(existing)) return existing;
  const created: EvlogRuntimeConfig = {
    minLevel: "info",
    maxWideEvents: DEFAULT_MAX_WIDE_EVENTS,
    silent: false,
    pretty: false,
    environment: "development",
  };
  Reflect.set(globalThis, EVLOG_CONFIG_KEY, created);
  return created;
}

const runtimeConfig = loadRuntimeConfig();

const storage = new AsyncLocalStorage<RequestLogger>();

type LoggerState = {
  readonly context: Record<string, unknown>;
  readonly events: Array<Record<string, unknown>>;
  readonly dirtyKeys: Set<string>;
  readonly startedAt: number;
  eventsAttached: boolean;
  eventsDropped: number;
  hasError: boolean;
  hasWarn: boolean;
  emitted: boolean;
};

const loggerStates = new WeakMap<RequestLogger, LoggerState>();

function isLevelEnabled(level: WideEventLevel) {
  return ((pinnedReturn: boolean) => pinnedReturn)(
    LEVEL_RANK[level] >= LEVEL_RANK[runtimeConfig.minLevel],
  );
}

function isWideEventLevel(value: unknown): value is WideEventLevel {
  return typeof value === "string" && Object.hasOwn(LEVEL_RANK, value);
}

function mergeInto(target: Record<string, unknown>, source: Record<string, unknown>) {
  for (const key of Object.keys(source)) {
    const sourceVal = source[key];
    if (sourceVal === undefined || sourceVal === null) continue;
    const targetVal = target[key];
    if (sourceVal === targetVal) continue;
    if (isPlainObject(sourceVal) && isPlainObject(targetVal)) {
      mergeInto(targetVal, sourceVal);
    } else {
      target[key] = sourceVal;
    }
  }
}

function safeJsonLine(payload: Record<string, unknown>) {
  try {
    return JSON.stringify(payload);
  } catch {
    return JSON.stringify({
      timestamp: payload.timestamp,
      level: payload.level,
      service: payload.service,
      event: payload.event ?? "log_serialization_failed",
    });
  }
}

function formatPrettyLine(level: WideEventLevel, payload: Record<string, unknown>) {
  const ts = typeof payload.timestamp === "string" ? payload.timestamp.slice(11, 23) : "";
  const head = [
    ts,
    level.toUpperCase(),
    typeof payload.method === "string" ? payload.method : undefined,
    typeof payload.path === "string" ? payload.path : undefined,
    typeof payload.event === "string" ? payload.event : undefined,
    typeof payload.durationMs === "number" ? `${payload.durationMs}ms` : undefined,
  ]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(" ");
  return `${head} ${safeJsonLine(payload)}`;
}

function writeLogLine(level: WideEventLevel, payload: Record<string, unknown>) {
  if (runtimeConfig.silent) return;
  const line = `${runtimeConfig.pretty ? formatPrettyLine(level, payload) : safeJsonLine(payload)}\n`;
  if (level === "error" || level === "warn") {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
  }
}

function serializeErrorObject(error: Error | string) {
  const err = typeof error === "string" ? new Error(error) : error;
  const serialized: Record<string, unknown> = {
    name: err.name,
    message: err.message,
  };
  if (err.stack !== undefined) serialized.stack = err.stack;
  for (const field of ERROR_FIELDS) {
    if (field in err) {
      const value = Reflect.get(err, field);
      if (value !== undefined) serialized[field] = value;
    }
  }
  for (const key of Object.keys(err)) {
    if (!Object.hasOwn(serialized, key)) {
      const value = Reflect.get(err, key);
      if (value !== undefined) serialized[key] = value;
    }
  }
  return serialized;
}

export function tryUseLogger() {
  return ((pinnedReturn: RequestLogger | undefined) => pinnedReturn)(storage.getStore());
}

function eventsArrayFallback(logger: RequestLogger) {
  const existing: unknown = logger.getContext().events;
  if (Array.isArray(existing) && existing.every(isRecord))
    return ((pinnedReturn: Array<Record<string, unknown>>) => pinnedReturn)(existing);
  const events: Array<Record<string, unknown>> = [];
  logger.set({ events });
  return ((pinnedReturn: Array<Record<string, unknown>>) => pinnedReturn)(events);
}

function filterEventsInPlace(events: Array<Record<string, unknown>>) {
  let write = 0;
  for (let i = 0; i < events.length; i += 1) {
    const entry = events[i];
    const level = isWideEventLevel(entry.level) ? entry.level : "info";
    if (!isLevelEnabled(level)) continue;
    events[write] = entry;
    write += 1;
  }
  events.length = write;
}

function recordSanitizedEvent(
  logger: RequestLogger,
  event: string,
  safeFields: Record<string, unknown> | undefined,
  level: WideEventLevel,
) {
  const state = loggerStates.get(logger);
  if (state !== undefined) {
    if (level === "error") state.hasError = true;
    else if (level === "warn") state.hasWarn = true;
    if (!state.eventsAttached) {
      state.context.events = state.events;
      state.eventsAttached = true;
    }
    if (state.events.length >= runtimeConfig.maxWideEvents) {
      state.eventsDropped += 1;
      state.context.eventsDropped = state.eventsDropped;
      state.context.lastEvent = "events_truncated";
      return;
    }
    if (safeFields === undefined) {
      state.events.push({ event, level, at: Date.now() });
    } else {
      state.events.push({ event, level, ...safeFields, at: Date.now() });
    }
    state.context.lastEvent = event;
    return;
  }

  const events = eventsArrayFallback(logger);
  const ctx = logger.getContext();
  const dropped = typeof ctx.eventsDropped === "number" ? ctx.eventsDropped : 0;
  if (events.length >= runtimeConfig.maxWideEvents) {
    logger.set({ eventsDropped: dropped + 1, lastEvent: "events_truncated" });
    return;
  }
  if (safeFields === undefined) {
    events.push({ event, level, at: Date.now() });
  } else {
    events.push({ event, level, ...safeFields, at: Date.now() });
  }
  logger.set({ lastEvent: event });
}

export function recordEvent(
  logger: RequestLogger,
  event: string,
  fields?: Record<string, unknown>,
  level: WideEventLevel = "info",
) {
  if (!isLevelEnabled(level)) return;
  const safeFields = fields === undefined ? undefined : sanitizeTelemetryRecord(fields);
  recordSanitizedEvent(logger, event, safeFields, level);
}

function emitStandalone(
  level: WideEventLevel,
  event: string,
  safeMeta: Record<string, unknown> | undefined,
) {
  const payload: Record<string, unknown> =
    safeMeta === undefined
      ? {
          timestamp: new Date().toISOString(),
          level,
          service: "pr-agent",
          environment: runtimeConfig.environment,
          event,
        }
      : {
          timestamp: new Date().toISOString(),
          level,
          service: "pr-agent",
          environment: runtimeConfig.environment,
          event,
          ...safeMeta,
        };
  writeLogLine(level, payload);
}

function recordOrGlobal(
  level: WideEventLevel,
  event: string,
  meta?: Record<string, unknown>,
  alreadySanitized = false,
) {
  if (!isLevelEnabled(level)) return;
  const logger = storage.getStore();
  if (logger !== undefined) {
    const safeMeta = alreadySanitized ? meta : sanitizeTelemetryRecord(meta);
    recordSanitizedEvent(logger, event, safeMeta, level);
    return;
  }
  if (runtimeConfig.silent) return;
  const safeMeta = alreadySanitized ? meta : sanitizeTelemetryRecord(meta);
  emitStandalone(level, event, safeMeta);
}

export function logDebug(event: string, meta?: Record<string, unknown>) {
  recordOrGlobal("debug", event, meta);
}

export function logInfo(event: string, meta?: Record<string, unknown>) {
  recordOrGlobal("info", event, meta);
}

export function logWarn(event: string, meta?: Record<string, unknown>) {
  recordOrGlobal("warn", event, meta);
}

function analyticsDistinctIdFromMeta(meta?: Record<string, unknown>) {
  if (meta == null) return ((pinnedReturn: string) => pinnedReturn)("server");
  if (typeof meta.analyticsDistinctId === "string" && meta.analyticsDistinctId.length > 0) {
    return ((pinnedReturn: string) => pinnedReturn)(meta.analyticsDistinctId);
  }
  if (typeof meta.installationId === "number") {
    return ((pinnedReturn: string) => pinnedReturn)(`installation:${meta.installationId}`);
  }
  if (typeof meta.installationId === "string" && meta.installationId.length > 0) {
    return ((pinnedReturn: string) => pinnedReturn)(`installation:${meta.installationId}`);
  }
  return ((pinnedReturn: string) => pinnedReturn)("server");
}

function errorFromLogErrorArgs(event: string, meta?: Record<string, unknown>, error?: unknown) {
  if (error !== undefined)
    return ((pinnedReturn: Error) => pinnedReturn)(sanitizeErrorForTelemetry(error));
  if (typeof meta?.message === "string" && meta.message.length > 0) {
    return ((pinnedReturn: Error) => pinnedReturn)(
      sanitizeErrorForTelemetry(new Error(meta.message)),
    );
  }
  return ((pinnedReturn: Error) => pinnedReturn)(sanitizeErrorForTelemetry(new Error(event)));
}

function forwardLogErrorToAnalytics(
  event: string,
  meta?: Record<string, unknown>,
  error?: unknown,
) {
  if (!isAnalyticsEnabled()) return;

  const properties: Record<string, unknown> = { event };
  if (meta) {
    for (const [key, value] of Object.entries(meta)) {
      if (key === "analyticsDistinctId" || key === "error" || key === "err") continue;
      properties[key] = value;
    }
  }
  Object.assign(properties, errorAnalyticsFields(error));

  captureException(
    errorFromLogErrorArgs(event, meta, error),
    analyticsDistinctIdFromMeta(meta),
    properties,
  );
}

export function logError(event: string, meta?: Record<string, unknown>, error?: unknown) {
  const skipAnalyticsException = meta?.skipAnalyticsException === true;
  let rest = meta;
  if (meta != null && Object.hasOwn(meta, "skipAnalyticsException")) {
    const copy = { ...meta };
    delete copy.skipAnalyticsException;
    rest = copy;
  }
  const safeMeta = sanitizeTelemetryRecord(rest);
  recordOrGlobal("error", event, safeMeta, true);
  if (!skipAnalyticsException) forwardLogErrorToAnalytics(event, safeMeta, error);
}

export type OperationLoggerMeta = {
  readonly method: string;
  readonly path: string;
  readonly requestId?: string;
  readonly context?: Record<string, unknown>;
};

export function initEvlog(
  logLevel: Config["logging"]["level"],
  options?: {
    silent?: boolean;
    suppressDrainWarning?: boolean;
    maxWideEvents?: number;
    pretty?: boolean;
    redact?: boolean;
  },
) {
  runtimeConfig.minLevel = logLevel;
  runtimeConfig.maxWideEvents = options?.maxWideEvents ?? DEFAULT_MAX_WIDE_EVENTS;
  const isProduction = process.env.NODE_ENV === "production";
  runtimeConfig.environment = process.env.NODE_ENV ?? "development";
  runtimeConfig.pretty = options?.pretty ?? !isProduction;
  runtimeConfig.silent = options?.silent ?? false;
}

export function createOperationLogger(meta: OperationLoggerMeta) {
  const context: Record<string, unknown> = {
    method: meta.method,
    path: meta.path,
  };
  if (meta.requestId !== undefined) context.requestId = meta.requestId;
  if (meta.context !== undefined) {
    const safeContext = sanitizeTelemetryRecord(meta.context);
    if (safeContext !== undefined) mergeInto(context, safeContext);
  }

  const state: LoggerState = {
    context,
    events: [],
    dirtyKeys: new Set<string>(),
    startedAt: Date.now(),
    eventsAttached: false,
    eventsDropped: 0,
    hasError: false,
    hasWarn: false,
    emitted: false,
  };

  const logger: RequestLogger = {
    set(data) {
      if (state.emitted) return;
      mergeInto(state.context, data);
      for (const key of Object.keys(data)) {
        const val = data[key];
        if (val !== undefined && val !== null) state.dirtyKeys.add(key);
      }
    },
    getContext() {
      return state.context;
    },
    error(error, errorContext) {
      if (state.emitted) return;
      state.hasError = true;
      if (errorContext !== undefined) {
        mergeInto(state.context, errorContext);
        for (const key of Object.keys(errorContext)) {
          const val = errorContext[key];
          if (val !== undefined && val !== null) state.dirtyKeys.add(key);
        }
      }
      const errorObj = serializeErrorObject(error);
      if (isPlainObject(state.context.error)) {
        mergeInto(state.context.error, errorObj);
      } else {
        state.context.error = errorObj;
      }
      state.dirtyKeys.add("error");
    },
    emit(overrides) {
      if (state.emitted) return null;
      state.emitted = true;
      if (overrides !== undefined) {
        for (const key of Object.keys(overrides)) {
          if (key !== "_forceKeep") state.context[key] = overrides[key];
        }
      }
      const durationMs = Math.max(0, Date.now() - state.startedAt);
      const level: WideEventLevel = state.hasError ? "error" : state.hasWarn ? "warn" : "info";
      state.context.durationMs = durationMs;
      const wide: Record<string, unknown> = {
        timestamp: new Date().toISOString(),
        level,
        service: "pr-agent",
        environment: runtimeConfig.environment,
        ...state.context,
      };
      if (isLevelEnabled(level)) {
        writeLogLine(level, wide);
      }
      return wide;
    },
  };

  loggerStates.set(logger, state);
  return ((pinnedReturn: RequestLogger) => pinnedReturn)(logger);
}

async function emitPrepared(logger: RequestLogger, overrides?: Record<string, unknown>) {
  const state = loggerStates.get(logger);
  if (state !== undefined) {
    if (state.dirtyKeys.size > 0) {
      const dirtyPatch: Record<string, unknown> = {};
      for (const key of state.dirtyKeys) {
        if (Object.hasOwn(state.context, key)) {
          dirtyPatch[key] = state.context[key];
        }
      }
      const sanitized = sanitizeTelemetryRecord(dirtyPatch);
      if (sanitized !== undefined) {
        for (const key of Object.keys(sanitized)) {
          state.context[key] = sanitized[key];
        }
      }
      state.dirtyKeys.clear();
    }
    if (state.eventsAttached && state.events.length > 0) {
      filterEventsInPlace(state.events);
    }
    state.context.emitted = true;
    const safeOverrides = overrides === undefined ? undefined : sanitizeTelemetryRecord(overrides);
    await Promise.resolve(logger.emit(safeOverrides));
    return;
  }

  const context = logger.getContext();
  const safeContext = sanitizeTelemetryRecord(context);
  if (safeContext !== undefined && safeContext !== context) logger.set(safeContext);
  filterEventsInPlace(eventsArrayFallback(logger));
  logger.set({ emitted: true });
  const safeOverrides = overrides === undefined ? undefined : sanitizeTelemetryRecord(overrides);
  await Promise.resolve(logger.emit(safeOverrides));
}

export async function runWithOperationLogger<T>(meta: OperationLoggerMeta, fn: () => Promise<T>) {
  const opLog = createOperationLogger(meta);
  return ((pinnedReturn: T | Promise<T>) => pinnedReturn)(
    storage.run(opLog, async () => {
      try {
        return await fn();
      } catch (e) {
        opLog.error(sanitizeErrorForTelemetry(e));
        throw e;
      } finally {
        try {
          await emitPrepared(opLog);
        } catch {}
      }
    }),
  );
}

export async function emitOperationLogger(
  logger: RequestLogger,
  overrides?: Record<string, unknown>,
) {
  await emitPrepared(logger, overrides);
}
