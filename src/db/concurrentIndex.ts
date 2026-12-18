import type { Pool, PoolClient } from "pg";
import { AppError, errorCode, errorLogFields, errorMessage } from "../errors/appError.ts";
import { logInfo, logWarn } from "../evlog.ts";
import {
  POSTGRES_ADVISORY_LOCK_POLL_BASE_MS,
  POSTGRES_ADVISORY_LOCK_POLL_MAX_MS,
  POSTGRES_CONCURRENT_INDEX_STATEMENT_TIMEOUT_MS,
  POSTGRES_INDEX_CLEANUP_TIMEOUT_MS,
  POSTGRES_LOCK_TIMEOUT_MS,
  POSTGRES_METADATA_LOCK_TIMEOUT_MS,
  POSTGRES_MIGRATION_LOCK_WAIT_TIMEOUT_MS,
} from "../settings/index.ts";
import {
  areIndexPredicatesEqual,
  isValidPostgresIdentifier,
  parseDeparsedNullPredicate,
  type CreateConcurrentIndexDescriptor,
  type DropConcurrentIndexDescriptor,
} from "./migrationSql.ts";

export type PinnedSession = {
  readonly markPoisoned: () => void;
  readonly isPoisoned: () => boolean;
};

export type AdvisoryLockOptions = {
  readonly lockKey: number;
  readonly waitTimeoutMs?: number;
  readonly pollBaseMs?: number;
  readonly pollMaxMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onLockWait?: (info: {
    readonly lockKey: number;
    readonly attempt: number;
    readonly elapsedMs: number;
  }) => void;
};

export type TargetTableInfo = {
  readonly tableOid: string;
  readonly schemaName: string;
  readonly tableName: string;
  readonly relkind: string;
};

export type IndexKeyColumnCatalog = {
  readonly pos: number;
  readonly attnum: number;
  readonly attname: string | null;
  readonly indoption: number;
  readonly isDefaultOpclass: boolean;
  readonly hasNonDefaultCollation: boolean;
};

export type InspectedRelation = {
  readonly relOid: string;
  readonly schemaName: string;
  readonly relName: string;
  readonly relkind: string;
  readonly tableOid: string | null;
  readonly tableSchema: string | null;
  readonly tableName: string | null;
  readonly accessMethod: string | null;
  readonly isUnique: boolean;
  readonly isValid: boolean;
  readonly isReady: boolean;
  readonly isLive: boolean;
  readonly isPrimary: boolean;
  readonly nullsNotDistinct: boolean;
  readonly totalAtts: number;
  readonly keyAtts: number;
  readonly hasExpressions: boolean;
  readonly predicateExpr: string | null;
  readonly keyColumns: readonly IndexKeyColumnCatalog[];
  readonly hasConstraint: boolean;
  readonly isAttachedPartition: boolean;
  readonly hasAttachedChildren: boolean;
};

export type ConcurrentIndexLogContext = {
  readonly migration?: string;
  readonly statementOrdinal?: number;
};

export type EnsureConcurrentIndexResult =
  | {
      readonly action: "reused";
      readonly oid: string;
      readonly schemaName: string;
      readonly indexName: string;
    }
  | {
      readonly action: "created";
      readonly oid: string;
      readonly schemaName: string;
      readonly indexName: string;
    }
  | {
      readonly action: "rebuilt";
      readonly oid: string;
      readonly schemaName: string;
      readonly indexName: string;
    };

export type DropConcurrentIndexResult =
  | { readonly action: "absent" }
  | {
      readonly action: "dropped";
      readonly oid: string;
      readonly schemaName: string;
      readonly indexName: string;
    };

const CONFLICTING_INDEX_LOCK_MODES = [
  "ShareUpdateExclusiveLock",
  "ShareLock",
  "ShareRowExclusiveLock",
  "ExclusiveLock",
  "AccessExclusiveLock",
] as const;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function quoteIdent(ident: string): string {
  if (!isValidPostgresIdentifier(ident)) {
    throw new AppError({
      domain: "db",
      kind: "migration_statement_disallowed",
      message: `Invalid PostgreSQL identifier: "${ident}"`,
      context: { identifierLength: ident.length },
    });
  }
  return `"${ident.replaceAll('"', '""')}"`;
}

