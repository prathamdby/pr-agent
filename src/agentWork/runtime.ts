import type { Pool } from "pg";
import type { PgBoss } from "pg-boss";
import {
  type Config,
  HEALTH_DB_PING_TIMEOUT_MS,
  SHUTDOWN_SETTLE_TIMEOUT_MS,
} from "../settings/index.ts";
import { runMigrations } from "../db/migrations.ts";
import { createHealthPool, createMigrationPool, createPgPool } from "../db/postgres.ts";
import { retryTransientConnect } from "../db/transientConnect.ts";
import { shutdownAnalytics } from "../analytics/index.ts";
import { initTraces } from "../traces/recorder.ts";
import { errorCode, errorMessage } from "../errors/appError.ts";
import { logWarn, type RequestLogger } from "../evlog.ts";
import { createStartedBoss, drainBoss, ensureAgentQueues, stopBoss } from "./boss.ts";
import { createExecutionTracker, type ExecutionTracker } from "./executionTracker.ts";
import { runDelivery, type IntakeCommand } from "./intake/delivery.ts";
import type { AskQuotaConfig } from "./askQuota.ts";

export type AgentWorkScheduler = {
  readonly submit: (command: IntakeCommand, log: RequestLogger) => Promise<void>;
  readonly ping: () => Promise<boolean>;
};

export function makeAgentWorkScheduler(
  pool: Pool,
  boss: PgBoss,
  cfg: Pick<Config, "features"> & { readonly ask?: Partial<AskQuotaConfig> },
  healthPool: Pool = pool,
): AgentWorkScheduler {
  let pingInFlight: Promise<boolean> | null = null;
  return {
    submit: (command, log) => runDelivery(pool, boss, cfg, command, log),
    ping: () => {
      if (pingInFlight !== null) return pingInFlight;
      pingInFlight = (async () => {
        try {
          await healthPool.query("SELECT 1");
          return true;
        } catch (error) {
          const code = errorCode(error);
          logWarn("web_readiness_postgres_failed", {
            message: errorMessage(error),
            ...(code != null ? { errorCode: code } : {}),
            timeoutMs: HEALTH_DB_PING_TIMEOUT_MS,
          });
          return false;
        } finally {
          pingInFlight = null;
        }
      })();
      return pingInFlight;
    },
  };
}

export type AgentWorkPoolHandle = {
  readonly pool: Pool;
  readonly close: () => Promise<void>;
};

export type AgentWorkBossHandle = {
  readonly boss: PgBoss;
  readonly drain: () => Promise<void>;
  readonly close: () => Promise<void>;
};

export type AgentWorkSchedulerHandle = {
  readonly pool: Pool;
  readonly scheduler: AgentWorkScheduler;
  readonly close: () => Promise<void>;
};

export type AgentWorkWorkerResources = {
  readonly pool: Pool;
  readonly healthPool: Pool;
  readonly boss: PgBoss;
  readonly executions: ExecutionTracker;
  readonly close: () => Promise<void>;
};

export async function openAgentWorkPool(cfg: Config): Promise<AgentWorkPoolHandle> {
  const migrationPool = createMigrationPool(cfg);
  try {
    await retryTransientConnect(() => runMigrations(migrationPool));
  } finally {
    await migrationPool.end().catch((closeError: unknown) => {
      const code = errorCode(closeError);
      logWarn("agent_work_pool_close_failed", {
        message: errorMessage(closeError),
        ...(code != null ? { errorCode: code } : {}),
      });
    });
  }
  const pool = createPgPool(cfg);
  return {
    pool,
    close: () => pool.end(),
  };
}

