import type { DrainContext, WideEvent } from "evlog";
import { createDrainPipeline } from "evlog/pipeline";
import { sendBatchToPostHog } from "evlog/posthog";
import { sanitizeErrorForTelemetry } from "../errors/appError.ts";
import { egressGateway } from "../security/egressGateway.ts";
import {
  LOG_SHIPPING_MAX_QUEUED_BYTES,
  LOG_SHIPPING_MAX_QUEUED_LINES,
  LOG_SHIPPING_MAX_REQUEST_BYTES,
  LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS,
  type Config,
} from "../settings/index.ts";

const RECORD_ENVELOPE_BYTES = 512;
const ATTRIBUTE_ENVELOPE_BYTES = 64;

export type LogShipperLogFn = (
  level: "info" | "warn",
  event: string,
  meta: Record<string, unknown>,
) => void;

export type LogShipperOptions = Config["posthog"] & {
  readonly processRole: Config["runtime"]["role"];
  readonly onLog?: LogShipperLogFn;
};

type QueuedLine = {
  readonly event: WideEvent;
  readonly bytes: number;
};

export type LogShipper = {
  readonly push: (context: DrainContext) => void;
  readonly flush: () => Promise<void>;
};

function maxRecordBytes(event: WideEvent): number {
  const encodedBody = Buffer.byteLength(JSON.stringify(JSON.stringify(event)));
  return (
    encodedBody * 2 + Object.keys(event).length * ATTRIBUTE_ENVELOPE_BYTES + RECORD_ENVELOPE_BYTES
  );
}

function countWithinRequest(lines: readonly QueuedLine[]): number {
  let bytes = 0;
  let count = 0;
  for (const line of lines) {
    bytes += line.bytes;
    if (bytes > LOG_SHIPPING_MAX_REQUEST_BYTES) break;
    count += 1;
  }
  return count;
}

export function createLogShipper(options: LogShipperOptions): LogShipper {
  const host = options.host.trim();
  const target = {
    apiKey: options.projectToken.trim(),
    ...(host ? { host } : {}),
    retries: 0,
  };
  let unsent = 0;
  let queuedBytes = 0;
  let droppedSinceReport = 0;

  const release = (lines: readonly QueuedLine[]) => {
    unsent -= lines.length;
    for (const line of lines) queuedBytes -= line.bytes;
  };

  const emitDiagnostic = (level: "info" | "warn", event: string, meta: Record<string, unknown>) => {
    options.onLog?.(level, event, meta);
  };

  const recordDrop = (count: number, message: string) => {
    const firstDrop = droppedSinceReport === 0;
    droppedSinceReport += count;
    if (firstDrop) {
      emitDiagnostic("warn", "log_shipping_dropped", {
        message: egressGateway.sanitizeText("evlog", message),
      });
    }
  };

  const send = async (batch: QueuedLine[]) => {
    while (batch.length > 0) {
      const lines = batch.slice(0, countWithinRequest(batch));
      await sendBatchToPostHog(
        lines.map((line) => line.event),
        target,
      );
      batch.splice(0, lines.length);
      release(lines);
      if (droppedSinceReport > 0) {
        const droppedEvents = droppedSinceReport;
        droppedSinceReport = 0;
        emitDiagnostic("info", "log_shipping_recovered", { droppedEvents });
      }
    }
  };

  const drain = createDrainPipeline<QueuedLine>({
    maxBufferSize: LOG_SHIPPING_MAX_QUEUED_LINES,
    onDropped: (batch, error) => {
      release(batch);
      recordDrop(batch.length, sanitizeErrorForTelemetry(error).message);
    },
  })(send);

  return {
    push({ event }) {
      const sanitized = egressGateway.sanitizeRecord("evlog", {
        ...event,
        processRole: options.processRole,
      });
      const shipped: WideEvent = {
        ...sanitized,
        timestamp: typeof sanitized.timestamp === "string" ? sanitized.timestamp : event.timestamp,
        level:
          sanitized.level === "debug" ||
          sanitized.level === "info" ||
          sanitized.level === "warn" ||
          sanitized.level === "error"
            ? sanitized.level
            : event.level,
        service: typeof sanitized.service === "string" ? sanitized.service : event.service,
        environment:
          typeof sanitized.environment === "string" ? sanitized.environment : event.environment,
      };
      const bytes = maxRecordBytes(shipped);
      if (bytes > LOG_SHIPPING_MAX_REQUEST_BYTES) {
        recordDrop(1, "log line exceeds the request size limit");
        return;
      }
      if (
        unsent >= LOG_SHIPPING_MAX_QUEUED_LINES ||
        queuedBytes + bytes > LOG_SHIPPING_MAX_QUEUED_BYTES
      ) {
        recordDrop(1, "log shipping buffer is full");
        return;
      }
      unsent += 1;
      queuedBytes += bytes;
      drain({ event: shipped, bytes });
    },
    async flush() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        drain.flush().then(() => "flushed" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => {
            resolve("timeout");
          }, LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (outcome === "timeout") {
        emitDiagnostic("warn", "log_shipping_shutdown_incomplete", { unsentEvents: unsent });
      }
    },
  };
}