export function quoteQualifiedIdent(schema: string, name: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

function formatPgTimeoutMs(ms: number): string {
  if (ms === 0) return "0";
  return `${ms}ms`;
}

export function isFatalConnectionError(error: unknown): boolean {
  const code = errorCode(error);
  if (code !== undefined) {
    if (
      code.startsWith("08") ||
      code === "57P01" ||
      code === "57P02" ||
      code === "57P03" ||
      code === "ECONNRESET" ||
      code === "ECONNREFUSED" ||
      code === "EPIPE" ||
      code === "ETIMEDOUT"
    ) {
      return true;
    }
  }
  const msg = errorMessage(error).toLowerCase();
  return (
    msg.includes("connection terminated") ||
    msg.includes("client has encountered a connection error") ||
    msg.includes("socket closed")
  );
}

export async function withAdvisoryLock<T>(
  pool: Pool,
  options: AdvisoryLockOptions,
  fn: (client: PoolClient, session: PinnedSession) => Promise<T>,
): Promise<T> {
  const waitTimeoutMs = options.waitTimeoutMs ?? POSTGRES_MIGRATION_LOCK_WAIT_TIMEOUT_MS;
  const pollBaseMs = options.pollBaseMs ?? POSTGRES_ADVISORY_LOCK_POLL_BASE_MS;
  const pollMaxMs = options.pollMaxMs ?? POSTGRES_ADVISORY_LOCK_POLL_MAX_MS;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? defaultSleep;
  const start = now();
  const deadline = start + waitTimeoutMs;

  let retainedClient: PoolClient | undefined;
  let attempt = 0;

  while (retainedClient === undefined) {
    if (now() >= deadline) {
      throw new AppError({
        domain: "db",
        kind: "advisory_lock_timeout",
        message: `Timed out waiting for PostgreSQL advisory lock ${options.lockKey}`,
        context: {
          lockKey: options.lockKey,
          waitTimeoutMs,
          elapsedMs: Math.round(now() - start),
          attempts: attempt,
        },
      });
    }

    let probeClient: PoolClient | undefined;
    let acquired = false;
    let uncertain = true;
    try {
      probeClient = await pool.connect();
      if (now() >= deadline) {
        uncertain = false;
        throw new AppError({
          domain: "db",
          kind: "advisory_lock_timeout",
          message: `Timed out waiting for PostgreSQL advisory lock ${options.lockKey}`,
          context: {
            lockKey: options.lockKey,
            waitTimeoutMs,
            elapsedMs: Math.round(now() - start),
            attempts: attempt + 1,
          },
        });
      }

      const result = await probeClient.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock($1) AS locked",
        [options.lockKey],
      );
      uncertain = false;
      acquired = result.rows[0]?.locked === true;

      if (acquired && now() >= deadline) {
        let lateDestroy = false;
        try {
          const unlockRes = await probeClient.query<{ unlocked: boolean }>(
            "SELECT pg_advisory_unlock($1) AS unlocked",
            [options.lockKey],
          );
          if (unlockRes.rows[0]?.unlocked !== true) lateDestroy = true;
        } catch (unlockErr) {
          lateDestroy = true;
          logWarn("postgres_session_cleanup_failed", {
            phase: "late_advisory_unlock",
            lockKey: options.lockKey,
            message: errorMessage(unlockErr),
            ...errorLogFields(unlockErr),
          });
        } finally {
          acquired = false;
          probeClient.release(lateDestroy ? true : undefined);
          probeClient = undefined;
        }
        throw new AppError({
          domain: "db",
          kind: "advisory_lock_timeout",
          message: `Timed out waiting for PostgreSQL advisory lock ${options.lockKey}`,
          context: {
            lockKey: options.lockKey,
            waitTimeoutMs,
            elapsedMs: Math.round(now() - start),
            attempts: attempt + 1,
          },
        });
      }

      if (acquired) {
        retainedClient = probeClient;
        break;
      }
    } catch (error) {
      if (probeClient !== undefined) {
        try {
          probeClient.release(uncertain || isFatalConnectionError(error) ? true : undefined);
        } catch (releaseErr) {
          logWarn("postgres_session_cleanup_failed", {
            phase: "probe_client_release",
            lockKey: options.lockKey,
            message: errorMessage(releaseErr),
            ...errorLogFields(releaseErr),
          });
        }
        probeClient = undefined;
      }
      throw error;
    }

    probeClient.release();
    probeClient = undefined;

    attempt += 1;
    const elapsedMs = Math.round(now() - start);
    options.onLockWait?.({ lockKey: options.lockKey, attempt, elapsedMs });

    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new AppError({
        domain: "db",
        kind: "advisory_lock_timeout",
        message: `Timed out waiting for PostgreSQL advisory lock ${options.lockKey}`,
        context: {
          lockKey: options.lockKey,
          waitTimeoutMs,
          elapsedMs,
          attempts: attempt,
        },
      });
    }
    const backoff = Math.min(pollBaseMs * 2 ** (attempt - 1), pollMaxMs);
    await sleep(Math.min(backoff, remaining));
  }

  const sessionState = { poisoned: false };
  const session: PinnedSession = {
    markPoisoned: () => {
      sessionState.poisoned = true;
    },
    isPoisoned: () => sessionState.poisoned,
  };

  let primaryFailure: { readonly error: unknown } | undefined;
  let value: T | undefined;
  let destroy = false;

  try {
    value = await fn(retainedClient, session);
  } catch (error) {
    primaryFailure = { error };
    if (isFatalConnectionError(error)) {
      destroy = true;
    }
  } finally {
    if (!destroy && !sessionState.poisoned) {
      try {
        const unlockResult = await retainedClient.query<{ unlocked: boolean }>(
          "SELECT pg_advisory_unlock($1) AS unlocked",
          [options.lockKey],
        );
        if (unlockResult.rows[0]?.unlocked !== true) {
          destroy = true;
          const unlockErr = new AppError({
            domain: "db",
            kind: "advisory_unlock_failed",
            message: `PostgreSQL advisory lock ${options.lockKey} was not held during unlock`,
            context: { lockKey: options.lockKey },
          });
          if (primaryFailure !== undefined) {
            logWarn("postgres_session_cleanup_failed", {
              phase: "advisory_unlock",
              lockKey: options.lockKey,
              ...errorLogFields(unlockErr),
            });
          } else {
            primaryFailure = { error: unlockErr };
          }
        }
      } catch (unlockError) {
        destroy = true;
        const wrapped = new AppError({
          domain: "db",
          kind: "advisory_unlock_failed",
          message: `Failed to release PostgreSQL advisory lock ${options.lockKey}`,
          context: { lockKey: options.lockKey },
          cause: unlockError,
        });
        if (primaryFailure !== undefined) {
          logWarn("postgres_session_cleanup_failed", {
            phase: "advisory_unlock",
            lockKey: options.lockKey,
            message: errorMessage(unlockError),
            ...errorLogFields(wrapped),
          });
        } else {
          primaryFailure = { error: wrapped };
        }
      }
    } else {
      destroy = true;
    }

    try {
      retainedClient.release(destroy || sessionState.poisoned ? true : undefined);
    } catch (releaseError) {
      if (primaryFailure !== undefined) {
        logWarn("postgres_session_cleanup_failed", {
          phase: "client_release",
          lockKey: options.lockKey,
          message: errorMessage(releaseError),
          ...errorLogFields(releaseError),
        });
      } else {
        primaryFailure = { error: releaseError };
      }
    }
  }

  if (primaryFailure !== undefined) {
    throw primaryFailure.error;
  }
  return value as T;
}

