import { createServer, type Server } from "node:http";
import type { Pool } from "pg";
import type { PgBoss, QueueStats } from "pg-boss";
import { logDebug, logError, logWarn } from "../evlog.ts";
import { errorCode, errorMessage } from "../errors/appError.ts";
import {
  type Config,
  ACK_QUEUE,
  ASK_QUEUE,
  CI_PROJECTION_QUEUE,
  DEFAULT_PR_ACTOR_LEASE_TTL_SECONDS,
  DEFERRED_HEAD_SHA,
  DESCRIPTION_QUEUE,
  HEALTH_DB_PING_TIMEOUT_MS,
  HEALTH_READINESS_CACHE_TTL_MS,
  isAnyReviewLens,
  QUEUE_DIAGNOSTICS_DEAD_LETTER_CAUSE_LIMIT,
  QUEUE_DIAGNOSTICS_DEFERRED_WARN_THRESHOLD,
  QUEUE_DIAGNOSTICS_OLDEST_RUNNING_WARN_MS,
  QUEUE_DIAGNOSTICS_QUEUED_WARN_THRESHOLD,
  RETENTION_DELETE_BATCH_SIZE,
  RETENTION_QUEUE,
  REVIEW_QUEUE,
  STALE_QUEUED_WORK_BATCH_SIZE,
  STALE_QUEUED_WORK_GRACE_SECONDS,
  VERIFICATION_QUEUE,
  WEBHOOK_HEADERS_TIMEOUT_MS,
  WEBHOOK_KEEP_ALIVE_TIMEOUT_MS,
  WEBHOOK_MAX_CONNECTIONS,
  WEBHOOK_REPLAY_RETENTION_SECONDS,
  WEBHOOK_REQUEST_TIMEOUT_MS,
  WORKER_HEALTH_DEFAULT_HOST,
} from "../settings/index.ts";
import {
  availableInstallationCapabilities,
  createReviewCapabilityPolicy,
  unknownInstallationCapabilities,
} from "../github/installationCapabilities.ts";
import { AGENT_DEAD_LETTER_QUEUES, queueDefaults, queueOptionDiff } from "./boss.ts";
import { deleteExpiredAskQuotaState } from "./askQuota.ts";
import { deleteExpiredPrHeadCiState } from "./prHeadCiState.ts";
import { deleteExpiredReviewApprovals } from "./intake/workItemRepository.ts";
import {
  deleteExpiredGithubCapabilities,
  loadGithubCapabilityObservation,
  productionInstallationSurface,
  recordGithubCapabilityDenial,
} from "./installationSurface.ts";
import { unfencedSurface } from "./writeFence.ts";
import { createPublishContext } from "./publishOnce.ts";
import { recordLostRunningTerminal } from "./durableJob.ts";
import {
  asTerminalOwnCheckStatus,
  isOwnCheckOpen,
  ownCheckCloseIntents,
  reviewVerdict,
} from "./reviewVerdict.ts";
import {
  getOwnVerdictCloseRecord,
  hasOwnVerdictSurfaceAcceptance,
  ownVerdictStatusApplicable,
} from "./publishRecordRepository.ts";
import {
  getWorkItemCore,
  liveQueueJobSql,
  lostRunningWorkLivenessSql,
  markLostRunningWorkFailed,
  markStaleQueuedWorkFailed,
  staleQueuedWorkLivenessSql,
  transitionCancelRequestedLostRunning,
  transitionCancelRequestedStaleQueued,
} from "./workItemStateRepository.ts";
import { isRecord } from "../util/typeGuards.ts";
import { supersedePendingVerdictProjectionsForWorkItem } from "./verdictProjectionRepository.ts";
import { recoverStrandedVerdictProjections } from "./verdictProjector.ts";
import type { WorkType } from "./types.ts";

export const WORKER_CONSUMER_QUEUES = [
  ACK_QUEUE,
  CI_PROJECTION_QUEUE,
  REVIEW_QUEUE,
  ASK_QUEUE,
  DESCRIPTION_QUEUE,
  VERIFICATION_QUEUE,
  RETENTION_QUEUE,
] as const;

export const WORKER_DIAGNOSTIC_QUEUES = [
  ACK_QUEUE,
  REVIEW_QUEUE,
  ASK_QUEUE,
  DESCRIPTION_QUEUE,
  VERIFICATION_QUEUE,
  CI_PROJECTION_QUEUE,
  RETENTION_QUEUE,
] as const;

export const WORKER_DLQ_QUEUES = AGENT_DEAD_LETTER_QUEUES;

export type WorkerReadinessInput = {
  readonly registeredQueues: ReadonlySet<string>;
  readonly requiredQueues?: readonly string[];
  readonly postgresOk: boolean;
  readonly pgBossInstalled: boolean;
};

export type WorkerReadinessSnapshot = {
  readonly ready: boolean;
  readonly reasons: readonly string[];
  readonly missingQueues: readonly string[];
};

export function evaluateWorkerReadiness(input: WorkerReadinessInput): WorkerReadinessSnapshot {
  const required = input.requiredQueues ?? WORKER_CONSUMER_QUEUES;
  const missingQueues = required.filter((queue) => !input.registeredQueues.has(queue));
  const reasons: string[] = [];
  if (!input.postgresOk) reasons.push("postgres_unreachable");
  if (!input.pgBossInstalled) reasons.push("pg_boss_not_installed");
  if (missingQueues.length > 0) reasons.push("consumers_not_registered");
  return {
    ready: reasons.length === 0,
    reasons,
    missingQueues,
  };
}

