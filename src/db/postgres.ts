import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import type { Db } from "pg-boss";
import {
  type Config,
  HEALTH_DB_PING_STATEMENT_TIMEOUT_MS,
  HEALTH_DB_PING_TIMEOUT_MS,
  POSTGRES_CONNECTION_TIMEOUT_MS,
  POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  POSTGRES_IDLE_TIMEOUT_MS,
  POSTGRES_KEEPALIVE_INITIAL_DELAY_MS,
  POSTGRES_LOCK_TIMEOUT_MS,
  POSTGRES_POOL_MAX,
  POSTGRES_QUERY_TIMEOUT_MS,
  POSTGRES_STATEMENT_TIMEOUT_MS,
} from "../settings/index.ts";
import { logWarn } from "../evlog.ts";
import { isTx, withSavepoint, withTransaction, type TransactionOptions, type Tx } from "./tx.ts";

export { isTx, withSavepoint, withTransaction, type TransactionOptions, type Tx };

function attachPoolErrorListeners(pool: Pool): Pool {
  pool.on("error", (error) => {
    logWarn("postgres_idle_client_error", {
      code: "code" in error && typeof error.code === "string" ? error.code : undefined,
      message: error.message,
    });
  });
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
  });
  return pool;
}

export function createPgPool(cfg: Pick<Config, "runtime">, max = POSTGRES_POOL_MAX): Pool {
  const pool = new Pool({
    connectionString: cfg.runtime.databaseUrl,
    max,
    idleTimeoutMillis: POSTGRES_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: POSTGRES_CONNECTION_TIMEOUT_MS,
    statement_timeout: POSTGRES_STATEMENT_TIMEOUT_MS,
    query_timeout: POSTGRES_QUERY_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: POSTGRES_KEEPALIVE_INITIAL_DELAY_MS,
    lock_timeout: POSTGRES_LOCK_TIMEOUT_MS,
    idle_in_transaction_session_timeout: POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    application_name: `pr-agent-${cfg.runtime.role}`,
  });
  return attachPoolErrorListeners(pool);
}

export function createHealthPool(cfg: Pick<Config, "runtime">): Pool {
  const pool = new Pool({
    connectionString: cfg.runtime.databaseUrl,
    max: 1,
    idleTimeoutMillis: POSTGRES_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: HEALTH_DB_PING_TIMEOUT_MS,
    statement_timeout: HEALTH_DB_PING_STATEMENT_TIMEOUT_MS,
    query_timeout: HEALTH_DB_PING_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: POSTGRES_KEEPALIVE_INITIAL_DELAY_MS,
    lock_timeout: HEALTH_DB_PING_STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: HEALTH_DB_PING_TIMEOUT_MS,
    application_name: `pr-agent-${cfg.runtime.role}-health`,
  });
  return attachPoolErrorListeners(pool);
}

export function createMigrationPool(cfg: Pick<Config, "runtime">): Pool {
  const pool = new Pool({
    connectionString: cfg.runtime.databaseUrl,
    max: 1,
    idleTimeoutMillis: POSTGRES_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: POSTGRES_CONNECTION_TIMEOUT_MS,
    statement_timeout: POSTGRES_STATEMENT_TIMEOUT_MS,
    keepAlive: true,
    keepAliveInitialDelayMillis: POSTGRES_KEEPALIVE_INITIAL_DELAY_MS,
    lock_timeout: POSTGRES_LOCK_TIMEOUT_MS,
    idle_in_transaction_session_timeout: POSTGRES_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    application_name: `pr-agent-${cfg.runtime.role}-migrations`,
  });
  return attachPoolErrorListeners(pool);
}

export function pgBossDb(client: PoolClient): Db {
  return {
    executeSql: async (text: string, values?: unknown[]) => client.query(text, values),
  };
}

export async function inTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withTransaction(pool, fn);
}

export async function queryOne<T extends QueryResultRow>(
  client: Pool | PoolClient,
  text: string,
  values: unknown[] = [],
): Promise<T | null> {
  const result: QueryResult<T> = await client.query(text, values);
  return result.rows[0] ?? null;
}