export async function withSessionTimeouts<T>(
  client: PoolClient,
  session: PinnedSession,
  timeouts: {
    readonly statementTimeoutMs?: number;
    readonly lockTimeoutMs?: number;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const previous = await client.query<{
    statement_timeout: string;
    lock_timeout: string;
  }>(
    "SELECT current_setting('statement_timeout') AS statement_timeout, current_setting('lock_timeout') AS lock_timeout",
  );
  const prevStatement = previous.rows[0]?.statement_timeout;
  const prevLock = previous.rows[0]?.lock_timeout;
  if (prevStatement === undefined || prevLock === undefined) {
    session.markPoisoned();
    throw new AppError({
      domain: "db",
      kind: "index_postcondition_failed",
      message: "Could not read current PostgreSQL session timeout settings",
    });
  }

  const nextStatement =
    timeouts.statementTimeoutMs !== undefined
      ? formatPgTimeoutMs(timeouts.statementTimeoutMs)
      : prevStatement;
  const nextLock =
    timeouts.lockTimeoutMs !== undefined ? formatPgTimeoutMs(timeouts.lockTimeoutMs) : prevLock;

  let settingsModified = false;
  let primaryFailure: { readonly error: unknown } | undefined;
  let result: T | undefined;

  try {
    await client.query(
      "SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $2, false)",
      [nextStatement, nextLock],
    );
    settingsModified = true;
    result = await fn();
  } catch (error) {
    primaryFailure = { error };
    if (!settingsModified) {
      session.markPoisoned();
    }
    if (isFatalConnectionError(error)) {
      session.markPoisoned();
    }
  } finally {
    if (settingsModified && !session.isPoisoned()) {
      try {
        await client.query(
          "SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $2, false)",
          [prevStatement, prevLock],
        );
      } catch (restoreError) {
        session.markPoisoned();
        if (primaryFailure !== undefined) {
          logWarn("postgres_session_cleanup_failed", {
            phase: "restore_timeouts",
            message: errorMessage(restoreError),
            sqlstate: errorCode(restoreError),
          });
        } else {
          primaryFailure = { error: restoreError };
        }
      }
    }
  }

  if (primaryFailure !== undefined) {
    throw primaryFailure.error;
  }
  return result as T;
}

type RawInspectedRelationRow = {
  rel_oid: string;
  schema_name: string;
  rel_name: string;
  relkind: string;
  table_oid: string | null;
  table_schema: string | null;
  table_name: string | null;
  access_method: string | null;
  is_unique: boolean | null;
  is_valid: boolean | null;
  is_ready: boolean | null;
  is_live: boolean | null;
  is_primary: boolean | null;
  nulls_not_distinct: boolean | null;
  total_atts: number | null;
  key_atts: number | null;
  has_expressions: boolean | null;
  predicate_expr: string | null;
  key_columns: IndexKeyColumnCatalog[] | null;
  has_constraint: boolean;
  is_attached_partition: boolean;
  has_attached_children: boolean;
};

const RELATION_INSPECT_SELECT = `
  SELECT
    c.oid::text AS rel_oid,
    n.nspname AS schema_name,
    c.relname AS rel_name,
    c.relkind::text AS relkind,
    i.indrelid::text AS table_oid,
    tn.nspname AS table_schema,
    tc.relname AS table_name,
    am.amname AS access_method,
    i.indisunique AS is_unique,
    i.indisvalid AS is_valid,
    i.indisready AS is_ready,
    i.indislive AS is_live,
    i.indisprimary AS is_primary,
    i.indnullsnotdistinct AS nulls_not_distinct,
    i.indnatts AS total_atts,
    i.indnkeyatts AS key_atts,
    (i.indexprs IS NOT NULL) AS has_expressions,
    pg_get_expr(i.indpred, i.indrelid) AS predicate_expr,
    (
      SELECT coalesce(json_agg(
        json_build_object(
          'pos', ord.pos,
          'attnum', ord.attnum,
          'attname', a.attname,
          'indoption', COALESCE(opt.indoption, 0),
          'isDefaultOpclass', COALESCE(opc.opcdefault, false),
          'hasNonDefaultCollation', COALESCE(coll.colloid <> 0 AND coll.colloid <> a.attcollation, false)
        ) ORDER BY ord.pos
      ), '[]'::json)
      FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS ord(attnum, pos)
      LEFT JOIN pg_attribute a
        ON a.attrelid = i.indrelid AND a.attnum = ord.attnum
      LEFT JOIN unnest(i.indoption::int2[]) WITH ORDINALITY AS opt(indoption, pos)
        ON opt.pos = ord.pos
      LEFT JOIN unnest(i.indclass::oid[]) WITH ORDINALITY AS cls(classoid, pos)
        ON cls.pos = ord.pos
      LEFT JOIN pg_opclass opc
        ON opc.oid = cls.classoid
      LEFT JOIN unnest(i.indcollation::oid[]) WITH ORDINALITY AS coll(colloid, pos)
        ON coll.pos = ord.pos
    ) AS key_columns,
    EXISTS (
      SELECT 1 FROM pg_constraint con WHERE con.conindid = c.oid
    ) AS has_constraint,
    EXISTS (
      SELECT 1 FROM pg_inherits inh WHERE inh.inhrelid = c.oid
    ) AS is_attached_partition,
    EXISTS (
      SELECT 1 FROM pg_inherits inh WHERE inh.inhparent = c.oid
    ) AS has_attached_children
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_index i ON i.indexrelid = c.oid
  LEFT JOIN pg_class tc ON tc.oid = i.indrelid
  LEFT JOIN pg_namespace tn ON tn.oid = tc.relnamespace
  LEFT JOIN pg_am am ON am.oid = c.relam
`;

function mapInspectedRelation(row: RawInspectedRelationRow): InspectedRelation {
  return {
    relOid: row.rel_oid,
    schemaName: row.schema_name,
    relName: row.rel_name,
    relkind: row.relkind,
    tableOid: row.table_oid,
    tableSchema: row.table_schema,
    tableName: row.table_name,
    accessMethod: row.access_method,
    isUnique: row.is_unique === true,
    isValid: row.is_valid === true,
    isReady: row.is_ready === true,
    isLive: row.is_live === true,
    isPrimary: row.is_primary === true,
    nullsNotDistinct: row.nulls_not_distinct === true,
    totalAtts: row.total_atts ?? 0,
    keyAtts: row.key_atts ?? 0,
    hasExpressions: row.has_expressions === true,
    predicateExpr: row.predicate_expr,
    keyColumns: Array.isArray(row.key_columns) ? row.key_columns : [],
    hasConstraint: row.has_constraint,
    isAttachedPartition: row.is_attached_partition,
    hasAttachedChildren: row.has_attached_children,
  };
}

export async function inspectTargetTable(
  client: Pool | PoolClient,
  schema: string | null,
  tableName: string,
): Promise<TargetTableInfo | null> {
  if (schema !== null) {
    const res = await client.query<{
      table_oid: string;
      schema_name: string;
      table_name: string;
      relkind: string;
    }>(
      `SELECT c.oid::text AS table_oid, n.nspname AS schema_name, c.relname AS table_name, c.relkind::text AS relkind
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, tableName],
    );
    const row = res.rows[0];
    if (row === undefined) return null;
    return {
      tableOid: row.table_oid,
      schemaName: row.schema_name,
      tableName: row.table_name,
      relkind: row.relkind,
    };
  }

  const res = await client.query<{
    table_oid: string;
    schema_name: string;
    table_name: string;
    relkind: string;
  }>(
    `SELECT c.oid::text AS table_oid, n.nspname AS schema_name, c.relname AS table_name, c.relkind::text AS relkind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = to_regclass($1)`,
    [quoteIdent(tableName)],
  );
  const row = res.rows[0];
  if (row === undefined) return null;
  return {
    tableOid: row.table_oid,
    schemaName: row.schema_name,
    tableName: row.table_name,
    relkind: row.relkind,
  };
}

export async function inspectNamedRelation(
  client: Pool | PoolClient,
  schema: string | null,
  relationName: string,
): Promise<InspectedRelation | null> {
  if (schema !== null) {
    const res = await client.query<RawInspectedRelationRow>(
      `${RELATION_INSPECT_SELECT} WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, relationName],
    );
    const row = res.rows[0];
    return row === undefined ? null : mapInspectedRelation(row);
  }

  const res = await client.query<RawInspectedRelationRow>(
    `${RELATION_INSPECT_SELECT} WHERE c.oid = to_regclass($1)`,
    [quoteIdent(relationName)],
  );
  const row = res.rows[0];
  return row === undefined ? null : mapInspectedRelation(row);
}