export async function probeWorkerDependencies(
  pool: Pick<Pool, "query">,
  boss: Pick<PgBoss, "isInstalled">,
  options?: {
    readonly pingTimeoutMs?: number;
    readonly setTimeoutFn?: typeof setTimeout;
    readonly clearTimeoutFn?: typeof clearTimeout;
  },
): Promise<{ readonly postgresOk: boolean; readonly pgBossInstalled: boolean }> {
  const pingTimeoutMs = options?.pingTimeoutMs ?? HEALTH_DB_PING_TIMEOUT_MS;
  const setTimeoutFn = options?.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = options?.clearTimeoutFn ?? clearTimeout;

  const postgresOk = await new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeoutFn(() => {
      if (settled) return;
      settled = true;
      logWarn("worker_readiness_postgres_timeout", { pingTimeoutMs });
      resolve(false);
    }, pingTimeoutMs);
    void pool
      .query("SELECT 1")
      .then(() => {
        if (settled) return;
        settled = true;
        clearTimeoutFn(timer);
        resolve(true);
      })
      .catch((error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeoutFn(timer);
        const code = errorCode(error);
        logWarn("worker_readiness_postgres_failed", {
          message: errorMessage(error),
          ...(code != null ? { errorCode: code } : {}),
        });
        resolve(false);
      });
  });

  const pgBossInstalled = await new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeoutFn(() => {
      if (settled) return;
      settled = true;
      logWarn("worker_readiness_pgboss_timeout", { pingTimeoutMs });
      resolve(false);
    }, pingTimeoutMs);
    void boss
      .isInstalled()
      .then((installed) => {
        if (settled) return;
        settled = true;
        clearTimeoutFn(timer);
        resolve(installed);
      })
      .catch((error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeoutFn(timer);
        const code = errorCode(error);
        logWarn("worker_readiness_pgboss_failed", {
          message: errorMessage(error),
          ...(code != null ? { errorCode: code } : {}),
        });
        resolve(false);
      });
  });
  return { postgresOk, pgBossInstalled };
}

export type QueueLaneDiagnostic = {
  readonly queue: string;
  readonly queued: number;
  readonly active: number;
  readonly total: number;
  readonly deferred: number;
  readonly failed: number;
};

export type DeadLetterDiagnostic = {
  readonly queue: string;
  readonly queued: number;
  readonly total: number;
  readonly newestAt: string | null;
  readonly causes: readonly { readonly cause: string | null; readonly jobs: number }[];
};

export type StaleQueuedWorkItem = {
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly workType: string;
  readonly ageSeconds: number | null;
};

export type LostRunningWorkItem = {
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly workType: string;
  readonly ageSeconds: number | null;
};

export type QueueDiagnosticsDbError = {
  readonly message: string;
  readonly errorCode?: string;
};

export type QueueDiagnosticsReport = {
  readonly at: string;
  readonly queues: readonly QueueLaneDiagnostic[];
  readonly deadLetters: readonly DeadLetterDiagnostic[];
  readonly oldestRunningWorkItemAgeMs: number | null;
  readonly staleQueuedWorkItems: readonly StaleQueuedWorkItem[];
  readonly lostRunningWorkItems: readonly LostRunningWorkItem[];
  readonly degraded?: boolean;
  readonly dbError?: QueueDiagnosticsDbError;
};

type DiagnosticsBoss = Pick<PgBoss, "getQueueStats"> & Partial<Pick<PgBoss, "getQueues">>;

type LaneCounts = Pick<
  QueueStats,
  "queuedCount" | "activeCount" | "totalCount" | "deferredCount" | "failedCount"
>;

function laneStats(queue: string, stats?: LaneCounts): QueueLaneDiagnostic {
  return {
    queue,
    queued: stats?.queuedCount ?? 0,
    active: stats?.activeCount ?? 0,
    total: stats?.totalCount ?? 0,
    deferred: stats?.deferredCount ?? 0,
    failed: stats?.failedCount ?? 0,
  };
}

async function staleQueueNames(
  pool: Pick<Pool, "query">,
  queues: readonly string[],
): Promise<ReadonlySet<string>> {
  const result = await pool.query<{ name: string }>(
    `SELECT q.name
       FROM pgboss.queue q
      WHERE q.name = ANY($1::text[])
        AND (
          (q.monitor_on IS NULL AND EXISTS (SELECT 1 FROM pgboss.job j WHERE j.name = q.name))
          OR q.monitor_on < pgboss.job_now() - interval '1 hour'
        )`,
    [queues],
  );
  return new Set(result.rows.map((row) => row.name));
}

async function fetchLanes(
  boss: DiagnosticsBoss,
  pool: Pick<Pool, "query">,
  queues: readonly string[],
): Promise<ReadonlyMap<string, QueueLaneDiagnostic>> {
  if (queues.length === 0) return new Map();
  if (boss.getQueues == null) {
    const lanes = await Promise.all(
      queues.map(async (queue) => {
        const [stats] = await boss.getQueueStats(queue);
        return laneStats(queue, stats);
      }),
    );
    return new Map(lanes.map((lane) => [lane.queue, lane]));
  }
  const [staleQueues, rows] = await Promise.all([
    staleQueueNames(pool, queues),
    boss.getQueues([...queues]),
  ]);
  const lanes = new Map(rows.map((row) => [row.name, laneStats(row.name, row)]));
  await Promise.all(
    [...staleQueues].map(async (queue) => {
      const [stats] = await boss.getQueueStats(queue);
      lanes.set(queue, laneStats(queue, stats));
    }),
  );
  return lanes;
}

async function withDeadLetterCauses(
  pool: Pick<Pool, "query">,
  lanes: readonly QueueLaneDiagnostic[],
): Promise<DeadLetterDiagnostic[]> {
  const occupied = lanes.filter((lane) => lane.queued > 0).map((lane) => lane.queue);
  const rows: { queue: string; cause: string | null; jobs: number; newest_at: Date }[] = [];
  if (occupied.length > 0) {
    try {
      const result = await pool.query<(typeof rows)[number]>(
        `SELECT queue, cause, jobs, newest_at
           FROM (
             SELECT j.name AS queue,
                    f.cause,
                    count(*)::int AS jobs,
                    max(j.created_on) AS newest_at,
                    row_number() OVER (PARTITION BY j.name ORDER BY max(j.created_on) DESC) AS rank
               FROM pgboss.job j
              CROSS JOIN LATERAL (SELECT COALESCE(j.source_output, j.output) AS output) o
              CROSS JOIN LATERAL (
                SELECT left(COALESCE(
                  o.output->>'message', o.output->'value'->>'message', o.output->>'value'
                ), 300) AS cause
              ) f
              WHERE j.name = ANY($1::text[]) AND j.state < 'active'
              GROUP BY j.name, f.cause
           ) ranked
          WHERE rank <= $2::int
          ORDER BY queue, rank`,
        [occupied, QUEUE_DIAGNOSTICS_DEAD_LETTER_CAUSE_LIMIT],
      );
      rows.push(...result.rows);
    } catch (error) {
      const code = errorCode(error);
      logWarn("agent_dead_letter_causes_failed", {
        message: errorMessage(error),
        ...(code != null ? { errorCode: code } : {}),
      });
    }
  }
  return lanes.map(({ queue, queued, total }) => {
    const causes = rows.filter((row) => row.queue === queue);
    return {
      queue,
      queued,
      total,
      newestAt: causes[0]?.newest_at.toISOString() ?? null,
      causes: causes.map(({ cause, jobs }) => ({ cause, jobs })),
    };
  });
}

