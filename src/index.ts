import {
  LOG_MAX_WIDE_EVENTS,
  WEBHOOK_SECRET_MIN_RECOMMENDED_LENGTH,
  isWeakWebhookSecret,
  loadConfig,
} from "./settings/index.ts";
import { initAnalytics } from "./analytics/index.ts";
import { flushShippedLogs, initEvlog, logError, logInfo, logWarn } from "./evlog.ts";
import { sanitizeErrorForTelemetry } from "./errors/appError.ts";
import { registerConfigSecrets } from "./security/secretRegistry.ts";
import { APP_VERSION } from "./version.ts";

async function boot(): Promise<void> {
  const cfg = await loadConfig();
  registerConfigSecrets(cfg);
  initEvlog(cfg.logging.level, {
    maxWideEvents: LOG_MAX_WIDE_EVENTS,
    pretty: cfg.logging.pretty,
    redact: cfg.logging.redact,
    shipTo: { ...cfg.posthog, processRole: cfg.runtime.role },
  });
  if (cfg.runtime.role === "web" && isWeakWebhookSecret(cfg.webhook.secret)) {
    logWarn("webhook_secret_weak", {
      minRecommendedLength: WEBHOOK_SECRET_MIN_RECOMMENDED_LENGTH,
      actualLength: cfg.webhook.secret.length,
    });
  }
  await initAnalytics({ projectToken: cfg.posthog.projectToken, host: cfg.posthog.host });
  logInfo("boot", {
    appVersion: APP_VERSION,
    role: cfg.runtime.role,
    provider: cfg.models.provider,
    model: cfg.models.model,
  });

  let stopBotIdentityCache: (() => void) | undefined;
  const handle =
    cfg.runtime.role === "worker"
      ? await (async () => {
          const [
            { getAppBotIdentity },
            { startAgentWorker },
            { createPgPool },
            { populateBotIdentityCacheWithRetry, writeCachedBotIdentity },
          ] = await Promise.all([
            import("./github/appAuth.ts"),
            import("./worker.ts"),
            import("./db/postgres.ts"),
            import("./db/leaseFence.ts"),
          ]);
          const workerHandle = await startAgentWorker(cfg);
          const cacheAbort = new AbortController();
          stopBotIdentityCache = () => {
            cacheAbort.abort();
          };
          void populateBotIdentityCacheWithRetry({
            readIdentity: () => getAppBotIdentity(cfg),
            writeIdentity: async (identity) => {
              const cachePool = createPgPool(cfg, 1);
              try {
                await writeCachedBotIdentity(cachePool, cfg.github.appId, identity);
              } finally {
                await cachePool.end().catch(() => undefined);
              }
            },
            signal: cacheAbort.signal,
            onFailure: (error: unknown, attempt: number) => {
              logWarn("bot_identity_cache_write_failed", {
                githubAppId: cfg.github.appId,
                attempt,
                message: sanitizeErrorForTelemetry(error).message,
              });
            },
          });
          return workerHandle;
        })()
      : await (async () => {
          const { startWebhookServer } = await import("./server.ts");
          return startWebhookServer(cfg);
        })();

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopBotIdentityCache?.();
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