export async function inspectRelationByOid(
  client: Pool | PoolClient,
  oid: string,
): Promise<InspectedRelation | null> {
  const res = await client.query<RawInspectedRelationRow>(
    `${RELATION_INSPECT_SELECT} WHERE c.oid = $1::oid`,
    [oid],
  );
  const row = res.rows[0];
  return row === undefined ? null : mapInspectedRelation(row);
}

export async function inspectTableIndexes(
  client: Pool | PoolClient,
  tableOid: string,
): Promise<readonly InspectedRelation[]> {
  const res = await client.query<RawInspectedRelationRow>(
    `${RELATION_INSPECT_SELECT} WHERE i.indrelid = $1::oid ORDER BY n.nspname, c.relname`,
    [tableOid],
  );
  return res.rows.map(mapInspectedRelation);
}

export function doesIndexMatchDescriptor(
  inspected: InspectedRelation,
  expectedTableOid: string,
  descriptor: Pick<CreateConcurrentIndexDescriptor, "unique" | "method" | "columns" | "predicate">,
  options?: { readonly allowPartitionedParent?: boolean },
): boolean {
  const allowedRelkind =
    options?.allowPartitionedParent === true
      ? inspected.relkind === "I"
      : inspected.relkind === "i";
  if (!allowedRelkind) return false;
  if (inspected.tableOid !== expectedTableOid) return false;
  if (inspected.accessMethod !== descriptor.method) return false;
  if (inspected.isUnique !== descriptor.unique) return false;
  if (inspected.nullsNotDistinct) return false;
  if (inspected.hasExpressions) return false;
  if (inspected.totalAtts !== descriptor.columns.length) return false;
  if (inspected.keyAtts !== descriptor.columns.length) return false;
  if (inspected.keyColumns.length !== descriptor.columns.length) return false;

  for (let i = 0; i < descriptor.columns.length; i += 1) {
    const expectedCol = descriptor.columns[i];
    const actualCol = inspected.keyColumns[i];
    if (expectedCol === undefined || actualCol === undefined) return false;
    if (actualCol.attnum <= 0) return false;
    if (actualCol.attname !== expectedCol.column) return false;
    if (!actualCol.isDefaultOpclass) return false;
    if (actualCol.hasNonDefaultCollation) return false;
    const actualDir = (actualCol.indoption & 1) !== 0 ? "desc" : "asc";
    const actualNulls = (actualCol.indoption & 2) !== 0 ? "first" : "last";
    if (actualDir !== expectedCol.direction) return false;
    if (actualNulls !== expectedCol.nulls) return false;
  }

  if (descriptor.predicate === null) {
    return inspected.predicateExpr === null;
  }
  if (inspected.predicateExpr === null) return false;
  const parsedPred = parseDeparsedNullPredicate(inspected.predicateExpr);
  if (parsedPred === null) return false;
  return areIndexPredicatesEqual(parsedPred, descriptor.predicate);
}

