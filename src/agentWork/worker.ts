import type { Pool } from "pg";
import type { Job, JobWithMetadata, PgBoss, WorkOptions } from "pg-boss";
import type { PrSurface } from "../github/prSurface.ts";
import { openAgentWorkWorkerResources } from "./runtime.ts";
import type { ExecutionTracker } from "./executionTracker.ts";
import {
  type Config,
  ACK_QUEUE,
  CI_PROJECTION_QUEUE,
  QUEUE_DIAGNOSTICS_INTERVAL_MS,
  RETENTION_QUEUE,
  RETENTION_QUEUE_POLLING_INTERVAL_SECONDS,
  STALE_QUEUED_WORK_GRACE_SECONDS,
} from "../settings/index.ts";
import { errorLogFields, errorMessage } from "../errors/appError.ts";
import { logDebug, logError, logInfo, logWarn, runWithOperationLogger } from "../evlog.ts";
import { cleanupStaleLocalPrWorkspaces } from "../prWorkspace/localPrWorkspace.ts";
import { executeAckJob } from "./executors/ackExecutor.ts";
import { executeCiProjectionJob } from "./executors/ciProjectionExecutor.ts";
import { createAskWorkExecution } from "./executors/askExecutor.ts";
import { createDescriptionWorkExecution } from "./executors/descriptionExecutor.ts";
import { createReviewWorkExecution } from "./executors/reviewExecutor.ts";
import { createVerificationWorkExecution } from "./executors/verificationExecutor.ts";
import { productionInstallationSurface } from "./installationSurface.ts";
import { leaseBinding } from "./writeFence.ts";
import {
  createDurableRuntime,
  resolveWorkItemHead,
  runDurableWorkItem,
  type DurableJobSpec,
  type DurableRuntime,
  type WorkExecution,
  type WorkExecutionDependencies,
} from "./durableJob.ts";
import {
  WORK_QUEUES,
  type AckJobData,
  type CiProjectionJobData,
  type ReviewWorkItem,
  type WorkType,
} from "./types.ts";
import {
  collectQueueDiagnostics,
  ensureRetentionSchedule,
  evaluateWorkerReadiness,
  logQueueDiagnosticsReport,
  probeWorkerDependencies,
  reconcileLostRunningWork,
  reconcileStaleQueuedWork,
  runRetention,
  startPeriodicQueueDiagnostics,
  startWorkerHealthServer,
  WORKER_CONSUMER_QUEUES,
} from "./workerHealth.ts";
import { scanProjectionRepairPending } from "./prHeadCiState.ts";

export type DurableWorkDefinition<T extends WorkType> = WorkExecution<T> &
  Pick<DurableJobSpec<T>, "type" | "acceptItem" | "resolveHeadSha" | "prActorLease"> & {
    readonly queue: string;
    readonly concurrency: number;
    readonly contextPolicy: NonNullable<DurableJobSpec<T>["contextPolicy"]>;
    readonly dispatch: (
      job: JobWithMetadata<{ workItemId: string; kind?: WorkType }>,
    ) => Promise<void>;
  };

async function resolveReviewHead(prSurface: PrSurface, item: ReviewWorkItem) {
  const resolved = await resolveWorkItemHead(prSurface, item);
  if (resolved.pullRequest != null) return resolved;
  try {
    const current = await prSurface.getHead();
    return { headSha: resolved.headSha, pullRequest: current.pullRequest };
  } catch (error) {
    logWarn("review_pr_identity_fetch_failed", {
      owner: item.owner,
      repo: item.repo,
      pr: item.prNumber,
      message: errorMessage(error),
    });
    return resolved;
  }
}

