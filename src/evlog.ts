import { AsyncLocalStorage } from "node:async_hooks";
import { createRequestLogger, initLogger, log as globalLog, type RequestLogger } from "evlog";
import { captureException, isAnalyticsEnabled } from "./analytics/index.ts";
import {
  createLogShipper,
  type LogShipper,
  type LogShipperOptions,
} from "./analytics/logShipper.ts";
import { errorAnalyticsFields, sanitizeErrorForTelemetry } from "./errors/appError.ts";
import {
  LOG_MAX_WIDE_EVENTS,
  WIDE_EVENTS_HIGH_WATER_RATIO,
  type Config,
} from "./settings/index.ts";
import {
  sanitizeTelemetryRecord,
  sanitizeTelemetryRecordChanges,
  sanitizeTelemetryString,
  setDefaultPiiRedaction,
} from "./security/redact.ts";
import { processSecretRegistry } from "./security/secretRegistry.ts";
import { isRecord } from "./util/typeGuards.ts";
import { APP_VERSION } from "./version.ts";

export type { RequestLogger };
export type WideEventLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<WideEventLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
let minLevel: WideEventLevel = "info";
let maxWideEvents = LOG_MAX_WIDE_EVENTS;
const redactPii = true;
let redactEpoch = 1;
let logShipper: LogShipper | undefined;
setDefaultPiiRedaction(true);

const sanitizedEventEpochs = new WeakMap<Record<string, unknown>, number>();
const preparedLoggers = new WeakSet<RequestLogger>();
const highWaterWarnedLoggers = new WeakSet<RequestLogger>();

const storage = new AsyncLocalStorage<RequestLogger>();

const levelEnabled = (level: WideEventLevel) => LEVEL_RANK[level] >= LEVEL_RANK[minLevel];

export function tryUseLogger(): RequestLogger | undefined {
  return storage.getStore();
}

function getEvents(logger: RequestLogger): Array<Record<string, unknown>> {
  const existing: unknown = logger.getContext().events;
  if (Array.isArray(existing) && existing.every(isRecord)) return existing;
  const events: Array<Record<string, unknown>> = [];
  logger.set({ events });
  return events;
}

function recordDrop(logger: RequestLogger) {
  const dropped = logger.getContext().eventsDropped;
  logger.set({
    eventsDropped: (typeof dropped === "number" ? dropped : 0) + 1,
    eventsTruncated: true,
  });
}

function warnWideEventsHighWater(logger: RequestLogger, count: number) {
  if (maxWideEvents <= 0 || highWaterWarnedLoggers.has(logger)) return;
  if (count < Math.ceil(maxWideEvents * WIDE_EVENTS_HIGH_WATER_RATIO)) return;
  highWaterWarnedLoggers.add(logger);
  logger.set({ eventsHighWater: true });
  if (!levelEnabled("warn")) return;
  globalLog.warn({
    event: "wide_events_high_water",
    eventsCount: count,
    maxWideEvents,
    utilizationPct: Math.round((count / maxWideEvents) * 100),
  });
}

function appendSanitizedEvent(
  logger: RequestLogger,
  event: string,
  safeFields: Record<string, unknown> | undefined,
  level: WideEventLevel,
) {
  const events = getEvents(logger);
  const safeEvent = sanitizeTelemetryString(event, { redactPii });
  if (events.length >= maxWideEvents) {
    if (level === "warn" || level === "error") {
      const evictIndex = events.findIndex(
        (existing) => existing.level === "debug" || existing.level === "info",
      );
      if (evictIndex !== -1) {
        events.splice(evictIndex, 1);
        recordDrop(logger);
        const entry: Record<string, unknown> = {
          event: safeEvent,
          level,
          ...safeFields,
          at: Date.now(),
        };
        sanitizedEventEpochs.set(entry, redactEpoch);
        events.push(entry);
        logger.set({ lastEvent: safeEvent });
        return;
      }
    }
    recordDrop(logger);
    return;
  }
  const entry: Record<string, unknown> = {
    event: safeEvent,
    level,
    ...safeFields,
    at: Date.now(),
  };
  sanitizedEventEpochs.set(entry, redactEpoch);
  events.push(entry);
  logger.set({ lastEvent: safeEvent });
  warnWideEventsHighWater(logger, events.length);
}

