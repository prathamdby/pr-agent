import { log, type DrainContext, type WideEvent } from "evlog";
import { createDrainPipeline } from "evlog/pipeline";
import { sendBatchToPostHog } from "evlog/posthog";
import { sanitizeErrorForTelemetry } from "../errors/appError.ts";
import {
  LOG_SHIPPING_MAX_REQUEST_BYTES,
  LOG_SHIPPING_SHUTDOWN_TIMEOUT_MS,
  type Config,
} from "../settings/index.ts";

const RECORD_ENVELOPE_BYTES = 512;
const ATTRIBUTE_ENVELOPE_BYTES = 64;

export type LogShipperOptions = Config["posthog"] & {
  readonly processRole: Config["runtime"]["role"];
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

function countWithinRequest(events: readonly WideEvent[]): number {
  let bytes = 0;
  let count = 0;
  for (const event of events) {
    bytes += maxRecordBytes(event);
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
  let droppedSinceReport = 0;

  const recordDrop = (count: number, message: string) => {
    unsent -= count;
    const firstDrop = droppedSinceReport === 0;
    droppedSinceReport += count;
    if (firstDrop) log.warn({ event: "log_shipping_dropped", message });
  };

  const send = async (batch: WideEvent[]) => {
    while (batch.length > 0) {
      const count = countWithinRequest(batch);
      if (count === 0) {
        batch.shift();
        recordDrop(1, "log line exceeds the request size limit");
        continue;
      }
      await sendBatchToPostHog(batch.slice(0, count), target);
      batch.splice(0, count);
      unsent -= count;
      if (droppedSinceReport > 0) {
        const droppedEvents = droppedSinceReport;
        droppedSinceReport = 0;
        log.info({ event: "log_shipping_recovered", droppedEvents });
      }
    }
  };

  const drain = createDrainPipeline<WideEvent>({
    onDropped: (batch, error) => {
      recordDrop(
        batch.length,
        error ? sanitizeErrorForTelemetry(error).message : "log shipping buffer is full",
      );
    },
  })(send);

  return {
    push({ event }) {
      unsent += 1;
      drain({ ...event, processRole: options.processRole });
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
        log.warn({ event: "log_shipping_shutdown_incomplete", unsentEvents: unsent });
      }
    },
  };
}
