import type { Pool } from "pg";
import { PgBoss, type ConstructorOptions, type QueueOptions } from "pg-boss";
import {
  type Config,
  ACK_DEAD_LETTER_QUEUE,
  ACK_QUEUE,
  ASK_DEAD_LETTER_QUEUE,
  ASK_QUEUE,
  CI_PROJECTION_DEAD_LETTER_QUEUE,
  CI_PROJECTION_QUEUE,
  DESCRIPTION_DEAD_LETTER_QUEUE,
  DESCRIPTION_QUEUE,
  HEALTH_DB_PING_TIMEOUT_MS,
  PG_BOSS_EVENT_LOG_WINDOW_MS,
  PG_BOSS_POOL_MAX_WEB,
  PG_BOSS_POOL_MAX_WORKER,
  REVIEW_DEAD_LETTER_QUEUE,
  REVIEW_QUEUE,
  SHUTDOWN_SETTLE_TIMEOUT_MS,
  TRIAGE_DEAD_LETTER_QUEUE,
  TRIAGE_QUEUE,
  VERIFICATION_DEAD_LETTER_QUEUE,
  VERIFICATION_QUEUE,
} from "../settings/index.ts";
import { runMigrations } from "../db/migrations.ts";
import { createPgPool } from "../db/postgres.ts";
import { retryTransientConnect } from "../db/transientConnect.ts";
import { shutdownAnalytics } from "../analytics/index.ts";
import { initTraces } from "../traces/recorder.ts";
import { logDebug, logError, logWarn, type RequestLogger } from "../evlog.ts";
import { errorCode, errorMessage } from "../errors/appError.ts";
import type { QueueConfig } from "./types.ts";
import { leasedWorkQueues } from "./writeFence.ts";
import { runDelivery, type IntakeCommand } from "./intake/delivery.ts";
import type { AskQuotaConfig } from "./askQuota.ts";

type BossConfig = Pick<Config, "runtime">;

export const AGENT_DEAD_LETTER_QUEUES = [
  ACK_DEAD_LETTER_QUEUE,
  REVIEW_DEAD_LETTER_QUEUE,
  ASK_DEAD_LETTER_QUEUE,
  DESCRIPTION_DEAD_LETTER_QUEUE,
  TRIAGE_DEAD_LETTER_QUEUE,
  VERIFICATION_DEAD_LETTER_QUEUE,
  CI_PROJECTION_DEAD_LETTER_QUEUE,
] as const;

const RETIRED_CI_REFRESH_QUEUE = "agent-work-ci-refresh";
const RETIRED_CI_REFRESH_DEAD_LETTER_QUEUE = "agent-work-ci-refresh-dead";
const RETIRED_CODE_INDEX_BUILD_QUEUE = "code-index-build";

function queueDefaults(cfg: QueueConfig): QueueOptions {
  return {
    retryLimit: cfg.queue.retryLimit,
    retryDelay: cfg.queue.retryDelaySeconds,
    retryBackoff: true,
    retryDelayMax: cfg.queue.retryDelayMaxSeconds,
    expireInSeconds: cfg.queue.expireInSeconds,
    heartbeatSeconds: cfg.queue.heartbeatSeconds,
    retentionSeconds: cfg.queue.retentionSeconds,
    deleteAfterSeconds: cfg.queue.deleteAfterSeconds,
  };
}

export function bossConstructorOptions(cfg: BossConfig): ConstructorOptions {
  const workerOwnsMaintenance = cfg.runtime.role === "worker";
  return {
    connectionString: cfg.runtime.databaseUrl,
    application_name: "pr-agent",
    max: workerOwnsMaintenance ? PG_BOSS_POOL_MAX_WORKER : PG_BOSS_POOL_MAX_WEB,
    schedule: workerOwnsMaintenance,
    supervise: workerOwnsMaintenance,
    useListenNotify: workerOwnsMaintenance,
  };
}