export function recordEvent(
  logger: RequestLogger,
  event: string,
  fields?: Record<string, unknown>,
  level: WideEventLevel = "info",
) {
  if (!levelEnabled(level)) return;
  const safeFields =
    fields === undefined ? undefined : sanitizeTelemetryRecord(fields, { redactPii });
  appendSanitizedEvent(logger, event, safeFields, level);
}

function emitSanitizedLog(
  level: WideEventLevel,
  globalFn: (payload: Record<string, unknown>) => void,
  event: string,
  safeMeta: Record<string, unknown> | undefined,
) {
  if (!levelEnabled(level)) return;
  const logger = tryUseLogger();
  if (logger) {
    appendSanitizedEvent(logger, event, safeMeta, level);
    return;
  }
  const safeEvent = sanitizeTelemetryString(event, { redactPii });
  globalFn(safeMeta ? { event: safeEvent, ...safeMeta } : { event: safeEvent });
}

function emitLog(
  level: WideEventLevel,
  globalFn: (payload: Record<string, unknown>) => void,
  event: string,
  meta?: Record<string, unknown>,
) {
  if (!levelEnabled(level)) return;
  const safeMeta = meta === undefined ? undefined : sanitizeTelemetryRecord(meta, { redactPii });
  emitSanitizedLog(level, globalFn, event, safeMeta);
}

export const logDebug = (event: string, meta?: Record<string, unknown>) => {
  emitLog(
    "debug",
    (p) => {
      globalLog.debug(p);
    },
    event,
    meta,
  );
};
export const logInfo = (event: string, meta?: Record<string, unknown>) => {
  emitLog(
    "info",
    (p) => {
      globalLog.info(p);
    },
    event,
    meta,
  );
};
export const logWarn = (event: string, meta?: Record<string, unknown>) => {
  emitLog(
    "warn",
    (p) => {
      globalLog.warn(p);
    },
    event,
    meta,
  );
};

export function logError(event: string, meta?: Record<string, unknown>, error?: unknown) {
  const skip = meta?.skipAnalyticsException === true;
  const rest = meta == null ? undefined : { ...meta };
  if (rest && "skipAnalyticsException" in rest) delete rest.skipAnalyticsException;
  const safeMeta = sanitizeTelemetryRecord(rest, { redactPii });
  emitSanitizedLog(
    "error",
    (p) => {
      globalLog.error(p);
    },
    event,
    safeMeta,
  );
  if (skip || !isAnalyticsEnabled()) return;

  const distinctId =
    typeof safeMeta?.analyticsDistinctId === "string" && safeMeta.analyticsDistinctId.length > 0
      ? safeMeta.analyticsDistinctId
      : typeof safeMeta?.installationId === "number" ||
          (typeof safeMeta?.installationId === "string" && safeMeta.installationId.length > 0)
        ? `installation:${safeMeta.installationId}`
        : "server";
  const properties: Record<string, unknown> = { event, ...errorAnalyticsFields(error) };
  if (safeMeta) {
    for (const [key, value] of Object.entries(safeMeta)) {
      if (key !== "analyticsDistinctId" && key !== "error" && key !== "err")
        properties[key] = value;
    }
  }
  const errObj =
    error !== undefined
      ? sanitizeErrorForTelemetry(error)
      : sanitizeErrorForTelemetry(
          new Error(
            typeof safeMeta?.message === "string" && safeMeta.message.length > 0
              ? safeMeta.message
              : event,
          ),
        );
  captureException(errObj, distinctId, properties);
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
    shipTo?: LogShipperOptions;
  },
) {
  minLevel = logLevel;
  maxWideEvents = options?.maxWideEvents ?? LOG_MAX_WIDE_EVENTS;
  const isProd = process.env.NODE_ENV === "production";
  redactEpoch += 1;
  setDefaultPiiRedaction(true);
  const shipToken = options?.shipTo?.projectToken.trim() ?? "";
  if (shipToken.length > 0) {
    processSecretRegistry.register(shipToken);
  }
  logShipper =
    options?.shipTo != null && shipToken.length > 0
      ? createLogShipper({
          ...options.shipTo,
          onLog: (level, event, meta) => {
            if (level === "warn") logWarn(event, meta);
            else logInfo(event, meta);
          },
        })
      : undefined;
  initLogger({
    env: {
      service: "pr-agent",
      environment: process.env.NODE_ENV ?? "development",
      version: APP_VERSION,
    },
    minLevel: logLevel,
    pretty: options?.pretty ?? !isProd,
    redact: {
      builtins: false,
      replacement: "[redacted]",
      paths: [
        "password",
        "passwd",
        "secret",
        "token",
        "authorization",
        "cookie",
        "apiKey",
        "api_key",
        "privateKey",
        "clientSecret",
        "databaseUrl",
      ],
    },
    silent: options?.silent ?? false,
    _suppressDrainWarning: options?.suppressDrainWarning ?? false,
    ...(logShipper ? { drain: logShipper.push } : {}),
  });
}