export async function collectQueueDiagnostics(params: {
  readonly boss: DiagnosticsBoss;
  readonly pool: Pick<Pool, "query">;
  readonly now: Date;
  readonly diagnosticQueues?: readonly string[];
  readonly dlqQueues?: readonly string[];
  readonly lostRunningMinAgeSeconds?: number;
}): Promise<QueueDiagnosticsReport> {
  const diagnosticQueues = params.diagnosticQueues ?? WORKER_DIAGNOSTIC_QUEUES;
  const dlqQueues = params.dlqQueues ?? WORKER_DLQ_QUEUES;
  const requestedQueues = [...new Set([...diagnosticQueues, ...dlqQueues])];

  const lostRunningMinAgeSeconds =
    params.lostRunningMinAgeSeconds ??
    DEFAULT_PR_ACTOR_LEASE_TTL_SECONDS + STALE_QUEUED_WORK_GRACE_SECONDS;
  const nowIso = params.now.toISOString();
  const lanesPromise = fetchLanes(params.boss, params.pool, requestedQueues);
  const lanesFor = async (names: readonly string[]) => {
    const lanes = await lanesPromise;
    return names.map((queue) => {
      const lane = lanes.get(queue);
      if (lane == null) throw new Error(`Queue ${queue} does not exist`);
      return lane;
    });
  };

  const [queues, deadLetters, dbStats] = await Promise.all([
    lanesFor(diagnosticQueues),
    lanesFor(dlqQueues).then((lanes) => withDeadLetterCauses(params.pool, lanes)),
    (async () => {
      try {
        const oldestQuery = params.pool.query<{ age_ms: string | number | null }>(
          `SELECT EXTRACT(EPOCH FROM (statement_timestamp() - started_at)) * 1000 AS age_ms
             FROM agent_work_items
            WHERE status = 'running' AND started_at IS NOT NULL
            ORDER BY started_at ASC
            LIMIT 1`,
        );
        const staleQuery = params.pool.query<{
          id: string;
          resource_key: string;
          work_type: string;
          age_seconds: string | number;
        }>(
          `SELECT w.id::text AS id,
                  w.resource_key,
                  w.type AS work_type,
                  EXTRACT(EPOCH FROM (statement_timestamp() - w.created_at)) AS age_seconds
             FROM agent_work_items w
            WHERE w.type IN ('review', 'description', 'verification', 'ask')
              AND w.status = 'queued'
              AND w.created_at < statement_timestamp() - ($1 * interval '1 second')
              ${staleQueuedWorkLivenessSql("statement_timestamp()")}
            ORDER BY w.created_at ASC
            LIMIT $2::int`,
          [STALE_QUEUED_WORK_GRACE_SECONDS, STALE_QUEUED_WORK_BATCH_SIZE],
        );
        const lostQuery = params.pool.query<{
          id: string;
          resource_key: string;
          work_type: string;
          age_seconds: string | number;
        }>(
          `SELECT w.id::text AS id,
                  w.resource_key,
                  w.type AS work_type,
                  EXTRACT(EPOCH FROM (statement_timestamp() - w.started_at)) AS age_seconds
             FROM agent_work_items w
            WHERE w.type IN ('review', 'description', 'verification', 'ask')
              AND w.status = 'running'
              AND w.started_at IS NOT NULL
              AND w.started_at < statement_timestamp() - ($1 * interval '1 second')
              ${lostRunningWorkLivenessSql("statement_timestamp()")}
            ORDER BY w.started_at ASC
            LIMIT $2::int`,
          [lostRunningMinAgeSeconds, STALE_QUEUED_WORK_BATCH_SIZE],
        );
        const [result, stale, lost] = await Promise.all([oldestQuery, staleQuery, lostQuery]);
        let oldestRunningWorkItemAgeMs: number | null = null;
        const raw = result.rows[0]?.age_ms;
        if (raw != null) {
          const age = typeof raw === "number" ? raw : Number(raw);
          if (Number.isFinite(age)) oldestRunningWorkItemAgeMs = Math.max(0, age);
        }
        const staleQueuedWorkItems: StaleQueuedWorkItem[] = stale.rows.map((row) => {
          const age =
            typeof row.age_seconds === "number" ? row.age_seconds : Number(row.age_seconds);
          return {
            workItemId: row.id,
            resourceKey: row.resource_key,
            workType: row.work_type,
            ageSeconds: Number.isFinite(age) ? Math.floor(age) : null,
          };
        });
        const lostRunningWorkItems: LostRunningWorkItem[] = lost.rows.map((row) => {
          const age =
            typeof row.age_seconds === "number" ? row.age_seconds : Number(row.age_seconds);
          return {
            workItemId: row.id,
            resourceKey: row.resource_key,
            workType: row.work_type,
            ageSeconds: Number.isFinite(age) ? Math.floor(age) : null,
          };
        });
        return { oldestRunningWorkItemAgeMs, staleQueuedWorkItems, lostRunningWorkItems };
      } catch (error) {
        const code = errorCode(error);
        const message = errorMessage(error);
        logError(
          "agent_queue_diagnostics_db_failed",
          {
            message,
            ...(code != null ? { errorCode: code } : {}),
            at: nowIso,
          },
          error,
        );
        return {
          oldestRunningWorkItemAgeMs: null,
          staleQueuedWorkItems: [] as StaleQueuedWorkItem[],
          lostRunningWorkItems: [] as LostRunningWorkItem[],
          dbError: {
            message,
            ...(code != null ? { errorCode: code } : {}),
          },
        };
      }
    })(),
  ]);
  const { oldestRunningWorkItemAgeMs, staleQueuedWorkItems, lostRunningWorkItems } = dbStats;
  const dbError = "dbError" in dbStats ? dbStats.dbError : undefined;

  return {
    at: params.now.toISOString(),
    queues,
    deadLetters,
    oldestRunningWorkItemAgeMs,
    staleQueuedWorkItems,
    lostRunningWorkItems,
    ...(dbError != null ? { degraded: true, dbError } : {}),
  };
}