export async function openAgentWorkBoss(
  cfg: Config,
  _pool: Pool,
  options?: { readonly shutdownAnalytics?: boolean },
): Promise<AgentWorkBossHandle> {
  const boss = await retryTransientConnect(() => createStartedBoss(cfg));
  const drainTimeoutMs = cfg.queue.shutdownDrainTimeoutSeconds * 1000;
  const migrationPool = createMigrationPool(cfg);
  try {
    await ensureAgentQueues(boss, cfg, migrationPool);
  } catch (error) {
    await stopBoss(boss, drainTimeoutMs).catch((closeError: unknown) => {
      const code = errorCode(closeError);
      logWarn("agent_work_boss_stop_failed", {
        message: errorMessage(closeError),
        ...(code != null ? { errorCode: code } : {}),
      });
    });
    throw error;
  } finally {
    await migrationPool.end().catch((closeError: unknown) => {
      const code = errorCode(closeError);
      logWarn("agent_work_pool_close_failed", {
        message: errorMessage(closeError),
        ...(code != null ? { errorCode: code } : {}),
      });
    });
  }
  return {
    boss,
    drain: () => drainBoss(boss, drainTimeoutMs),
    close: async () => {
      await stopBoss(boss, drainTimeoutMs);
      if (options?.shutdownAnalytics !== false) await shutdownAnalytics();
    },
  };
}

export async function openAgentWorkScheduler(cfg: Config): Promise<AgentWorkSchedulerHandle> {
  const poolHandle = await openAgentWorkPool(cfg);
  const healthPool = createHealthPool(cfg);
  let bossHandle: AgentWorkBossHandle;
  try {
    bossHandle = await openAgentWorkBoss(cfg, poolHandle.pool);
  } catch (error) {
    await healthPool.end().catch(() => undefined);
    await poolHandle.close().catch((closeError: unknown) => {
      const code = errorCode(closeError);
      logWarn("agent_work_pool_close_failed", {
        message: errorMessage(closeError),
        ...(code != null ? { errorCode: code } : {}),
      });
    });
    throw error;
  }
  return {
    pool: poolHandle.pool,
    scheduler: makeAgentWorkScheduler(poolHandle.pool, bossHandle.boss, cfg, healthPool),
    close: async () => {
      await bossHandle.close().catch((closeError: unknown) => {
        const code = errorCode(closeError);
        logWarn("agent_work_boss_close_failed", {
          message: errorMessage(closeError),
          ...(code != null ? { errorCode: code } : {}),
        });
      });
      await healthPool.end().catch(() => undefined);
      await poolHandle.close();
    },
  };
}

export async function openAgentWorkWorkerResources(
  cfg: Config,
  options?: { readonly settleTimeoutMs?: number },
): Promise<AgentWorkWorkerResources> {
  const settleTimeoutMs = options?.settleTimeoutMs ?? SHUTDOWN_SETTLE_TIMEOUT_MS;
  const poolHandle = await openAgentWorkPool(cfg);
  const healthPool = createHealthPool(cfg);
  let bossHandle: AgentWorkBossHandle;
  try {
    bossHandle = await openAgentWorkBoss(cfg, poolHandle.pool, { shutdownAnalytics: false });
  } catch (error) {
    await healthPool.end().catch(() => undefined);
    await poolHandle.close().catch((closeError: unknown) => {
      const code = errorCode(closeError);
      logWarn("agent_work_pool_close_failed", {
        message: errorMessage(closeError),
        ...(code != null ? { errorCode: code } : {}),
      });
    });
    throw error;
  }
  const executions = createExecutionTracker();
  const closeTraces = initTraces(cfg, undefined, {
    captureAiContent: cfg.posthog.captureAiContent,
  });
  return {
    pool: poolHandle.pool,
    healthPool,
    boss: bossHandle.boss,
    executions,
    close: async () => {
      const outcomes: PromiseSettledResult<unknown>[] = [];
      outcomes.push(...(await Promise.allSettled([bossHandle.drain()])));
      outcomes.push(...(await Promise.allSettled([executions.settle(settleTimeoutMs)])));
      outcomes.push(
        ...(await Promise.allSettled([
          executions.settle(settleTimeoutMs, { durableOnly: true }),
          shutdownAnalytics(),
          closeTraces(),
        ])),
      );
      const remaining = await executions.settle(0);
      if (remaining.pendingHandlers > 0 || remaining.pendingDurable > 0) {
        logWarn("agent_worker_shutdown_incomplete", {
          pendingHandlers: remaining.pendingHandlers,
          pendingDurableDispatches: remaining.pendingDurable,
          settleTimeoutMs,
        });
      }
      outcomes.push(...(await Promise.allSettled([bossHandle.close()])));
      outcomes.push(...(await Promise.allSettled([healthPool.end()])));
      outcomes.push(...(await Promise.allSettled([poolHandle.close()])));
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
    },
  };
}