export function createPgBossEventGate(
  windowMs: number,
): (key: string, now?: number) => number | null {
  const windows = new Map<string, { windowStart: number; repeats: number }>();
  return (key, now = Date.now()) => {
    const window = windows.get(key);
    if (window == null || now - window.windowStart >= windowMs) {
      const previousRepeats = window?.repeats ?? 0;
      windows.set(key, { windowStart: now, repeats: 0 });
      return previousRepeats;
    }
    window.repeats += 1;
    return null;
  };
}

function pgBossEventKey(error: { message: string; code?: unknown }): string {
  return typeof error.code === "string" && error.code.length > 0 ? error.code : error.message;
}

export async function createStartedBoss(cfg: BossConfig): Promise<PgBoss> {
  const boss = new PgBoss(bossConstructorOptions(cfg));
  const eventGate = createPgBossEventGate(PG_BOSS_EVENT_LOG_WINDOW_MS);
  boss.on("error", (error) => {
    const suppressedRepeats = eventGate(pgBossEventKey(error));
    if (suppressedRepeats == null) return;
    logError("pg_boss_error", { message: error.message, suppressedRepeats });
  });
  boss.on("warning", (warning) => {
    const suppressedRepeats = eventGate(pgBossEventKey(warning));
    if (suppressedRepeats == null) return;
    logWarn("pg_boss_warning", { message: warning.message, suppressedRepeats });
  });
  try {
    await boss.start();
  } catch (error) {
    await boss.stop({ close: true, graceful: false, timeout: 1_000 }).catch(() => undefined);
    throw error;
  }
  return boss;
}

export async function ensureAgentQueues(boss: PgBoss, cfg: QueueConfig) {
  const defaults = queueDefaults(cfg);
  const dlq: QueueOptions = {
    retryLimit: 0,
    retryDelay: 0,
    retryBackoff: false,
    deleteAfterSeconds: cfg.queue.deleteAfterSeconds,
    retentionSeconds: cfg.queue.retentionSeconds,
  };
  await Promise.all(AGENT_DEAD_LETTER_QUEUES.map((name) => boss.createQueue(name, dlq)));

  const workQueues = [
    { name: ACK_QUEUE, deadLetter: ACK_DEAD_LETTER_QUEUE },
    { name: REVIEW_QUEUE, deadLetter: REVIEW_DEAD_LETTER_QUEUE },
    { name: ASK_QUEUE, deadLetter: ASK_DEAD_LETTER_QUEUE },
    { name: DESCRIPTION_QUEUE, deadLetter: DESCRIPTION_DEAD_LETTER_QUEUE },
    { name: TRIAGE_QUEUE, deadLetter: TRIAGE_DEAD_LETTER_QUEUE },
    { name: VERIFICATION_QUEUE, deadLetter: VERIFICATION_DEAD_LETTER_QUEUE },
    { name: CI_PROJECTION_QUEUE, deadLetter: CI_PROJECTION_DEAD_LETTER_QUEUE },
  ] as const;
  await Promise.all(
    workQueues.map(({ name, deadLetter }) =>
      boss.createQueue(name, {
        ...defaults,
        policy: "standard",
        deadLetter,
        notify: true,
      }),
    ),
  );

  const leased = new Set<string>(leasedWorkQueues());
  await Promise.all(
    workQueues.map(async ({ name }) => {
      const queue = await boss.getQueue(name);
      if (leased.has(name) && queue?.policy !== "standard") {
        logError("agent_queue_policy_mismatch", { queue: name, policy: queue?.policy });
      }
      if (queue != null && !queue.notify) {
        await boss.updateQueue(name, { notify: true });
      }
    }),
  );

  await retireLeftoverCiRefreshQueues(boss);
  await retireCodeIndexBuildQueue(boss);
  await ensureJobNameSingletonKeyIndex(boss);
}

function isDuplicateRelationError(error: unknown): boolean {
  return errorCode(error) === "42P07";
}