export function logQueueDiagnosticsReport(
  report: QueueDiagnosticsReport,
  reportedDeadLetters = new Map<string, string>(),
) {
  if (report.dbError != null) {
    logWarn("agent_queue_diagnostics_degraded", {
      message: report.dbError.message,
      ...(report.dbError.errorCode != null ? { errorCode: report.dbError.errorCode } : {}),
      at: report.at,
    });
  }
  for (const lane of report.queues) {
    logDebug("agent_queue_stats", {
      queue: lane.queue,
      queued: lane.queued,
      active: lane.active,
      total: lane.total,
      deferred: lane.deferred,
      failed: lane.failed,
      at: report.at,
    });
    if (lane.queued >= QUEUE_DIAGNOSTICS_QUEUED_WARN_THRESHOLD) {
      logWarn("agent_queue_depth_high", {
        queue: lane.queue,
        queued: lane.queued,
        active: lane.active,
        threshold: QUEUE_DIAGNOSTICS_QUEUED_WARN_THRESHOLD,
        at: report.at,
      });
    }
    if (lane.deferred >= QUEUE_DIAGNOSTICS_DEFERRED_WARN_THRESHOLD) {
      logWarn("agent_queue_deferred_high", {
        queue: lane.queue,
        deferred: lane.deferred,
        threshold: QUEUE_DIAGNOSTICS_DEFERRED_WARN_THRESHOLD,
        at: report.at,
      });
    }
    if (lane.failed > 0) {
      logWarn("agent_queue_failed_present", {
        queue: lane.queue,
        failed: lane.failed,
        total: lane.total,
        at: report.at,
      });
    }
  }
  for (const dlq of report.deadLetters) {
    logDebug("agent_dead_letter_stats", {
      queue: dlq.queue,
      queued: dlq.queued,
      total: dlq.total,
      at: report.at,
    });
    const newestAt = dlq.newestAt ?? "";
    const reportedAt = reportedDeadLetters.get(dlq.queue);
    if (dlq.queued > 0 && (reportedAt === undefined || newestAt > reportedAt)) {
      reportedDeadLetters.set(dlq.queue, newestAt);
      logWarn("agent_dead_letter_non_empty", {
        queue: dlq.queue,
        queued: dlq.queued,
        total: dlq.total,
        newestAt: dlq.newestAt,
        causes: dlq.causes,
        at: report.at,
      });
    }
  }
  logDebug("agent_work_item_age", {
    oldestRunningWorkItemAgeMs: report.oldestRunningWorkItemAgeMs,
    at: report.at,
  });
  if (
    report.oldestRunningWorkItemAgeMs != null &&
    report.oldestRunningWorkItemAgeMs >= QUEUE_DIAGNOSTICS_OLDEST_RUNNING_WARN_MS
  ) {
    logWarn("agent_work_item_age_high", {
      oldestRunningWorkItemAgeMs: report.oldestRunningWorkItemAgeMs,
      thresholdMs: QUEUE_DIAGNOSTICS_OLDEST_RUNNING_WARN_MS,
      at: report.at,
    });
  }
  for (const stale of report.staleQueuedWorkItems) {
    logWarn("agent_work_queued_stale", {
      workItemId: stale.workItemId,
      resourceKey: stale.resourceKey,
      workType: stale.workType,
      ageSeconds: stale.ageSeconds,
      graceSeconds: STALE_QUEUED_WORK_GRACE_SECONDS,
    });
  }
  for (const lost of report.lostRunningWorkItems) {
    logWarn("agent_work_running_lost", {
      workItemId: lost.workItemId,
      resourceKey: lost.resourceKey,
      workType: lost.workType,
      ageSeconds: lost.ageSeconds,
    });
  }
}

export function startPeriodicQueueDiagnostics(params: {
  readonly intervalMs: number;
  readonly now: () => Date;
  readonly tick: (now: Date) => Promise<void>;
  readonly setIntervalFn?: typeof setInterval;
  readonly clearIntervalFn?: typeof clearInterval;
}): { readonly stop: () => void } {
  const setIntervalFn = params.setIntervalFn ?? setInterval;
  const clearIntervalFn = params.clearIntervalFn ?? clearInterval;
  let inFlight = false;
  let inFlightStartedAtMs: number | null = null;
  let overlapCount = 0;
  const handle = setIntervalFn(() => {
    const tickNow = params.now();
    if (inFlight) {
      overlapCount += 1;
      logWarn("queue_diagnostics_tick_overlapped", {
        intervalMs: params.intervalMs,
        overlapCount,
        elapsedMs:
          inFlightStartedAtMs != null ? Math.max(0, tickNow.getTime() - inFlightStartedAtMs) : null,
      });
      return;
    }
    inFlight = true;
    inFlightStartedAtMs = tickNow.getTime();
    const wallStartedAtMs = Date.now();
    void params
      .tick(tickNow)
      .then(() => {
        logDebug("agent_queue_diagnostics_sweep_completed", {
          elapsedMs: Math.max(0, Date.now() - wallStartedAtMs),
        });
      })
      .catch((error) => {
        const code = errorCode(error);
        logWarn("agent_queue_diagnostics_failed", {
          message: errorMessage(error),
          ...(code != null ? { errorCode: code } : {}),
          elapsedMs: Math.max(0, Date.now() - wallStartedAtMs),
        });
      })
      .finally(() => {
        inFlight = false;
        inFlightStartedAtMs = null;
        overlapCount = 0;
      });
  }, params.intervalMs);
  return {
    stop: () => {
      clearIntervalFn(handle);
    },
  };
}

const WORKER_READINESS_ALLOWED_REASONS: Record<string, true> = {
  postgres_unreachable: true,
  pg_boss_not_installed: true,
  consumers_not_registered: true,
  readiness_probe_timeout: true,
  readiness_probe_failed: true,
};

function sanitizeReadinessReasons(reasons: readonly string[]): string {
  const safe = reasons.filter((reason) => Object.hasOwn(WORKER_READINESS_ALLOWED_REASONS, reason));
  return safe.length > 0 ? safe.join(",") : "readiness_probe_failed";
}