export function createWorkDefinitions(
  dependencies: WorkExecutionDependencies & { readonly runtime?: DurableRuntime },
) {
  const installationSurface =
    dependencies.installationSurface ??
    dependencies.runtime?.installationSurface ??
    productionInstallationSurface;
  const executionDependencies = { ...dependencies, installationSurface };
  function define<T extends WorkType>(
    policy: Omit<
      DurableWorkDefinition<T>,
      keyof WorkExecution<T> | "dispatch" | "queue" | "prActorLease"
    >,
    execution: WorkExecution<T>,
  ): DurableWorkDefinition<T> {
    const queue = WORK_QUEUES[policy.type];
    const definition = {
      ...policy,
      ...execution,
      queue,
      ...leaseBinding(policy.type, queue),
    };
    return {
      ...definition,
      dispatch: (job) =>
        runDurableWorkItem({
          ...definition,
          cfg: dependencies.cfg,
          pool: dependencies.pool,
          boss: dependencies.boss,
          job,
          runtime: createDurableRuntime({ ...dependencies.runtime, installationSurface }),
        }),
    };
  }
  return {
    review: define(
      {
        type: "review",
        concurrency: dependencies.cfg.concurrency.review,
        contextPolicy: { commenterId: (item) => item.payload.commenterId },
        acceptItem: (item) => item.reviewLens.length > 0,
        resolveHeadSha: resolveReviewHead,
      },
      createReviewWorkExecution(executionDependencies),
    ),
    ask: define(
      {
        type: "ask",
        concurrency: dependencies.cfg.concurrency.ask,
        contextPolicy: { commenterId: (item) => item.payload.commenterId },
        resolveHeadSha: resolveWorkItemHead,
      },
      createAskWorkExecution(executionDependencies),
    ),
    description: define(
      {
        type: "description",
        concurrency: dependencies.cfg.concurrency.description,
        contextPolicy: { commenterId: (item) => item.payload.commenterId },
        resolveHeadSha: resolveWorkItemHead,
      },
      createDescriptionWorkExecution(executionDependencies),
    ),
    verification: define(
      {
        type: "verification",
        concurrency: dependencies.cfg.concurrency.verification,
        contextPolicy: { commenterId: () => undefined },
        resolveHeadSha: resolveWorkItemHead,
      },
      createVerificationWorkExecution(executionDependencies),
    ),
  } satisfies { [T in WorkType]: DurableWorkDefinition<T> };
}

type JobCorrelation = { workItemId?: string; webhookEventId?: string; delivery?: string };

function workerJobMeta(queue: string, data: JobCorrelation, pgBossJobId?: string) {
  return {
    method: "JOB",
    path: `/queues/${queue}`,
    requestId: data.delivery ?? data.workItemId ?? pgBossJobId,
    context: {
      role: "worker",
      queue,
      workItemId: data.workItemId,
      webhookEventId: data.webhookEventId,
      delivery: data.delivery,
      pgBossJobId,
    },
  };
}

