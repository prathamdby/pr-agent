import { LOG_MAX_WIDE_EVENTS, loadConfig } from "./settings/index.ts";
import { initAnalytics } from "./analytics/index.ts";
import { flushShippedLogs, initEvlog, logError, logInfo } from "./evlog.ts";
import { sanitizeErrorForTelemetry } from "./errors/appError.ts";
import { APP_VERSION } from "./version.ts";

async function boot(): Promise<void> {
  const cfg = await loadConfig();
  initEvlog(cfg.logging.level, {
    maxWideEvents: LOG_MAX_WIDE_EVENTS,
    pretty: cfg.logging.pretty,
    redact: cfg.logging.redact,
    shipTo: { ...cfg.posthog, processRole: cfg.runtime.role },
  });
  await initAnalytics({ projectToken: cfg.posthog.projectToken, host: cfg.posthog.host });
  logInfo("boot", {
    appVersion: APP_VERSION,
    role: cfg.runtime.role,
    provider: cfg.models.provider,
    model: cfg.models.model,
  });

  const handle =
    cfg.runtime.role === "worker"
      ? await (async () => {
          const [{ prewarmAppBotIdentity }, { startAgentWorker }] = await Promise.all([
            import("./github/appAuth.ts"),
            import("./worker.ts"),
          ]);
          prewarmAppBotIdentity(cfg);
          return startAgentWorker(cfg);
        })()
      : await (async () => {
          const [{ prewarmAppBotIdentity }, { startWebhookServer }] = await Promise.all([
            import("./github/appAuth.ts"),
            import("./server.ts"),
          ]);
          prewarmAppBotIdentity(cfg);
          return startWebhookServer(cfg);
        })();

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logInfo("shutdown", { signal, role: cfg.runtime.role });
    void handle
      .close()
      .then(
        () => 0,
        (error: unknown) => {
          logError("shutdown_failed", { message: sanitizeErrorForTelemetry(error).message });
          return 1;
        },
      )
      .then(async (exitCode) => {
        await flushShippedLogs();
        process.exit(exitCode);
      });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

void boot().catch(async (error: unknown) => {
  process.stderr.write(`${sanitizeErrorForTelemetry(error).message}\n`);
  await flushShippedLogs();
  process.exit(1);
});