export async function startWorkerHealthServer(params: {
  readonly port: number;
  readonly host?: string;
  readonly getReadiness: () => Promise<WorkerReadinessSnapshot>;
  readonly closeTimeoutMs?: number;
  readonly readinessCacheTtlMs?: number;
  readonly readinessTimeoutMs?: number;
  readonly serverFactory?: () => Server;
}): Promise<{ readonly server: Server; readonly close: () => Promise<void> }> {
  const serverFactory: () => Server = params.serverFactory ?? createServer;
  const server = serverFactory();
  server.requestTimeout = WEBHOOK_REQUEST_TIMEOUT_MS;
  server.headersTimeout = WEBHOOK_HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = WEBHOOK_KEEP_ALIVE_TIMEOUT_MS;
  server.maxConnections = WEBHOOK_MAX_CONNECTIONS;

  const cacheTtlMs = params.readinessCacheTtlMs ?? HEALTH_READINESS_CACHE_TTL_MS;
  const timeoutMs = params.readinessTimeoutMs ?? HEALTH_DB_PING_TIMEOUT_MS;
  let cached: { readonly snapshot: WorkerReadinessSnapshot; readonly expiresAt: number } | null =
    null;
  let inFlight: Promise<WorkerReadinessSnapshot> | null = null;
  let activeProbe: Promise<WorkerReadinessSnapshot> | null = null;

  const resolveReadiness = (): Promise<WorkerReadinessSnapshot> => {
    const now = Date.now();
    if (cacheTtlMs > 0 && cached !== null && now < cached.expiresAt) {
      return Promise.resolve(cached.snapshot);
    }
    if (inFlight !== null) {
      return inFlight;
    }
    if (activeProbe !== null) {
      return Promise.resolve({
        ready: false,
        reasons: ["readiness_probe_timeout"],
        missingQueues: [],
      });
    }
    const rawProbe = Promise.resolve()
      .then(() => params.getReadiness())
      .catch((error: unknown): WorkerReadinessSnapshot => {
        const code = errorCode(error);
        logWarn("worker_readiness_probe_failed", {
          message: errorMessage(error),
          ...(code != null ? { errorCode: code } : {}),
        });
        return {
          ready: false,
          reasons: ["readiness_probe_failed"],
          missingQueues: [],
        };
      });
    activeProbe = rawProbe;
    void rawProbe.finally(() => {
      if (activeProbe === rawProbe) activeProbe = null;
    });
    inFlight = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<WorkerReadinessSnapshot>((resolve) => {
        timer = setTimeout(() => {
          logWarn("worker_readiness_probe_timeout", { timeoutMs });
          resolve({
            ready: false,
            reasons: ["readiness_probe_timeout"],
            missingQueues: [],
          });
        }, timeoutMs);
        timer.unref();
      });
      try {
        const snapshot = await Promise.race([rawProbe, timeoutPromise]);
        if (cacheTtlMs > 0) {
          cached = { snapshot, expiresAt: Date.now() + cacheTtlMs };
        }
        return snapshot;
      } finally {
        clearTimeout(timer);
        inFlight = null;
      }
    })();
    return inFlight;
  };

  server.on("request", (req, res) => {
    const path = req.url?.split("?")[0] ?? "/";
    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("ok");
      return;
    }
    if (req.method === "GET" && path === "/ready") {
      void resolveReadiness().then((snapshot) => {
        if (res.destroyed || res.headersSent) return;
        res.writeHead(snapshot.ready ? 200 : 503, {
          "content-type": "text/plain; charset=utf-8",
        });
        res.end(
          snapshot.ready ? "ready" : `not ready: ${sanitizeReadinessReasons(snapshot.reasons)}`,
        );
      });
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("");
  });

  const listenHost = params.host ?? WORKER_HEALTH_DEFAULT_HOST;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(params.port, listenHost);
  });

  return {
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeIdleConnections();
        const timer = setTimeout(() => {
          server.closeAllConnections();
          resolve();
        }, params.closeTimeoutMs ?? 5_000);
        timer.unref();
        server.close((error) => {
          clearTimeout(timer);
          if (!error || errorCode(error) === "ERR_SERVER_NOT_RUNNING") {
            resolve();
          } else {
            reject(error);
          }
        });
      }),
  };
}

export async function listTerminalReviewsWithOpenOwnChecks(
  pool: Pool,
  limit = STALE_QUEUED_WORK_BATCH_SIZE,
): Promise<readonly LostRunningWorkItem[]> {
  const result = await pool.query<{
    id: string;
    resource_key: string;
    work_type: string;
  }>(
    `SELECT w.id::text AS id,
            w.resource_key,
            w.type AS work_type
       FROM agent_work_items w
       LEFT JOIN publish_records p
         ON p.work_item_id = w.id
        AND p.step = 'check_run'
       LEFT JOIN github_repository_capabilities g
         ON g.installation_id = w.installation_id
        AND g.owner = w.owner
        AND g.repo = w.repo
      CROSS JOIN LATERAL (
        -- Blocked candidates would refill the bounded batch. As in closeOpenOwnVerdict,
        -- no saved record allows repair and a missing key is unknown.
        SELECT g.installation_id IS NULL OR g.capabilities->>'checksWrite' = 'available' AS checks,
               g.installation_id IS NULL OR g.capabilities->>'statusesWrite' = 'available' AS statuses
      ) writable
      WHERE w.type = 'review'
        AND w.status IN ('completed', 'failed', 'cancelled', 'superseded')
        AND (
          (p.detail ? 'selectedOwnVerdict' AND (
            (writable.checks
              AND COALESCE(p.detail->>'ownCheckApplied', '') <> 'true'
              AND COALESCE(p.detail->>'ownCheckState', '') <> 'skipped-for-this-run'
              AND NOT EXISTS (
                SELECT 1 FROM operation_intents i
                WHERE i.work_item_id = w.id
                  AND i.status = 'outcome_unknown'
                  AND i.detail->>'unknownResolution' = 'terminal'
                  AND (
                    i.operation_key = 'review:check_run_close:' || w.id::text || ':' || w.review_lens
                    OR (
                      i.mutation_kind = 'github.pr_surface.finishReviewCheck'
                      AND i.detail->>'parentOperationKey' =
                        'review:check_run_close:' || w.id::text || ':' || w.review_lens
                    )
                  )
              ))
            OR (writable.statuses
              AND p.detail->'selectedOwnVerdict'->'status'->>'enabled' = 'true'
              AND COALESCE(p.detail->'selectedOwnVerdict'->'status'->>'headSha', '')
                  NOT IN ('', 'deferred-to-worker')
              AND COALESCE(p.detail->>'ownStatusApplied', '') <> 'true'
              AND COALESCE(p.detail->>'ownStatusState', '') <> 'skipped-for-this-run')
          ))
          OR (NOT (p.detail ? 'selectedOwnVerdict') AND p.status = 'completed'
            AND (writable.checks OR writable.statuses) AND (
            COALESCE(p.detail->>'status', '') = 'in_progress'
            OR COALESCE(p.detail->>'conclusion', '') = ''
          ))
          OR (p.id IS NULL AND (writable.checks OR writable.statuses) AND EXISTS (
            SELECT 1 FROM operation_intents i WHERE i.work_item_id = w.id
              AND i.mutation_kind = 'github.review_commit_status'
              AND (i.detail->>'state' = 'pending'
                   OR i.operation_key LIKE 'review:commit_status:%:pending')
              AND (i.status IN ('reconciled', 'outcome_unknown') OR i.detail ? '__result'
                   OR (i.status <> 'failed' AND i.detail->'__mutating' = 'true'::jsonb))
          ))
        )
      ORDER BY w.updated_at ASC
      LIMIT $1::int`,
    [limit],
  );
  return result.rows.map((row) => ({
    workItemId: row.id,
    resourceKey: row.resource_key,
    workType: row.work_type,
    ageSeconds: null,
  }));
}