export async function assertSafeToDropIndex(
  client: PoolClient,
  tableOid: string,
  indexOid: string,
  context: { readonly schemaName: string; readonly indexName: string },
): Promise<void> {
  let progressRestricted = false;
  try {
    const progressRes = await client.query<{
      pid: number;
      relid: string | null;
      index_relid: string | null;
      command: string | null;
      phase: string | null;
    }>(
      `SELECT pid, relid::text AS relid, index_relid::text AS index_relid, command, phase
         FROM pg_stat_progress_create_index
        WHERE datid = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND pid <> pg_backend_pid()`,
    );
    for (const row of progressRes.rows) {
      if (row.index_relid === indexOid || row.relid === tableOid) {
        throw new AppError({
          domain: "db",
          kind: "index_build_in_progress",
          message: `Active index operation detected for ${context.schemaName}.${context.indexName}`,
          context: {
            schema: context.schemaName,
            indexName: context.indexName,
            pid: row.pid,
            command: row.command,
            phase: row.phase,
          },
        });
      }
      if (
        row.relid === null ||
        row.index_relid === null ||
        row.command === null ||
        row.command === "<insufficient privilege>"
      ) {
        progressRestricted = true;
      }
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (errorCode(error) === "42501") {
      progressRestricted = true;
    } else {
      throw new AppError({
        domain: "db",
        kind: "index_recovery_unsafe",
        message: `Cannot inspect index progress before removing ${context.schemaName}.${context.indexName}`,
        context: { schema: context.schemaName, indexName: context.indexName },
        cause: error,
      });
    }
  }

  let lockRows: Array<{
    pid: number;
    mode: string;
    granted: boolean;
    relation: string;
    activity_state: string | null;
    activity_query: string | null;
  }>;
  try {
    const lockRes = await client.query<{
      pid: number;
      mode: string;
      granted: boolean;
      relation: string;
      activity_state: string | null;
      activity_query: string | null;
    }>(
      `SELECT l.pid, l.mode, l.granted, l.relation::text AS relation,
              a.state AS activity_state, a.query AS activity_query
         FROM pg_locks l
         LEFT JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.pid <> pg_backend_pid()
          AND l.relation IN ($1::oid, $2::oid)
          AND l.mode = ANY($3::text[])`,
      [tableOid, indexOid, [...CONFLICTING_INDEX_LOCK_MODES]],
    );
    lockRows = lockRes.rows;
  } catch (error) {
    throw new AppError({
      domain: "db",
      kind: "index_recovery_unsafe",
      message: `Cannot inspect relation locks before removing ${context.schemaName}.${context.indexName}`,
      context: { schema: context.schemaName, indexName: context.indexName },
      cause: error,
    });
  }

  if (lockRows.length > 0) {
    const restricted =
      progressRestricted ||
      lockRows.some(
        (row) =>
          row.activity_query === null ||
          row.activity_query === "<insufficient privilege>" ||
          row.activity_state === null,
      );
    throw new AppError({
      domain: "db",
      kind: restricted ? "index_recovery_unsafe" : "index_build_in_progress",
      message: restricted
        ? `Conflicting relation lock with restricted visibility prevents automatic removal of ${context.schemaName}.${context.indexName}`
        : `Conflicting relation lock held on ${context.schemaName}.${context.indexName} or its table`,
      context: {
        schema: context.schemaName,
        indexName: context.indexName,
        lockCount: lockRows.length,
        modes: [...new Set(lockRows.map((row) => row.mode))],
      },
    });
  }

  if (progressRestricted) {
    throw new AppError({
      domain: "db",
      kind: "index_recovery_unsafe",
      message: `Insufficient progress visibility to prove ${context.schemaName}.${context.indexName} is idle`,
      context: { schema: context.schemaName, indexName: context.indexName },
    });
  }
}

export async function ensureConcurrentIndex(
  client: PoolClient,
  session: PinnedSession,
  descriptor: CreateConcurrentIndexDescriptor,
  logContext?: ConcurrentIndexLogContext,
): Promise<EnsureConcurrentIndexResult> {
  const table = await inspectTargetTable(client, descriptor.tableSchema, descriptor.tableName);
  if (table === null) {
    await withSessionTimeouts(
      client,
      session,
      {
        statementTimeoutMs: POSTGRES_CONCURRENT_INDEX_STATEMENT_TIMEOUT_MS,
        lockTimeoutMs: POSTGRES_LOCK_TIMEOUT_MS,
      },
      async () => {
        await client.query(descriptor.sql);
      },
    );
    throw new AppError({
      domain: "db",
      kind: "index_postcondition_failed",
      message: `Target table ${descriptor.tableSchema ?? "default"}.${descriptor.tableName} could not be resolved`,
      context: {
        tableSchema: descriptor.tableSchema,
        tableName: descriptor.tableName,
        indexName: descriptor.indexName,
      },
    });
  }

  const existing = await inspectNamedRelation(client, table.schemaName, descriptor.indexName);
  let rebuilt = false;

  if (existing !== null) {
    if (!doesIndexMatchDescriptor(existing, table.tableOid, descriptor)) {
      throw new AppError({
        domain: "db",
        kind: "index_definition_mismatch",
        message: `Existing relation ${existing.schemaName}.${existing.relName} does not match expected index definition`,
        context: {
          schema: existing.schemaName,
          indexName: existing.relName,
          relkind: existing.relkind,
          actualTableSchema: existing.tableSchema,
          actualTableName: existing.tableName,
          expectedTableSchema: table.schemaName,
          expectedTableName: table.tableName,
        },
      });
    }

    if (existing.isValid && existing.isReady && existing.isLive) {
      if (logContext?.migration !== undefined) {
        logInfo("schema_migration_index_already_valid", {
          version: logContext.migration,
          statementOrdinal: logContext.statementOrdinal,
          schema: existing.schemaName,
          indexName: existing.relName,
        });
      }
      return {
        action: "reused",
        oid: existing.relOid,
        schemaName: existing.schemaName,
        indexName: existing.relName,
      };
    }

    if (
      existing.hasConstraint ||
      existing.isPrimary ||
      existing.isAttachedPartition ||
      existing.hasAttachedChildren
    ) {
      throw new AppError({
        domain: "db",
        kind: "index_recovery_unsafe",
        message: `Cannot automatically drop dependent or attached invalid index ${existing.schemaName}.${existing.relName}`,
        context: {
          schema: existing.schemaName,
          indexName: existing.relName,
          hasConstraint: existing.hasConstraint,
          isPrimary: existing.isPrimary,
          isAttachedPartition: existing.isAttachedPartition,
          hasAttachedChildren: existing.hasAttachedChildren,
        },
      });
    }

    await assertSafeToDropIndex(client, table.tableOid, existing.relOid, {
      schemaName: existing.schemaName,
      indexName: existing.relName,
    });

    const recheckedBeforeDrop = await inspectNamedRelation(
      client,
      existing.schemaName,
      existing.relName,
    );
    if (
      recheckedBeforeDrop === null ||
      recheckedBeforeDrop.relOid !== existing.relOid ||
      !doesIndexMatchDescriptor(recheckedBeforeDrop, table.tableOid, descriptor) ||
      recheckedBeforeDrop.hasConstraint ||
      recheckedBeforeDrop.isPrimary ||
      recheckedBeforeDrop.isAttachedPartition ||
      recheckedBeforeDrop.hasAttachedChildren
    ) {
      throw new AppError({
        domain: "db",
        kind: "index_recovery_unsafe",
        message: `Index state changed before recovery removal of ${existing.schemaName}.${existing.relName}`,
        context: { schema: existing.schemaName, indexName: existing.relName },
      });
    }

    if (recheckedBeforeDrop.isValid && recheckedBeforeDrop.isReady && recheckedBeforeDrop.isLive) {
      if (logContext?.migration !== undefined) {
        logInfo("schema_migration_index_already_valid", {
          version: logContext.migration,
          statementOrdinal: logContext.statementOrdinal,
          schema: recheckedBeforeDrop.schemaName,
          indexName: recheckedBeforeDrop.relName,
        });
      }
      return {
        action: "reused",
        oid: recheckedBeforeDrop.relOid,
        schemaName: recheckedBeforeDrop.schemaName,
        indexName: recheckedBeforeDrop.relName,
      };
    }

    if (logContext?.migration !== undefined) {
      logWarn("schema_migration_dropping_invalid_index", {
        version: logContext.migration,
        statementOrdinal: logContext.statementOrdinal,
        schema: existing.schemaName,
        indexName: existing.relName,
        isValid: existing.isValid,
        isReady: existing.isReady,
        isLive: existing.isLive,
      });
    }

    const dropSql = `DROP INDEX CONCURRENTLY IF EXISTS ${quoteQualifiedIdent(existing.schemaName, existing.relName)}`;
    await withSessionTimeouts(
      client,
      session,
      {
        statementTimeoutMs: POSTGRES_CONCURRENT_INDEX_STATEMENT_TIMEOUT_MS,
        lockTimeoutMs: POSTGRES_LOCK_TIMEOUT_MS,
      },
      async () => {
        await client.query(dropSql);
      },
    );

    const afterDrop = await inspectNamedRelation(client, existing.schemaName, existing.relName);
    if (afterDrop !== null) {
      throw new AppError({
        domain: "db",
        kind: "index_postcondition_failed",
        message: `Invalid index ${existing.schemaName}.${existing.relName} still exists after concurrent drop`,
        context: { schema: existing.schemaName, indexName: existing.relName },
      });
    }
    rebuilt = true;
  }

  try {
    await withSessionTimeouts(
      client,
      session,
      {
        statementTimeoutMs: POSTGRES_CONCURRENT_INDEX_STATEMENT_TIMEOUT_MS,
        lockTimeoutMs: POSTGRES_LOCK_TIMEOUT_MS,
      },
      async () => {
        await client.query(descriptor.sql);
      },
    );
  } catch (createError) {
    if (errorCode(createError) === "42P07" && !session.isPoisoned()) {
      const raced = await inspectNamedRelation(client, table.schemaName, descriptor.indexName);
      if (
        raced !== null &&
        doesIndexMatchDescriptor(raced, table.tableOid, descriptor) &&
        raced.isValid &&
        raced.isReady &&
        raced.isLive
      ) {
        return {
          action: "reused",
          oid: raced.relOid,
          schemaName: raced.schemaName,
          indexName: raced.relName,
        };
      }
      throw new AppError({
        domain: "db",
        kind: "index_definition_mismatch",
        message: `Conflicting relation appeared during creation of ${table.schemaName}.${descriptor.indexName}`,
        context: {
          schema: table.schemaName,
          indexName: descriptor.indexName,
          sqlstate: "42P07",
        },
        cause: createError,
      });
    }

    if (logContext?.migration !== undefined) {
      logWarn("schema_migration_concurrent_statement_failed", {
        version: logContext.migration,
        statementOrdinal: logContext.statementOrdinal,
        schema: table.schemaName,
        indexName: descriptor.indexName,
        sqlstate: errorCode(createError),
        ...errorLogFields(createError),
      });
    }

    if (!isFatalConnectionError(createError) && !session.isPoisoned()) {
      await attemptFailedIndexCleanup(client, session, table, descriptor, logContext);
    }

    throw createError;
  }

  const verified = await inspectNamedRelation(client, table.schemaName, descriptor.indexName);
  if (
    verified === null ||
    !doesIndexMatchDescriptor(verified, table.tableOid, descriptor) ||
    !verified.isValid ||
    !verified.isReady ||
    !verified.isLive
  ) {
    throw new AppError({
      domain: "db",
      kind: "index_postcondition_failed",
      message: `Postcondition failed after creating ${table.schemaName}.${descriptor.indexName}`,
      context: {
        schema: table.schemaName,
        indexName: descriptor.indexName,
        exists: verified !== null,
        isValid: verified?.isValid,
        isReady: verified?.isReady,
        isLive: verified?.isLive,
      },
    });
  }

  return {
    action: rebuilt ? "rebuilt" : "created",
    oid: verified.relOid,
    schemaName: verified.schemaName,
    indexName: verified.relName,
  };
}

async function attemptFailedIndexCleanup(
  client: PoolClient,
  session: PinnedSession,
  table: TargetTableInfo,
  descriptor: CreateConcurrentIndexDescriptor,
  logContext?: ConcurrentIndexLogContext,
): Promise<void> {
  try {
    const residue = await inspectNamedRelation(client, table.schemaName, descriptor.indexName);
    if (residue === null) return;
    if (residue.relkind !== "i") return;
    if (!doesIndexMatchDescriptor(residue, table.tableOid, descriptor)) return;
    if (residue.isValid) return;
    if (
      residue.hasConstraint ||
      residue.isPrimary ||
      residue.isAttachedPartition ||
      residue.hasAttachedChildren
    ) {
      return;
    }

    await assertSafeToDropIndex(client, table.tableOid, residue.relOid, {
      schemaName: residue.schemaName,
      indexName: residue.relName,
    });

    const cleanupDropSql = `DROP INDEX CONCURRENTLY IF EXISTS ${quoteQualifiedIdent(residue.schemaName, residue.relName)}`;
    await withSessionTimeouts(
      client,
      session,
      {
        statementTimeoutMs: POSTGRES_INDEX_CLEANUP_TIMEOUT_MS,
        lockTimeoutMs: POSTGRES_METADATA_LOCK_TIMEOUT_MS,
      },
      async () => {
        await client.query(cleanupDropSql);
      },
    );
  } catch (cleanupError) {
    logWarn("schema_migration_index_cleanup_failed", {
      version: logContext?.migration,
      statementOrdinal: logContext?.statementOrdinal,
      schema: table.schemaName,
      indexName: descriptor.indexName,
      sqlstate: errorCode(cleanupError),
      ...errorLogFields(cleanupError),
    });
  }
}

export async function dropConcurrentIndexSafely(
  client: PoolClient,
  session: PinnedSession,
  descriptor: DropConcurrentIndexDescriptor,
): Promise<DropConcurrentIndexResult> {
  const existing = await inspectNamedRelation(client, descriptor.indexSchema, descriptor.indexName);
  if (existing === null) {
    return { action: "absent" };
  }

  if (existing.relkind !== "i") {
    throw new AppError({
      domain: "db",
      kind: "index_recovery_unsafe",
      message: `Cannot concurrently drop non-standalone relation ${existing.schemaName}.${existing.relName} (relkind=${existing.relkind})`,
      context: {
        schema: existing.schemaName,
        indexName: existing.relName,
        relkind: existing.relkind,
      },
    });
  }

  if (
    existing.hasConstraint ||
    existing.isPrimary ||
    existing.isAttachedPartition ||
    existing.hasAttachedChildren ||
    existing.tableOid === null
  ) {
    throw new AppError({
      domain: "db",
      kind: "index_recovery_unsafe",
      message: `Cannot concurrently drop protected or attached index ${existing.schemaName}.${existing.relName}`,
      context: {
        schema: existing.schemaName,
        indexName: existing.relName,
        hasConstraint: existing.hasConstraint,
        isPrimary: existing.isPrimary,
        isAttachedPartition: existing.isAttachedPartition,
        hasAttachedChildren: existing.hasAttachedChildren,
      },
    });
  }

  await assertSafeToDropIndex(client, existing.tableOid, existing.relOid, {
    schemaName: existing.schemaName,
    indexName: existing.relName,
  });

  const rechecked = await inspectNamedRelation(client, existing.schemaName, existing.relName);
  if (rechecked === null) {
    return { action: "absent" };
  }
  if (
    rechecked.relOid !== existing.relOid ||
    rechecked.relkind !== "i" ||
    rechecked.hasConstraint ||
    rechecked.isPrimary ||
    rechecked.isAttachedPartition ||
    rechecked.hasAttachedChildren
  ) {
    throw new AppError({
      domain: "db",
      kind: "index_recovery_unsafe",
      message: `Index identity changed before concurrent drop of ${existing.schemaName}.${existing.relName}`,
      context: { schema: existing.schemaName, indexName: existing.relName },
    });
  }

  const dropSql = `DROP INDEX CONCURRENTLY IF EXISTS ${quoteQualifiedIdent(existing.schemaName, existing.relName)}`;
  await withSessionTimeouts(
    client,
    session,
    {
      statementTimeoutMs: POSTGRES_CONCURRENT_INDEX_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: POSTGRES_LOCK_TIMEOUT_MS,
    },
    async () => {
      await client.query(dropSql);
    },
  );

  const after = await inspectNamedRelation(client, existing.schemaName, existing.relName);
  if (after !== null) {
    throw new AppError({
      domain: "db",
      kind: "index_postcondition_failed",
      message: `Index ${existing.schemaName}.${existing.relName} still exists after concurrent drop`,
      context: { schema: existing.schemaName, indexName: existing.relName },
    });
  }

  return {
    action: "dropped",
    oid: existing.relOid,
    schemaName: existing.schemaName,
    indexName: existing.relName,
  };
}
