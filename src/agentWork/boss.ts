import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  PgBoss,
  type ConstructorOptions,
  type QueueOptions,
  type QueueResult,
  type UpdateQueueOptions,
} from "pg-boss";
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
  PG_BOSS_EVENT_GATE_MAX_KEYS,
  PG_BOSS_EVENT_LOG_WINDOW_MS,
  PG_BOSS_POOL_MAX_WEB,
  PG_BOSS_POOL_MAX_WORKER,
  POSTGRES_CONNECTION_TIMEOUT_MS,
  POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  POSTGRES_LOCK_TIMEOUT_MS,
  POSTGRES_METADATA_LOCK_RETRIES,
  POSTGRES_METADATA_LOCK_RETRY_BASE_DELAY_MS,
  POSTGRES_METADATA_LOCK_TIMEOUT_MS,
  POSTGRES_STATEMENT_TIMEOUT_MS,
  REVIEW_DEAD_LETTER_QUEUE,
  REVIEW_QUEUE,
  VERIFICATION_DEAD_LETTER_QUEUE,
  VERIFICATION_QUEUE,
} from "../settings/index.ts";
import { logDebug, logError, logInfo, logWarn } from "../evlog.ts";
import { AppError, errorCode, errorMessage } from "../errors/appError.ts";
import {
  doesIndexMatchDescriptor,
  ensureConcurrentIndex,
  inspectNamedRelation,
  inspectTableIndexes,
  inspectTargetTable,
  quoteIdent,
  quoteQualifiedIdent,
  withAdvisoryLock,
  withSessionTimeouts,
  type AdvisoryLockOptions,
  type InspectedRelation,
  type PinnedSession,
} from "../db/concurrentIndex.ts";
import type { CreateConcurrentIndexDescriptor } from "../db/migrationSql.ts";
import type { QueueConfig } from "./types.ts";
import { leasedWorkQueues } from "./writeFence.ts";

type BossConfig = Pick<Config, "runtime">;

export const AGENT_DEAD_LETTER_QUEUES = [
  ACK_DEAD_LETTER_QUEUE,
  REVIEW_DEAD_LETTER_QUEUE,
  ASK_DEAD_LETTER_QUEUE,
  DESCRIPTION_DEAD_LETTER_QUEUE,
  VERIFICATION_DEAD_LETTER_QUEUE,
  CI_PROJECTION_DEAD_LETTER_QUEUE,
] as const;

const RETIRED_CI_REFRESH_QUEUE = "agent-work-ci-refresh";
const RETIRED_CI_REFRESH_DEAD_LETTER_QUEUE = "agent-work-ci-refresh-dead";
const RETIRED_CODE_INDEX_BUILD_QUEUE = "code-index-build";

export const PG_BOSS_INDEX_ADVISORY_LOCK_KEY = 4_785_220;

const PG_BOSS_SCHEMA = "pgboss";
const PG_BOSS_JOB_TABLE = "job";
const PG_BOSS_JOB_INDEX_NAME = "job_name_singleton_key_idx";
const PG_BOSS_PARENT_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS job_name_singleton_key_idx ON ONLY pgboss.job (name, singleton_key) WHERE singleton_key IS NOT NULL";
const MAX_PARTITION_RECONCILE_PASSES = 3;

const JOB_SINGLETON_INDEX_SPEC: Pick<
  CreateConcurrentIndexDescriptor,
  "unique" | "method" | "columns" | "predicate"