async function closeOpenOwnVerdict(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly workItemId: string;
}) {
  const core = await getWorkItemCore(params.pool, params.workItemId);
  if (core == null || asTerminalOwnCheckStatus(core.status) == null) return;
  if (core.type !== "review" || !isAnyReviewLens(core.reviewLens)) {
    return;
  }
  if (core.headSha === DEFERRED_HEAD_SHA) return;
  const identity = {
    workItemId: core.id,
    resourceKey: core.resourceKey,
    reviewLens: core.reviewLens,
  };
  const record = await getOwnVerdictCloseRecord(params.pool, identity);
  const checkDetail = await createPublishContext(params.pool, {
    workItemId: core.id,
    resourceKey: core.resourceKey,
    reviewLens: core.reviewLens,
  }).completed("check_run");
  const closeIntents = await ownCheckCloseIntents(params.pool, identity);
  if (
    record?.legacyClosed ||
    (record?.selected == null && !isOwnCheckOpen(checkDetail, closeIntents))
  )
    return;
  const saved = await loadGithubCapabilityObservation(params.pool, core);
  const available = availableInstallationCapabilities({
    appId: params.cfg.github.appId,
    installationId: core.installationId,
    owner: core.owner,
    repo: core.repo,
  });
  const unknown = unknownInstallationCapabilities(available.scope, String(saved?.generation ?? 0));
  const capabilities = createReviewCapabilityPolicy(
    saved == null
      ? available
      : {
          ...available,
          generation: String(saved.generation),
          availability: { ...unknown.availability, ...saved.capabilities },
        },
    saved == null
      ? undefined
      : async (operation) => {
          await recordGithubCapabilityDenial(params.pool, {
            installationId: core.installationId,
            owner: core.owner,
            repo: core.repo,
            generation: saved.generation,
            operation,
          });
        },
  );
  const checkNeedsRepair = !record?.checkApplied && record?.checkState !== "skipped-for-this-run";
  const statusNeedsRepair =
    record?.selected == null
      ? params.cfg.features.commitStatus ||
        (await hasOwnVerdictSurfaceAcceptance(params.pool, identity, "status"))
      : ownVerdictStatusApplicable(record.selected) &&
        !record.statusApplied &&
        record.statusState !== "skipped-for-this-run";
  if (
    (!checkNeedsRepair || capabilities.access("checksWrite") !== "available") &&
    (!statusNeedsRepair || capabilities.access("statusesWrite") !== "available")
  )
    return;
  const installation = await productionInstallationSurface.token(params.cfg, core.installationId);
  const prSurface = await productionInstallationSurface.create({
    cfg: params.cfg,
    installationId: core.installationId,
    owner: core.owner,
    repo: core.repo,
    prNumber: core.prNumber,
    installation,
    capabilities,
    mutationBoundary: unfencedSurface(),
  });
  await reviewVerdict({
    pool: params.pool,
    prSurface,
    owner: core.owner,
    repo: core.repo,
    prNumber: core.prNumber,
    workItemId: core.id,
    resourceKey: core.resourceKey,
    reviewLens: core.reviewLens,
    headSha: core.headSha,
    leaseEpoch: null,
    commitStatusEnabled: params.cfg.features.commitStatus,
    summaryCommentId: null,
  }).repairIfOpen();
}

async function finishCancelRequestedRunningWork(pool: Pool) {
  const rows = await pool.query<{ id: string; linked: boolean }>(
    `SELECT w.id::text AS id, (w.superseded_by IS NOT NULL) AS linked
       FROM agent_work_items w
      WHERE w.status = 'running'
        AND w.cancel_requested_at IS NOT NULL
        ${lostRunningWorkLivenessSql("statement_timestamp()")}
      ORDER BY w.started_at ASC NULLS LAST
      LIMIT $1`,
    [STALE_QUEUED_WORK_BATCH_SIZE],
  );
  for (const row of rows.rows) {
    if (!(await transitionCancelRequestedLostRunning(pool, row))) continue;
    await supersedePendingVerdictProjectionsForWorkItem(pool, row.id);
    const core = await getWorkItemCore(pool, row.id);
    if (core == null) continue;
    await recordLostRunningTerminal(
      pool,
      core,
      row.linked
        ? { kind: "superseded", reason: "cancel_requested" }
        : { kind: "cancelled", reason: "cancel_requested" },
    );
  }
}