async function ensureJobNameSingletonKeyIndex(boss: Pick<PgBoss, "getDb">) {
  try {
    await boss.getDb().executeSql(
      `CREATE INDEX IF NOT EXISTS job_name_singleton_key_idx
         ON pgboss.job (name, singleton_key)
         WHERE singleton_key IS NOT NULL`,
    );
  } catch (error) {
    if (isDuplicateRelationError(error)) return;
    throw error;
  }
}

type RetiredQueueBoss = Pick<PgBoss, "getQueue" | "getQueueStats" | "deleteQueue">;

function retiredQueueLiveCount(
  stats:
    | {
        readonly queuedCount?: number;
        readonly activeCount?: number;
        readonly deferredCount?: number;
      }
    | null
    | undefined,
): number {
  return (stats?.queuedCount ?? 0) + (stats?.activeCount ?? 0) + (stats?.deferredCount ?? 0);
}

export async function retireLeftoverCiRefreshQueues(boss: RetiredQueueBoss) {
  for (const name of [RETIRED_CI_REFRESH_QUEUE, RETIRED_CI_REFRESH_DEAD_LETTER_QUEUE]) {
    try {
      const queue = await boss.getQueue(name);
      if (queue == null) continue;
      const [stats] = await boss.getQueueStats(name);
      const liveCount = retiredQueueLiveCount(stats);
      if (liveCount > 0) {
        logWarn("retired_queue_not_empty", { queue: name, liveCount });
        continue;
      }
      await boss.deleteQueue(name);
      logDebug("retired_queue_deleted", { queue: name });
    } catch (error) {
      logWarn("retired_queue_delete_failed", {
        queue: name,
        message: errorMessage(error),
      });
    }
  }
}

export async function retireCodeIndexBuildQueue(boss: RetiredQueueBoss) {
  const name = RETIRED_CODE_INDEX_BUILD_QUEUE;
  try {
    const queue = await boss.getQueue(name);
    if (queue == null) return;
    const [stats] = await boss.getQueueStats(name);
    await boss.deleteQueue(name);
    logDebug("retired_queue_deleted", { queue: name, droppedCount: retiredQueueLiveCount(stats) });
  } catch (error) {
    logWarn("retired_queue_delete_failed", { queue: name, message: errorMessage(error) });
  }
}

export async function stopBoss(boss: PgBoss, drainTimeoutMs: number) {
  await boss.stop({ close: true, graceful: true, timeout: drainTimeoutMs });
}

export type TrackOptions = {
  readonly durable?: boolean;
};

export type SettleOptions = {
  readonly durableOnly?: boolean;
};

export type SettleResult = {
  readonly pendingHandlers: number;
  readonly pendingDurable: number;
};

export type ExecutionTracker = {
  readonly track: <T>(run: () => Promise<T>, options?: TrackOptions) => Promise<T>;
  readonly settle: (timeoutMs: number, options?: SettleOptions) => Promise<SettleResult>;
};

