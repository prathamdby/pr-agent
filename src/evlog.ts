import {
  createRequestLogger,
  initLogger,
  log as globalLog,
  type AuditableLogger,
  type RequestLogger,
  withAuditMethods,
} from "evlog";
import { createLoggerStorage } from "evlog/toolkit";
import { captureException, isAnalyticsEnabled } from "./analytics/index.ts";
import { errorAnalyticsFields, sanitizeErrorForTelemetry } from "./errors/appError.ts";
import { LOG_MAX_WIDE_EVENTS, type Config } from "./settings/index.ts";
import { sanitizeTelemetryRecord } from "./security/redact.ts";
import { isRecord } from "./util/typeGuards.ts";

export type { RequestLogger };
export type WideEventLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<WideEventLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
let minLevel: WideEventLevel = "info";
let maxWideEvents = LOG_MAX_WIDE_EVENTS;

const { storage, useLogger: useLoggerFromStorage } = createLoggerStorage(
  "evlog: call initEvlog() at boot and run handlers inside runWithOperationLogger()",
);

const levelEnabled = (level: WideEventLevel) => LEVEL_RANK[level] >= LEVEL_RANK[minLevel];

export function tryUseLogger(): RequestLogger | undefined {
  try {
    return useLoggerFromStorage();
  } catch {
    return undefined;
  }
}

function getEvents(logger: RequestLogger): Array<Record<string, unknown>> {
  const existing: unknown = logger.getContext().events;
  if (Array.isArray(existing) && existing.every(isRecord)) return existing;
  const events: Array<Record<string, unknown>> = [];
  logger.set({ events });
  return events;
}

export function recordEvent(
  logger: RequestLogger,
  event: string,
  fields?: Record<string, unknown>,
  level: WideEventLevel = "info",
) {
  if (!levelEnabled(level)) return;
  const events = getEvents(logger);
  if (events.length >= maxWideEvents) {
    const dropped = logger.getContext().eventsDropped;
    logger.set({
      eventsDropped: (typeof dropped === "number" ? dropped : 0) + 1,
      lastEvent: "events_truncated",
    });
    return;
  }
  events.push({ event, level, ...(fields ? sanitizeTelemetryRecord(fields) : {}), at: Date.now() });
  logger.set({ lastEvent: event });
}

function emitLog(
  level: WideEventLevel,
  globalFn: (payload: Record<string, unknown>) => void,
  event: string,
  meta?: Record<string, unknown>,
) {
  const safeMeta = sanitizeTelemetryRecord(meta);
  const logger = tryUseLogger();
  if (logger) {
    recordEvent(logger, event, safeMeta, level);
    return;
  }
  if (!levelEnabled(level)) return;
  globalFn(safeMeta ? { event, ...safeMeta } : { event });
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
  const safeMeta = sanitizeTelemetryRecord(rest);
  emitLog(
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
  },
) {
  minLevel = logLevel;
  maxWideEvents = options?.maxWideEvents ?? LOG_MAX_WIDE_EVENTS;
  const isProd = process.env.NODE_ENV === "production";
  initLogger({
    env: { service: "pr-agent", environment: process.env.NODE_ENV ?? "development" },
    minLevel: logLevel,
    pretty: options?.pretty ?? !isProd,
    redact: options?.redact ?? isProd,
    silent: options?.silent ?? false,
    _suppressDrainWarning: options?.suppressDrainWarning ?? false,
  });
}

export function createOperationLogger(meta: OperationLoggerMeta): AuditableLogger {
  const logger = withAuditMethods(
    createRequestLogger({ method: meta.method, path: meta.path, requestId: meta.requestId }),
  );
  const safeContext = sanitizeTelemetryRecord(meta.context);
  if (safeContext !== undefined) logger.set(safeContext);
  return logger;
}

async function emitPrepared(logger: RequestLogger, overrides?: Record<string, unknown>) {
  const context = logger.getContext();
  const safeContext = sanitizeTelemetryRecord(context);
  if (safeContext !== undefined && safeContext !== context) logger.set(safeContext);
  const events = getEvents(logger);
  let write = 0;
  for (const entry of events) {
    const lvl =
      typeof entry.level === "string" && Object.hasOwn(LEVEL_RANK, entry.level)
        ? (entry.level as WideEventLevel)
        : "info";
    if (levelEnabled(lvl)) {
      events[write] = entry;
      write++;
    }
  }
  events.length = write;
  logger.set({ emitted: true });
  await Promise.resolve(logger.emit(overrides));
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
      } catch {}
    }
  });
}

export async function emitOperationLogger(
  logger: RequestLogger,
  overrides?: Record<string, unknown>,
) {
  await emitPrepared(logger, overrides);
}