export async function reconcileLostRunningWork(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly items: readonly LostRunningWorkItem[];
}) {
  await finishCancelRequestedRunningWork(params.pool);
  const seen = new Set<string>();
  for (const item of params.items) {
    seen.add(item.workItemId);
    try {
      const core = await getWorkItemCore(params.pool, item.workItemId);
      if (core == null || core.status !== "running") continue;
      const marked = await markLostRunningWorkFailed(
        params.pool,
        item.workItemId,
        params.cfg.queue.prActorLeaseTtlSeconds + STALE_QUEUED_WORK_GRACE_SECONDS,
      );
      if (!marked) continue;
      await supersedePendingVerdictProjectionsForWorkItem(params.pool, item.workItemId);
      await recordLostRunningTerminal(params.pool, core, {
        kind: "failure",
        failure: {
          failureDomain: "internal",
          errorKind: "worker_lost",
          errorMessage: "worker_lost",
        },
      });
      logWarn("lost_running_work_reconciled", {
        workItemId: item.workItemId,
        resourceKey: item.resourceKey,
        workType: item.workType,
        ageSeconds: item.ageSeconds,
        errorKind: "worker_lost",
      });
      if (core.type !== "review") continue;
      await closeOpenOwnVerdict({
        cfg: params.cfg,
        pool: params.pool,
        workItemId: item.workItemId,
      });
    } catch (error) {
      logWarn("lost_running_work_reconcile_failed", {
        workItemId: item.workItemId,
        resourceKey: item.resourceKey,
        workType: item.workType,
        message: errorMessage(error),
      });
    }
  }

  let extra: readonly LostRunningWorkItem[] = [];
  try {
    extra = await listTerminalReviewsWithOpenOwnChecks(params.pool);
  } catch (error) {
    logWarn("lost_running_work_open_check_list_failed", {
      message: errorMessage(error),
    });
  }

  for (const item of extra) {
    if (seen.has(item.workItemId)) continue;
    try {
      await closeOpenOwnVerdict({
        cfg: params.cfg,
        pool: params.pool,
        workItemId: item.workItemId,
      });
    } catch (error) {
      logWarn("lost_running_work_reconcile_failed", {
        workItemId: item.workItemId,
        resourceKey: item.resourceKey,
        workType: item.workType,
        message: errorMessage(error),
      });
    }
  }

  try {
    await reconcileStrandedVerdictProjections({
      cfg: params.cfg,
      pool: params.pool,
    });
  } catch (error) {
    logWarn("stranded_verdict_projections_sweep_failed", {
      message: errorMessage(error),
    });
  }
}

export async function reconcileStrandedVerdictProjections(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly limit?: number;
  readonly minAgeSeconds?: number;
}) {
  return recoverStrandedVerdictProjections({
    cfg: params.cfg,
    pool: params.pool,
    limit: params.limit,
    minAgeSeconds: params.minAgeSeconds,
    resolveBotUserId: async () =>
      (await productionInstallationSurface.botIdentity(params.cfg)).userId,
    createPrSurface: async (core, row) => {
      const saved = await loadGithubCapabilityObservation(params.pool, core);
      const available = availableInstallationCapabilities({
        appId: params.cfg.github.appId,
        installationId: core.installationId,
        owner: core.owner,
        repo: core.repo,
      });
      const unknown = unknownInstallationCapabilities(
        available.scope,
        String(saved?.generation ?? 0),
      );
      const capabilities = createReviewCapabilityPolicy(
        saved == null
          ? available
          : {
              ...available,
              generation: String(saved.generation),
              availability: { ...unknown.availability, ...saved.capabilities },
            },
        saved == null
          ? undefined
          : async (operation) => {
              await recordGithubCapabilityDenial(params.pool, {
                installationId: core.installationId,
                owner: core.owner,
                repo: core.repo,
                generation: saved.generation,
                operation,
              });
            },
      );
      const writesReviewEvent =
        row.projectionKind === "verification_verdict" ||
        (isRecord(row.payload) && row.payload.reviewEvent != null);
      if (
        capabilities.access("checksWrite") !== "available" &&
        capabilities.access("statusesWrite") !== "available" &&
        !(writesReviewEvent && capabilities.access("reviewWrite") === "available")
      ) {
        return null;
      }
      const installation = await productionInstallationSurface.token(
        params.cfg,
        core.installationId,
      );
      return productionInstallationSurface.create({
        cfg: params.cfg,
        installationId: core.installationId,
        owner: core.owner,
        repo: core.repo,
        prNumber: core.prNumber,
        installation,
        capabilities,
        mutationBoundary: unfencedSurface(),
      });
    },
  });
}

async function finishCancelRequestedQueuedWork(pool: Pool) {
  const rows = await pool.query<{ id: string; linked: boolean; type: WorkType }>(
    `SELECT w.id::text AS id, (w.superseded_by IS NOT NULL) AS linked, w.type
       FROM agent_work_items w
      WHERE w.status = 'queued'
        AND w.cancel_requested_at IS NOT NULL
        AND (
          (w.type = 'ask' ${liveQueueJobSql()})
          OR (w.type <> 'ask' ${staleQueuedWorkLivenessSql("statement_timestamp()")})
        )
      ORDER BY w.created_at ASC
      LIMIT $1`,
    [STALE_QUEUED_WORK_BATCH_SIZE],
  );
  for (const row of rows.rows) {
    try {
      await transitionCancelRequestedStaleQueued(pool, row);
    } catch (error) {
      logWarn("stale_queued_work_reconcile_failed", {
        workItemId: row.id,
        workType: row.type,
        message: errorMessage(error),
      });
    }
  }
}

export async function reconcileStaleQueuedWork(params: {
  readonly cfg: Config;
  readonly pool: Pool;
  readonly items: readonly StaleQueuedWorkItem[];
}) {
  await finishCancelRequestedQueuedWork(params.pool);
  for (const item of params.items) {
    try {
      const core = await getWorkItemCore(params.pool, item.workItemId);
      if (core == null || core.status !== "queued") continue;
      const marked = await markStaleQueuedWorkFailed(params.pool, item.workItemId);
      if (!marked) continue;
      if (core.type !== "review") continue;
      await closeOpenOwnVerdict({
        cfg: params.cfg,
        pool: params.pool,
        workItemId: item.workItemId,
      });
    } catch (error) {
      logWarn("stale_queued_work_reconcile_failed", {
        workItemId: item.workItemId,
        resourceKey: item.resourceKey,
        workType: item.workType,
        message: errorMessage(error),
      });
    }
  }
}

const TERMINAL_STATUSES = ["completed", "failed", "cancelled", "superseded"];

export type RetentionResult = {
  readonly workItemsDeleted: number;
  readonly webhookEventsDeleted: number;
  readonly webhookDuplicatesDeleted: number;
  readonly webhookReplaysDeleted: number;
  readonly agentEventsDeleted: number;
  readonly agentFeedbackDeleted: number;
  readonly askQuotaBucketsDeleted: number;
  readonly prHeadCiStateDeleted: number;
  readonly reviewApprovalsDeleted: number;
};

const RETENTION_MAX_CONCURRENCY = 2;