export function createExecutionTracker(): ExecutionTracker {
  const inFlight = new Set<Promise<void>>();
  const durableInFlight = new Set<Promise<void>>();

  const pending = (): SettleResult => ({
    pendingHandlers: inFlight.size - durableInFlight.size,
    pendingDurable: durableInFlight.size,
  });

  return {
    track<T>(run: () => Promise<T>, options: TrackOptions = {}): Promise<T> {
      let promise: Promise<T>;
      try {
        promise = run();
      } catch (error) {
        promise = Promise.reject(error);
      }
      const settled = promise.then(
        () => undefined,
        () => undefined,
      );
      inFlight.add(settled);
      if (options.durable) durableInFlight.add(settled);
      void settled.then(() => {
        inFlight.delete(settled);
        durableInFlight.delete(settled);
      });
      return promise;
    },
    async settle(timeoutMs: number, options: SettleOptions = {}): Promise<SettleResult> {
      const watched = options.durableOnly ? durableInFlight : inFlight;
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (watched.size === 0) return pending();
        const remaining = deadline - Date.now();
        if (remaining <= 0) return pending();
        const pendingNow = [...watched];
        let timer: ReturnType<typeof setTimeout> | undefined;
        let outcome: "settled" | "timeout";
        try {
          outcome = await Promise.race([
            Promise.allSettled(pendingNow).then(() => "settled" as const),
            new Promise<"timeout">((resolve) => {
              timer = setTimeout(() => {
                resolve("timeout");
              }, remaining);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (outcome === "timeout") return pending();
      }
    },
  };
}

export type AgentWorkScheduler = {
  readonly submit: (command: IntakeCommand, log: RequestLogger) => Promise<void>;
  readonly ping: () => Promise<boolean>;
};

export function makeAgentWorkScheduler(
  pool: Pool,
  boss: PgBoss,
  cfg: Pick<Config, "features"> & { readonly ask?: Partial<AskQuotaConfig> },
): AgentWorkScheduler {
  return {
    submit: (command, log) => runDelivery(pool, boss, cfg, command, log),
    ping: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          pool.query("SELECT 1"),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error("db ping timeout"));
            }, HEALTH_DB_PING_TIMEOUT_MS);
            timer.unref();
          }),
        ]);
        return true;
      } catch {
        return false;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

export type AgentWorkPoolHandle = {
  readonly pool: Pool;
  readonly close: () => Promise<void>;
};

export type AgentWorkBossHandle = {
  readonly boss: PgBoss;
  readonly close: () => Promise<void>;
};

export type AgentWorkSchedulerHandle = {
  readonly scheduler: AgentWorkScheduler;
  readonly close: () => Promise<void>;
};

export type AgentWorkWorkerResources = {
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly executions: ExecutionTracker;
  readonly close: () => Promise<void>;
};

export async function openAgentWorkPool(cfg: Config): Promise<AgentWorkPoolHandle> {
  const pool = createPgPool(cfg);
  try {
    await retryTransientConnect(() => runMigrations(pool));
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
  return {
    pool,
    close: () => pool.end(),
  };
}

export async function openAgentWorkBoss(
  cfg: Config,
  options?: { readonly shutdownAnalytics?: boolean },
): Promise<AgentWorkBossHandle> {
  const boss = await retryTransientConnect(() => createStartedBoss(cfg));
  try {
    await ensureAgentQueues(boss, cfg);
  } catch (error) {
    await stopBoss(boss, cfg.queue.shutdownDrainTimeoutSeconds * 1000).catch(() => undefined);
    throw error;
  }
  return {
    boss,
    close: async () => {
      await stopBoss(boss, cfg.queue.shutdownDrainTimeoutSeconds * 1000);
      if (options?.shutdownAnalytics !== false) await shutdownAnalytics();
    },
  };
}

export async function openAgentWorkScheduler(cfg: Config): Promise<AgentWorkSchedulerHandle> {
  const poolHandle = await openAgentWorkPool(cfg);
  let bossHandle: AgentWorkBossHandle;
  try {
    bossHandle = await openAgentWorkBoss(cfg);
  } catch (error) {
    await poolHandle.close().catch(() => undefined);
    throw error;
  }
  return {
    scheduler: makeAgentWorkScheduler(poolHandle.pool, bossHandle.boss, cfg),
    close: async () => {
      await bossHandle.close().catch(() => undefined);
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
  let bossHandle: AgentWorkBossHandle;
  try {
    bossHandle = await openAgentWorkBoss(cfg, { shutdownAnalytics: false });
  } catch (error) {
    await poolHandle.close().catch(() => undefined);
    throw error;
  }
  const executions = createExecutionTracker();
  const closeTraces = initTraces(cfg);
  return {
    pool: poolHandle.pool,
    boss: bossHandle.boss,
    executions,
    close: async () => {
      const outcomes: PromiseSettledResult<unknown>[] = [];
      outcomes.push(...(await Promise.allSettled([bossHandle.close()])));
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
      outcomes.push(...(await Promise.allSettled([poolHandle.close()])));
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") throw outcome.reason;
      }
    },
  };
}