export function createConcurrencyGate(limit: number): {
  readonly run: <R>(fn: () => Promise<R>) => Promise<R>;
} {
  const cap = Math.max(1, Math.floor(limit));
  let active = 0;
  const waiters: Array<() => void> = [];
  const acquire = async () => {
    if (active < cap) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  };
  const release = () => {
    const next = waiters.shift();
    if (next) {
      next();
      return;
    }
    active -= 1;
  };
  return {
    async run<R>(fn: () => Promise<R>): Promise<R> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

function registerPlainQueue<T>(
  boss: PgBoss,
  executions: ExecutionTracker,
  queue: string,
  options: Parameters<PgBoss["work"]>[1],
  dispatch: (job: Job<T>) => Promise<void>,
  correlation: (data: T) => JobCorrelation = () => ({}),
): Promise<unknown> {
  const gate =
    typeof options.localConcurrency === "number" && options.localConcurrency > 0
      ? createConcurrencyGate(options.localConcurrency)
      : undefined;
  return boss.work<T>(queue, options, async ([job]) => {
    if (!job) return;
    const run = () =>
      executions.track(() =>
        runWithOperationLogger(workerJobMeta(queue, correlation(job.data), job.id), () =>
          dispatch(job),
        ),
      );
    await (gate ? gate.run(run) : run());
  });
}

type MetadataWorkOptions = WorkOptions & { includeMetadata: true };

function registerMetadataQueue<T extends JobCorrelation>(
  boss: PgBoss,
  executions: ExecutionTracker,
  queue: string,
  options: Omit<WorkOptions, "includeMetadata">,
  dispatch: (job: JobWithMetadata<T>) => Promise<void>,
): Promise<unknown> {
  const workOptions = { ...options, includeMetadata: true } satisfies MetadataWorkOptions;
  const gate =
    typeof options.localConcurrency === "number" && options.localConcurrency > 0
      ? createConcurrencyGate(options.localConcurrency)
      : undefined;
  return boss.work<T, void, MetadataWorkOptions>(queue, workOptions, async ([job]) => {
    if (!job) return;
    const run = () =>
      executions.track(() =>
        runWithOperationLogger(workerJobMeta(queue, job.data, job.id), () =>
          executions.track(() => dispatch(job), { durable: true }),
        ),
      );
    await (gate ? gate.run(run) : run());
  });
}

export function retentionQueueWorkOptions(
  cfg?: Pick<Config, "queue">,
): Parameters<PgBoss["work"]>[1] {
  const heartbeatRefreshSeconds =
    cfg != null ? Math.max(1, Math.floor(cfg.queue.heartbeatSeconds / 2)) : undefined;
  return {
    localConcurrency: 1,
    pollingIntervalSeconds: RETENTION_QUEUE_POLLING_INTERVAL_SECONDS,
    ...(heartbeatRefreshSeconds != null ? { heartbeatRefreshSeconds } : {}),
  };
}

export async function stopWorkerConsumers(boss: PgBoss): Promise<void> {
  await Promise.all([...WORKER_CONSUMER_QUEUES].map((q) => boss.offWork(q, { wait: false })));
}

async function runDiagnosticSweep(event: string, sweep: () => Promise<unknown>): Promise<void> {
  try {
    await sweep();
  } catch (error) {
    logWarn(event, { message: errorMessage(error), ...errorLogFields(error) });
  }
}

async function runWorkerDiagnostics(
  cfg: Config,
  pool: Pool,
  boss: PgBoss,
  now: Date,
  reportedDeadLetters: Map<string, string>,
): Promise<void> {
  const startedAtMs = Date.now();
  const report = await collectQueueDiagnostics({
    boss,
    pool,
    now,
    lostRunningMinAgeSeconds: cfg.queue.prActorLeaseTtlSeconds + STALE_QUEUED_WORK_GRACE_SECONDS,
  });
  logQueueDiagnosticsReport(report, reportedDeadLetters);
  await runDiagnosticSweep("lost_running_work_sweep_failed", () =>
    reconcileLostRunningWork({
      cfg,
      pool,
      items: report.lostRunningWorkItems,
    }),
  );
  await runDiagnosticSweep("stale_queued_work_sweep_failed", () =>
    reconcileStaleQueuedWork({
      cfg,
      pool,
      items: report.staleQueuedWorkItems,
    }),
  );
  await runDiagnosticSweep("local_pr_workspace_sweep_failed", () =>
    cleanupStaleLocalPrWorkspaces(),
  );
  try {
    const repair = await scanProjectionRepairPending({ boss, pool });
    if (repair.pendingScanned > 0 || repair.enqueued > 0 || repair.unreachable > 0) {
      logDebug("ci_projection_repair_scan", {
        pendingScanned: repair.pendingScanned,
        enqueued: repair.enqueued,
        unreachable: repair.unreachable,
        skippedNoInstallation: repair.skippedNoInstallation,
      });
    }
  } catch (e) {
    logWarn("ci_projection_repair_scan_failed", {
      message: errorMessage(e),
      ...errorLogFields(e),
    });
  }
  logDebug("worker_diagnostics_sweep_completed", {
    elapsedMs: Math.max(0, Date.now() - startedAtMs),
  });
}

export type WorkerHandle = {
  readonly pool?: Pool;
  readonly close: () => Promise<void>;
};

export async function startWorkerConsumers(
  cfg: Config,
  pool: Pool,
  boss: PgBoss,
  executions: ExecutionTracker,
  options?: { readonly healthPool?: Pool },
): Promise<WorkerHandle> {
  const healthPool = options?.healthPool ?? pool;
  const retentionAbort = new AbortController();
  const heartbeatRefresh = Math.max(1, Math.floor(cfg.queue.heartbeatSeconds / 2));
  const durableQueueOptions = {
    groupConcurrency: cfg.concurrency.installationGroup,
    heartbeatRefreshSeconds: heartbeatRefresh,
    pollingIntervalSeconds: cfg.queue.pollingIntervalSeconds,
    notifyPollingIntervalSeconds: cfg.queue.pollingIntervalSeconds,
  };
  const fastQueueOptions = {
    pollingIntervalSeconds: cfg.queue.pollingIntervalSeconds,
    notifyPollingIntervalSeconds: cfg.queue.pollingIntervalSeconds,
  };
  const registeredQueues = new Set<string>();
  await ensureRetentionSchedule(boss, cfg);
  await Promise.all([
    registerPlainQueue<AckJobData>(
      boss,
      executions,
      ACK_QUEUE,
      { localConcurrency: cfg.concurrency.ack, ...fastQueueOptions },
      (job) => executeAckJob(cfg, pool, job.data, boss),
      (data) => data,
    ).then(() => {
      registeredQueues.add(ACK_QUEUE);
    }),
    registerPlainQueue<CiProjectionJobData>(
      boss,
      executions,
      CI_PROJECTION_QUEUE,
      { localConcurrency: cfg.concurrency.ack, ...fastQueueOptions },
      (job) => executeCiProjectionJob(cfg, pool, boss, job.data),
      (data) => data,
    ).then(() => {
      registeredQueues.add(CI_PROJECTION_QUEUE);
    }),
    ...Object.values(createWorkDefinitions({ cfg, pool, boss })).map((definition) =>
      registerMetadataQueue(
        boss,
        executions,
        definition.queue,
        { localConcurrency: definition.concurrency, ...durableQueueOptions },
        definition.dispatch,
      ).then(() => {
        registeredQueues.add(definition.queue);
      }),
    ),
    registerPlainQueue(
      boss,
      executions,
      RETENTION_QUEUE,
      retentionQueueWorkOptions(cfg),
      async () => {
        try {
          const result = await runRetention(pool, cfg, { signal: retentionAbort.signal });
          logInfo("retention_cleanup", result);
        } catch (e) {
          logError(
            "retention_cleanup_failed",
            {
              message: errorMessage(e),
              ...errorLogFields(e),
            },
            e,
          );
          throw e;
        }
      },
    ).then(() => {
      registeredQueues.add(RETENTION_QUEUE);
    }),
  ]);
  logInfo("agent_worker_started", {
    queues: [...WORKER_CONSUMER_QUEUES],
    reviewConcurrency: cfg.concurrency.review,
    askConcurrency: cfg.concurrency.ask,
    ackConcurrency: cfg.concurrency.ack,
    descriptionConcurrency: cfg.concurrency.description,
    verificationConcurrency: cfg.concurrency.verification,
  });

  const reportedDeadLetters = new Map<string, string>();
  const runDiagnostics = (now: Date) =>
    runWorkerDiagnostics(cfg, pool, boss, now, reportedDeadLetters);
  await runDiagnostics(new Date());

  const diagnostics = startPeriodicQueueDiagnostics({
    intervalMs: QUEUE_DIAGNOSTICS_INTERVAL_MS,
    now: () => new Date(),
    tick: runDiagnostics,
  });

  let health: { readonly close: () => Promise<void> };
  try {
    health = await startWorkerHealthServer({
      port: cfg.runtime.port,
      host: cfg.runtime.workerHealthHost,
      getReadiness: async () => {
        const deps = await probeWorkerDependencies(healthPool, boss);
        return evaluateWorkerReadiness({
          registeredQueues,
          requiredQueues: WORKER_CONSUMER_QUEUES,
          postgresOk: deps.postgresOk,
          pgBossInstalled: deps.pgBossInstalled,
        });
      },
    });
  } catch (error) {
    retentionAbort.abort();
    diagnostics.stop();
    await stopWorkerConsumers(boss).catch(() => undefined);
    throw error;
  }

  return {
    pool,
    close: async () => {
      retentionAbort.abort();
      diagnostics.stop();
      await health.close().catch((error: unknown) => {
        logWarn("worker_health_server_close_failed", {
          message: errorMessage(error),
          ...errorLogFields(error),
        });
      });
      await stopWorkerConsumers(boss);
    },
  };
}

export async function startAgentWorkWorker(cfg: Config): Promise<WorkerHandle> {
  const resources = await openAgentWorkWorkerResources(cfg);
  let consumers: WorkerHandle;
  try {
    consumers = await startWorkerConsumers(
      cfg,
      resources.pool,
      resources.boss,
      resources.executions,
      { healthPool: resources.healthPool },
    );
  } catch (error) {
    await resources.close().catch((closeError: unknown) => {
      logWarn("worker_resources_close_failed", {
        message: errorMessage(closeError),
        ...errorLogFields(closeError),
      });
    });
    throw error;
  }
  return {
    pool: resources.pool,
    close: async () => {
      await consumers.close().catch((closeError: unknown) => {
        logWarn("worker_consumers_close_failed", {
          message: errorMessage(closeError),
          ...errorLogFields(closeError),
        });
      });
      await resources.close();
    },
  };
}