async function runBounded<T>(tasks: readonly (() => Promise<T>)[], concurrency: number) {
  const results: T[] = [];
  const failures = new Map<number, unknown>();
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (nextIndex < tasks.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const task = tasks[idx];
      if (!task) continue;
      try {
        results[idx] = await task();
      } catch (error) {
        failures.set(idx, error);
      }
    }
  });
  await Promise.all(workers);
  for (let idx = 0; idx < tasks.length; idx += 1) {
    if (failures.has(idx)) throw failures.get(idx);
  }
  return results;
}

async function deleteInBatches(pool: Pool, sql: string, values: unknown[], signal?: AbortSignal) {
  let deleted = 0;
  for (;;) {
    if (signal?.aborted) return deleted;
    const result = await pool.query(sql, values);
    const batch = result.rowCount ?? 0;
    deleted += batch;
    if (batch < RETENTION_DELETE_BATCH_SIZE) return deleted;
  }
}

export async function runRetention(
  pool: Pool,
  cfg: Pick<Config, "retention" | "agentEvents">,
  options?: { readonly signal?: AbortSignal },
): Promise<RetentionResult> {
  const signal = options?.signal;
  const [
    workItemsDeleted = 0,
    webhookEventsDeleted = 0,
    webhookDuplicatesDeleted = 0,
    webhookReplaysDeleted = 0,
    agentEventsDeleted = 0,
    agentFeedbackDeleted = 0,
    askQuotaBucketsDeleted = 0,
    prHeadCiStateDeleted = 0,
    reviewApprovalsDeleted = 0,
  ] = await runBounded<number>(
    [
      () =>
        deleteInBatches(
          pool,
          `DELETE FROM agent_work_items
              WHERE id IN (
                SELECT id FROM agent_work_items
                 WHERE status = ANY($1::text[])
                   AND COALESCE(completed_at, updated_at) < now() - ($2::bigint * interval '1 second')
                 LIMIT $3::int
              )`,
          [TERMINAL_STATUSES, cfg.retention.agentWorkSeconds, RETENTION_DELETE_BATCH_SIZE],
          signal,
        ),
      () =>
        deleteInBatches(
          pool,
          `DELETE FROM webhook_events
              WHERE id IN (
                SELECT id FROM webhook_events
                 WHERE received_at < now() - ($1::bigint * interval '1 second')
                 LIMIT $2::int
              )`,
          [cfg.retention.webhookEventsSeconds, RETENTION_DELETE_BATCH_SIZE],
          signal,
        ),
      () =>
        deleteInBatches(
          pool,
          `DELETE FROM webhook_delivery_duplicates
              WHERE id IN (
                SELECT id FROM webhook_delivery_duplicates
                 WHERE received_at < now() - ($1::bigint * interval '1 second')
                 LIMIT $2::int
              )`,
          [cfg.retention.webhookEventsSeconds, RETENTION_DELETE_BATCH_SIZE],
          signal,
        ),
      () =>
        deleteInBatches(
          pool,
          `DELETE FROM webhook_event_replays
              WHERE body_dedupe_key IN (
                SELECT body_dedupe_key FROM webhook_event_replays
                 WHERE accepted_at < now() - ($1::bigint * interval '1 second')
                 ORDER BY accepted_at ASC
                 LIMIT $2::int
              )`,
          [
            Math.max(cfg.retention.webhookEventsSeconds, WEBHOOK_REPLAY_RETENTION_SECONDS),
            RETENTION_DELETE_BATCH_SIZE,
          ],
          signal,
        ),
      async () => {
        if (cfg.agentEvents.retentionSeconds <= 0) return 0;
        return deleteInBatches(
          pool,
          `DELETE FROM agent_events
              WHERE id IN (
                SELECT id FROM agent_events
                 WHERE recorded_at < now() - ($1::bigint * interval '1 second')
                 LIMIT $2::int
              )`,
          [cfg.agentEvents.retentionSeconds, RETENTION_DELETE_BATCH_SIZE],
          signal,
        );
      },
      async () => {
        if (cfg.agentEvents.retentionSeconds <= 0) return 0;
        return deleteInBatches(
          pool,
          `DELETE FROM agent_feedback
              WHERE id IN (
                SELECT id FROM agent_feedback
                 WHERE recorded_at < now() - ($1::bigint * interval '1 second')
                 LIMIT $2::int
              )`,
          [cfg.agentEvents.retentionSeconds, RETENTION_DELETE_BATCH_SIZE],
          signal,
        );
      },
      () =>
        deleteExpiredAskQuotaState(
          pool,
          cfg.retention.agentWorkSeconds,
          RETENTION_DELETE_BATCH_SIZE,
        ),
      () => deleteExpiredPrHeadCiState(pool, cfg.retention.agentWorkSeconds),
      () => deleteExpiredReviewApprovals(pool, cfg.retention.agentWorkSeconds),
    ],
    RETENTION_MAX_CONCURRENCY,
  );
  await deleteExpiredGithubCapabilities(pool, cfg.retention.agentWorkSeconds);
  return {
    workItemsDeleted,
    webhookEventsDeleted,
    webhookDuplicatesDeleted,
    webhookReplaysDeleted,
    agentEventsDeleted,
    agentFeedbackDeleted,
    askQuotaBucketsDeleted,
    prHeadCiStateDeleted,
    reviewApprovalsDeleted,
  };
}

let warnedAgentEventsRetentionDisabled = false;

export async function ensureRetentionSchedule(
  boss: PgBoss,
  cfg: Pick<Config, "retention" | "agentEvents"> & { readonly queue?: Config["queue"] },
) {
  if (
    cfg.agentEvents.enabled &&
    cfg.agentEvents.retentionSeconds <= 0 &&
    !warnedAgentEventsRetentionDisabled
  ) {
    warnedAgentEventsRetentionDisabled = true;
    logWarn("agent_events_retention_disabled");
  }
  const desired = cfg.queue != null ? queueDefaults({ queue: cfg.queue }) : null;
  await boss.createQueue(RETENTION_QUEUE, {
    ...desired,
    policy: "standard",
  });
  if (
    desired != null &&
    typeof boss.getQueue === "function" &&
    typeof boss.updateQueue === "function"
  ) {
    const current = await boss.getQueue(RETENTION_QUEUE);
    if (current != null) {
      const diff = queueOptionDiff(current, desired);
      if (diff != null) await boss.updateQueue(RETENTION_QUEUE, diff);
    }
  }
  if (cfg.retention.enabled) {
    await boss.schedule(RETENTION_QUEUE, cfg.retention.cron);
  } else {
    await boss.unschedule(RETENTION_QUEUE);
  }
}