export async function flushShippedLogs() {
  await logShipper?.flush();
}

function sanitizeLoggerContext(logger: RequestLogger, includePii: boolean, ensureEvents: boolean) {
  const context = logger.getContext();
  const existingEvents: unknown = context.events;
  if (Array.isArray(existingEvents) && existingEvents.every(isRecord)) {
    let write = 0;
    for (const entry of existingEvents) {
      const lvl =
        typeof entry.level === "string" && Object.hasOwn(LEVEL_RANK, entry.level)
          ? (entry.level as WideEventLevel)
          : "info";
      if (!levelEnabled(lvl)) continue;
      if (sanitizedEventEpochs.get(entry) === redactEpoch) {
        existingEvents[write] = entry;
      } else {
        const sanitized = sanitizeTelemetryRecord(entry, { redactPii: includePii }) ?? {};
        sanitizedEventEpochs.set(sanitized, redactEpoch);
        existingEvents[write] = sanitized;
      }
      write += 1;
    }
    existingEvents.length = write;
  } else if (ensureEvents) {
    logger.set({ events: [] });
  }

  const updates = sanitizeTelemetryRecordChanges(context, {
    redactPii: includePii,
    skipKey: "events",
  });
  if (updates === null) return;
  for (const key of Object.keys(updates)) {
    if (Array.isArray(context[key]) && Array.isArray(updates[key])) {
      logger.set({ [key]: 0 });
    }
  }
  logger.set(updates);
}

export function createOperationLogger(meta: OperationLoggerMeta): RequestLogger {
  const logger = createRequestLogger({
    method: sanitizeTelemetryString(meta.method, { redactPii }),
    path: sanitizeTelemetryString(meta.path, { redactPii }),
    ...(meta.requestId !== undefined
      ? { requestId: sanitizeTelemetryString(meta.requestId, { redactPii }) }
      : {}),
  });
  if (meta.context !== undefined) {
    const safeContext = sanitizeTelemetryRecord(meta.context, { redactPii });
    if (safeContext !== undefined) logger.set(safeContext);
  }
  const baseEmit = logger.emit.bind(logger);
  logger.emit = (overrides) => {
    if (!preparedLoggers.has(logger)) {
      sanitizeLoggerContext(logger, redactPii, false);
    }
    const safeOverrides =
      overrides === undefined ? undefined : sanitizeTelemetryRecord(overrides, { redactPii });
    return baseEmit(safeOverrides);
  };
  return logger;
}

async function emitPrepared(logger: RequestLogger, overrides?: Record<string, unknown>) {
  sanitizeLoggerContext(logger, redactPii, true);
  const safeOverrides =
    overrides === undefined ? undefined : sanitizeTelemetryRecord(overrides, { redactPii });
  logger.set({ emitted: true });
  preparedLoggers.add(logger);
  try {
    await Promise.resolve(logger.emit(safeOverrides));
  } finally {
    preparedLoggers.delete(logger);
  }
}

export async function runWithOperationLogger<T>(
  meta: OperationLoggerMeta,
  fn: () => Promise<T>,
): Promise<T> {
  const opLog = createOperationLogger(meta);
  return storage.run(opLog, async () => {
    try {
      return await fn();
    } catch (error) {
      opLog.error(sanitizeErrorForTelemetry(error));
      throw error;
    } finally {
      try {
        await emitPrepared(opLog);
      } catch (emitError) {
        try {
          const safeError = sanitizeErrorForTelemetry(emitError);
          globalLog.error({
            event: "evlog_emit_failed",
            method: sanitizeTelemetryString(meta.method, { redactPii }),
            path: sanitizeTelemetryString(meta.path, { redactPii }),
            errorName: safeError.name,
            errorMessage: safeError.message,
          });
        } catch {}
      }
    }
  });
}

export async function emitOperationLogger(
  logger: RequestLogger,
  overrides?: Record<string, unknown>,
) {
  await emitPrepared(logger, overrides);
}