> = {
  unique: false,
  method: "btree",
  columns: [
    { column: "name", direction: "asc", nulls: "last" },
    { column: "singleton_key", direction: "asc", nulls: "last" },
  ],
  predicate: { kind: "null_test", column: "singleton_key", operator: "is_not_null" },
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export type EnsureJobIndexOptions = {
  readonly advisoryLock?: Omit<AdvisoryLockOptions, "lockKey">;
  readonly metadataLockRetries?: number;
  readonly metadataLockRetryBaseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
};

type DirectPartitionRow = {
  readonly oid: string;
  readonly schema_name: string;
  readonly rel_name: string;
  readonly relkind: string;
};

type AttachedChildIndexRow = {
  readonly index_oid: string;
  readonly table_oid: string;
  readonly is_valid: boolean;
  readonly is_ready: boolean;
  readonly is_live: boolean;
};

export function deterministicPgBossChildIndexName(schemaName: string, tableName: string): string {
  const hash = createHash("sha256").update(`${schemaName}.${tableName}`).digest("hex").slice(0, 16);
  return `pgboss_jnsk_${hash}`;
}

export function queueDefaults(cfg: Pick<QueueConfig, "queue">): QueueOptions {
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

export function queueOptionDiff(
  current: QueueResult,
  desired: UpdateQueueOptions,
): UpdateQueueOptions | null {
  const diff: UpdateQueueOptions = {};
  if (desired.retryLimit !== undefined && current.retryLimit !== desired.retryLimit) {
    diff.retryLimit = desired.retryLimit;
  }
  if (desired.retryDelay !== undefined && current.retryDelay !== desired.retryDelay) {
    diff.retryDelay = desired.retryDelay;
  }
  if (desired.retryBackoff !== undefined && current.retryBackoff !== desired.retryBackoff) {
    diff.retryBackoff = desired.retryBackoff;
  }
  if (desired.retryDelayMax !== undefined && current.retryDelayMax !== desired.retryDelayMax) {
    diff.retryDelayMax = desired.retryDelayMax;
  }
  if (
    desired.expireInSeconds !== undefined &&
    current.expireInSeconds !== desired.expireInSeconds
  ) {
    diff.expireInSeconds = desired.expireInSeconds;
  }
  if (
    desired.heartbeatSeconds !== undefined &&
    current.heartbeatSeconds !== desired.heartbeatSeconds
  ) {
    diff.heartbeatSeconds = desired.heartbeatSeconds;
  }
  if (
    desired.retentionSeconds !== undefined &&
    current.retentionSeconds !== desired.retentionSeconds
  ) {
    diff.retentionSeconds = desired.retentionSeconds;
  }
  if (
    desired.deleteAfterSeconds !== undefined &&
    current.deleteAfterSeconds !== desired.deleteAfterSeconds
  ) {
    diff.deleteAfterSeconds = desired.deleteAfterSeconds;
  }
  if (desired.deadLetter !== undefined && current.deadLetter !== desired.deadLetter) {
    diff.deadLetter = desired.deadLetter;
  }
  if (desired.notify !== undefined && current.notify !== desired.notify) {
    diff.notify = desired.notify;
  }
  return Object.keys(diff).length === 0 ? null : diff;
}

export function bossConstructorOptions(cfg: BossConfig): ConstructorOptions {
  const workerOwnsMaintenance = cfg.runtime.role === "worker";
  return {
    connectionString: cfg.runtime.databaseUrl,
    application_name: "pr-agent",
    max: workerOwnsMaintenance ? PG_BOSS_POOL_MAX_WORKER : PG_BOSS_POOL_MAX_WEB,
    connectionTimeoutMillis: POSTGRES_CONNECTION_TIMEOUT_MS,
    options: [
      `-c statement_timeout=${POSTGRES_STATEMENT_TIMEOUT_MS}`,
      `-c lock_timeout=${POSTGRES_LOCK_TIMEOUT_MS}`,
      `-c idle_in_transaction_session_timeout=${POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
    ].join(" "),
    schedule: workerOwnsMaintenance,
    supervise: workerOwnsMaintenance,
    useListenNotify: workerOwnsMaintenance,
    flowIntervalSeconds: 3600,
    bamIntervalSeconds: 600,
    queueCacheIntervalSeconds: 300,
    cronWorkerIntervalSeconds: 45,
    cronMonitorIntervalSeconds: 45,
    notifyHeartbeatIntervalMs: 60_000,
  };
}

export function createPgBossEventGate(
  windowMs: number,
  maxKeys = PG_BOSS_EVENT_GATE_MAX_KEYS,
): (key: string, now?: number) => number | null {
  const windows = new Map<string, { windowStart: number; repeats: number }>();
  const capacity = Math.max(1, maxKeys);
  return (key, now = Date.now()) => {
    const window = windows.get(key);
    if (window == null || now - window.windowStart >= windowMs) {
      const previousRepeats = window?.repeats ?? 0;
      if (window != null) {
        windows.delete(key);
      } else if (windows.size >= capacity) {
        for (const [entryKey, entry] of windows) {
          if (now - entry.windowStart >= windowMs) windows.delete(entryKey);
        }
        while (windows.size >= capacity) {
          const oldestKey = windows.keys().next().value;
          if (oldestKey === undefined) break;
          windows.delete(oldestKey);
        }
      }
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
    const code = errorCode(error);
    const suppressedRepeats = eventGate(pgBossEventKey(error));
    if (suppressedRepeats == null) return;
    logError("pg_boss_error", {
      message: error.message,
      ...(code != null ? { errorCode: code } : {}),
      suppressedRepeats,
    });
  });
  boss.on("warning", (warning) => {
    const code = errorCode(warning);
    const suppressedRepeats = eventGate(pgBossEventKey(warning));
    if (suppressedRepeats == null) return;
    logWarn("pg_boss_warning", {
      message: warning.message,
      ...(code != null ? { errorCode: code } : {}),
      suppressedRepeats,
    });
  });
  try {
    await boss.start();
  } catch (error) {
    await boss
      .stop({ close: true, graceful: false, timeout: 1_000 })
      .catch((stopError: unknown) => {
        const code = errorCode(stopError);
        logWarn("pg_boss_stop_after_start_failure_failed", {
          message: errorMessage(stopError),
          ...(code != null ? { errorCode: code } : {}),
        });
      });
    throw error;
  }
  return boss;
}

export async function ensureAgentQueues(boss: PgBoss, cfg: QueueConfig, pool: Pool) {
  const defaults = queueDefaults(cfg);
  const dlq: QueueOptions = {
    retryLimit: 0,
    retryDelay: 0,
    retryBackoff: false,
    deleteAfterSeconds: cfg.queue.deleteAfterSeconds,
    retentionSeconds: cfg.queue.retentionSeconds,
  };
  await Promise.all(AGENT_DEAD_LETTER_QUEUES.map((name) => boss.createQueue(name, dlq)));
  await Promise.all(
    AGENT_DEAD_LETTER_QUEUES.map(async (name) => {
      const queue = await boss.getQueue(name);
      if (queue == null) return;
      const diff = queueOptionDiff(queue, dlq);
      if (diff != null) await boss.updateQueue(name, diff);
    }),
  );

  const workQueues = [
    { name: ACK_QUEUE, deadLetter: ACK_DEAD_LETTER_QUEUE },
    { name: REVIEW_QUEUE, deadLetter: REVIEW_DEAD_LETTER_QUEUE },
    { name: ASK_QUEUE, deadLetter: ASK_DEAD_LETTER_QUEUE },
    { name: DESCRIPTION_QUEUE, deadLetter: DESCRIPTION_DEAD_LETTER_QUEUE },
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
    workQueues.map(async ({ name, deadLetter }) => {
      const queue = await boss.getQueue(name);
      if (leased.has(name) && queue?.policy !== "standard") {
        logError("agent_queue_policy_mismatch", { queue: name, policy: queue?.policy });
      }
      if (queue == null) return;
      const diff = queueOptionDiff(queue, { ...defaults, deadLetter, notify: true });
      if (diff != null) await boss.updateQueue(name, diff);
    }),
  );

  await retireLeftoverCiRefreshQueues(boss);
  await retireCodeIndexBuildQueue(boss);
  await ensureJobNameSingletonKeyIndex(pool);
}

async function listDirectPartitions(
  client: Pool | PoolClient,
  parentTableOid: string,
): Promise<readonly DirectPartitionRow[]> {
  const res = await client.query<DirectPartitionRow>(
    `SELECT c.oid::text AS oid, n.nspname AS schema_name, c.relname AS rel_name, c.relkind::text AS relkind
       FROM pg_inherits inh
       JOIN pg_class c ON c.oid = inh.inhrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE inh.inhparent = $1::oid
      ORDER BY n.nspname, c.relname`,
    [parentTableOid],
  );
  return res.rows;
}

async function listAttachedChildIndexes(
  client: Pool | PoolClient,
  parentIndexOid: string,
): Promise<readonly AttachedChildIndexRow[]> {
  const res = await client.query<AttachedChildIndexRow>(
    `SELECT c.oid::text AS index_oid, i.indrelid::text AS table_oid,
            i.indisvalid AS is_valid, i.indisready AS is_ready, i.indislive AS is_live
       FROM pg_inherits inh
       JOIN pg_class c ON c.oid = inh.inhrelid
       JOIN pg_index i ON i.indexrelid = c.oid
      WHERE inh.inhparent = $1::oid`,
    [parentIndexOid],
  );
  return res.rows;
}

async function isPartitionedIndexCompletelyValid(
  client: Pool | PoolClient,
  tableOid: string,
  parent: InspectedRelation,
): Promise<boolean> {
  if (
    !doesIndexMatchDescriptor(parent, tableOid, JOB_SINGLETON_INDEX_SPEC, {
      allowPartitionedParent: true,
    })
  ) {
    return false;
  }
  if (!parent.isValid || !parent.isReady || !parent.isLive) {
    return false;
  }
  const partitions = await listDirectPartitions(client, tableOid);
  if (partitions.some((part) => part.relkind !== "r")) {
    return false;
  }
  const attached = await listAttachedChildIndexes(client, parent.relOid);
  const validAttachedTables = new Set(
    attached
      .filter((row) => row.is_valid && row.is_ready && row.is_live)
      .map((row) => row.table_oid),
  );
  return partitions.every((part) => validAttachedTables.has(part.oid));
}

async function runWithMetadataLockRetry<T>(
  client: PoolClient,
  session: PinnedSession,
  operation: () => Promise<T>,
  options?: {
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly onRetry?: (attempt: number, delayMs: number) => void;
  },
): Promise<T> {
  const maxRetries = options?.maxRetries ?? POSTGRES_METADATA_LOCK_RETRIES;
  const baseDelayMs = options?.baseDelayMs ?? POSTGRES_METADATA_LOCK_RETRY_BASE_DELAY_MS;
  const sleep = options?.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withSessionTimeouts(
        client,
        session,
        { lockTimeoutMs: POSTGRES_METADATA_LOCK_TIMEOUT_MS },
        operation,
      );
    } catch (error) {
      if (errorCode(error) === "55P03" && !session.isPoisoned() && attempt < maxRetries) {
        const delayMs = baseDelayMs * 2 ** attempt;
        options?.onRetry?.(attempt + 1, delayMs);
        await sleep(delayMs);
        continue;
      }
      throw error;
    }
  }
}

function makeConcurrentIndexDescriptor(
  tableSchema: string,
  tableName: string,
  indexName: string,
): CreateConcurrentIndexDescriptor {
  return {
    kind: "create_index",
    unique: JOB_SINGLETON_INDEX_SPEC.unique,
    indexName,
    tableSchema,
    tableName,
    method: JOB_SINGLETON_INDEX_SPEC.method,
    columns: JOB_SINGLETON_INDEX_SPEC.columns,
    predicate: JOB_SINGLETON_INDEX_SPEC.predicate,
    sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(indexName)} ON ${quoteQualifiedIdent(tableSchema, tableName)} (name, singleton_key) WHERE singleton_key IS NOT NULL`,
    line: 1,
  };
}

async function reconcilePartitionedJobIndex(
  client: PoolClient,
  session: PinnedSession,
  tableOid: string,
  options?: EnsureJobIndexOptions,
): Promise<void> {
  let parent = await inspectNamedRelation(client, PG_BOSS_SCHEMA, PG_BOSS_JOB_INDEX_NAME);

  if (parent === null) {
    try {
      await runWithMetadataLockRetry(
        client,
        session,
        async () => {
          await client.query(PG_BOSS_PARENT_INDEX_SQL);
        },
        {
          maxRetries: options?.metadataLockRetries,
          baseDelayMs: options?.metadataLockRetryBaseDelayMs,
          sleep: options?.sleep,
          onRetry: (attempt, delayMs) => {
            logWarn("pg_boss_index_metadata_lock_retry", {
              phase: "create_parent_on_only",
              attempt,
              delayMs,
            });
          },
        },
      );
    } catch (error) {
      if (errorCode(error) !== "42P07") {
        throw error;
      }
    }
    parent = await inspectNamedRelation(client, PG_BOSS_SCHEMA, PG_BOSS_JOB_INDEX_NAME);
  }

  if (
    parent === null ||
    !doesIndexMatchDescriptor(parent, tableOid, JOB_SINGLETON_INDEX_SPEC, {
      allowPartitionedParent: true,
    })
  ) {
    throw new AppError({
      domain: "db",
      kind: "index_definition_mismatch",
      message: `Existing relation ${PG_BOSS_SCHEMA}.${PG_BOSS_JOB_INDEX_NAME} does not match expected partitioned pg-boss index`,
      context: {
        schema: PG_BOSS_SCHEMA,
        indexName: PG_BOSS_JOB_INDEX_NAME,
        exists: parent !== null,
        relkind: parent?.relkind,
      },
    });
  }

  for (let pass = 0; pass < MAX_PARTITION_RECONCILE_PASSES; pass += 1) {
    const partitions = await listDirectPartitions(client, tableOid);
    for (const part of partitions) {
      if (part.relkind !== "r") {
        throw new AppError({
          domain: "db",
          kind: "unsupported_partition_layout",
          message: `Unsupported pg-boss partition relkind "${part.relkind}" on ${part.schema_name}.${part.rel_name}`,
          context: {
            schema: part.schema_name,
            partition: part.rel_name,
            relkind: part.relkind,
          },
        });
      }
    }

    const attached = await listAttachedChildIndexes(client, parent.relOid);
    const attachedByTable = new Map<string, AttachedChildIndexRow>();
    for (const row of attached) {
      if (!row.is_valid || !row.is_ready || !row.is_live) {
        throw new AppError({
          domain: "db",
          kind: "index_recovery_unsafe",
          message: `Attached child index ${row.index_oid} under ${PG_BOSS_SCHEMA}.${PG_BOSS_JOB_INDEX_NAME} is invalid`,
          context: {
            parentIndex: `${PG_BOSS_SCHEMA}.${PG_BOSS_JOB_INDEX_NAME}`,
            childIndexOid: row.index_oid,
            tableOid: row.table_oid,
          },
        });
      }
      attachedByTable.set(row.table_oid, row);
    }

    const missing = partitions.filter((part) => !attachedByTable.has(part.oid));
    if (missing.length === 0) {
      break;
    }

    for (const part of missing) {
      const preferredName = deterministicPgBossChildIndexName(part.schema_name, part.rel_name);
      const existingIndexes = await inspectTableIndexes(client, part.oid);
      const validUnattached = existingIndexes.filter(
        (idx) =>
          !idx.isAttachedPartition &&
          idx.isValid &&
          idx.isReady &&
          idx.isLive &&
          doesIndexMatchDescriptor(idx, part.oid, JOB_SINGLETON_INDEX_SPEC),
      );

      let childSchema: string;
      let childIndexName: string;
      const preferredExisting = validUnattached.find((idx) => idx.relName === preferredName);
      const reusable = preferredExisting ?? validUnattached[0];

      if (reusable !== undefined) {
        childSchema = reusable.schemaName;
        childIndexName = reusable.relName;
      } else {
        const created = await ensureConcurrentIndex(
          client,
          session,
          makeConcurrentIndexDescriptor(part.schema_name, part.rel_name, preferredName),
        );
        childSchema = created.schemaName;
        childIndexName = created.indexName;
      }

      const attachSql = `ALTER INDEX ${quoteQualifiedIdent(parent.schemaName, parent.relName)} ATTACH PARTITION ${quoteQualifiedIdent(childSchema, childIndexName)}`;
      try {
        await runWithMetadataLockRetry(
          client,
          session,
          async () => {
            await client.query(attachSql);
          },
          {
            maxRetries: options?.metadataLockRetries,
            baseDelayMs: options?.metadataLockRetryBaseDelayMs,
            sleep: options?.sleep,
            onRetry: (attempt, delayMs) => {
              logWarn("pg_boss_index_metadata_lock_retry", {
                phase: "attach_partition",
                partition: `${part.schema_name}.${part.rel_name}`,
                childIndex: `${childSchema}.${childIndexName}`,
                attempt,
                delayMs,
              });
            },
          },
        );
      } catch (attachError) {
        const code = errorCode(attachError);
        if (code === "42P01") {
          continue;
        }
        const recheckedAttached = await listAttachedChildIndexes(client, parent.relOid);
        if (
          recheckedAttached.some(
            (row) => row.table_oid === part.oid && row.is_valid && row.is_ready && row.is_live,
          )
        ) {
          continue;
        }
        throw new AppError({
          domain: "db",
          kind: "partition_index_attach_failed",
          message: `Failed to attach index ${childSchema}.${childIndexName} to ${parent.schemaName}.${parent.relName}`,
          context: {
            parentIndex: `${parent.schemaName}.${parent.relName}`,
            childIndex: `${childSchema}.${childIndexName}`,
            partition: `${part.schema_name}.${part.rel_name}`,
            sqlstate: code,
          },
          cause: attachError,
        });
      }
    }
  }

  const verifiedParent = await inspectNamedRelation(client, PG_BOSS_SCHEMA, PG_BOSS_JOB_INDEX_NAME);
  if (
    verifiedParent === null ||
    !(await isPartitionedIndexCompletelyValid(client, tableOid, verifiedParent))
  ) {
    throw new AppError({
      domain: "db",
      kind: "index_postcondition_failed",
      message: `Partitioned index ${PG_BOSS_SCHEMA}.${PG_BOSS_JOB_INDEX_NAME} is not completely valid after reconciliation`,
      context: {
        schema: PG_BOSS_SCHEMA,
        indexName: PG_BOSS_JOB_INDEX_NAME,
        exists: verifiedParent !== null,
        isValid: verifiedParent?.isValid,
        isReady: verifiedParent?.isReady,
        isLive: verifiedParent?.isLive,
      },
    });
  }
}

export async function ensureJobNameSingletonKeyIndex(
  pool: Pool,
  options?: EnsureJobIndexOptions,
): Promise<void> {
  const fastTable = await inspectTargetTable(pool, PG_BOSS_SCHEMA, PG_BOSS_JOB_TABLE);
  if (fastTable !== null) {
    const fastIndex = await inspectNamedRelation(pool, PG_BOSS_SCHEMA, PG_BOSS_JOB_INDEX_NAME);
    if (fastIndex !== null) {
      if (
        fastTable.relkind === "r" &&
        doesIndexMatchDescriptor(fastIndex, fastTable.tableOid, JOB_SINGLETON_INDEX_SPEC) &&
        fastIndex.isValid &&
        fastIndex.isReady &&
        fastIndex.isLive
      ) {
        return;
      }
      if (
        fastTable.relkind === "p" &&
        (await isPartitionedIndexCompletelyValid(pool, fastTable.tableOid, fastIndex))
      ) {
        return;
      }
    }
  }

  await withAdvisoryLock(
    pool,
    {
      lockKey: PG_BOSS_INDEX_ADVISORY_LOCK_KEY,
      ...options?.advisoryLock,
      onLockWait: (info) => {
        options?.advisoryLock?.onLockWait?.(info);
        if (info.attempt === 1 || info.attempt % 5 === 0) {
          logInfo("pg_boss_index_lock_waiting", info);
        }
      },
    },
    async (client, session) => {
      const table = await inspectTargetTable(client, PG_BOSS_SCHEMA, PG_BOSS_JOB_TABLE);
      if (table === null) {
        throw new AppError({
          domain: "db",
          kind: "index_postcondition_failed",
          message: `Target table ${PG_BOSS_SCHEMA}.${PG_BOSS_JOB_TABLE} does not exist`,
          context: { schema: PG_BOSS_SCHEMA, table: PG_BOSS_JOB_TABLE },
        });
      }

      if (table.relkind === "r") {
        await ensureConcurrentIndex(
          client,
          session,
          makeConcurrentIndexDescriptor(PG_BOSS_SCHEMA, PG_BOSS_JOB_TABLE, PG_BOSS_JOB_INDEX_NAME),
        );
        return;
      }

      if (table.relkind === "p") {
        await reconcilePartitionedJobIndex(client, session, table.tableOid, options);
        return;
      }

      throw new AppError({
        domain: "db",
        kind: "unsupported_partition_layout",
        message: `Unsupported relkind "${table.relkind}" for ${PG_BOSS_SCHEMA}.${PG_BOSS_JOB_TABLE}`,
        context: {
          schema: table.schemaName,
          table: table.tableName,
          relkind: table.relkind,
        },
      });
    },
  );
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

export async function drainBoss(boss: PgBoss, drainTimeoutMs: number) {
  await boss.stop({ close: false, graceful: true, timeout: drainTimeoutMs });
}

export async function stopBoss(boss: PgBoss, drainTimeoutMs: number) {
  await boss.stop({ close: true, graceful: true, timeout: drainTimeoutMs });
}
