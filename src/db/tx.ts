import type { Pool, PoolClient } from "pg";
import { AppError, errorCode, errorMessage } from "../errors/appError.ts";
import { logWarn } from "../evlog.ts";

const TX_BRAND: unique symbol = Symbol("pr-agent.pg.tx");

export type Tx = PoolClient & { readonly [TX_BRAND]: true };

export type TransactionIsolation = "read committed" | "repeatable read" | "serializable";

export type TransactionOptions = {
  readonly retryable?: boolean;
  readonly maxAttempts?: number;
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
  readonly isolation?: TransactionIsolation;
};

const RETRYABLE_PG_CODES: Readonly<Record<string, true>> = {
  "40001": true,
  "40P01": true,
};
const DEFAULT_MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 25;
const RETRY_MAX_DELAY_MS = 250;
const SAVEPOINT_NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

export function isTx(db: Pool | PoolClient | Tx): db is Tx {
  return TX_BRAND in db && db[TX_BRAND];
}

function brandTx(client: PoolClient): Tx {
  return Object.assign(client, { [TX_BRAND]: true as const });
}

function unbrandTx(client: PoolClient): void {
  if (TX_BRAND in client) {
    Reflect.deleteProperty(client, TX_BRAND);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function retryDelayMs(attempt: number): number {
  const base = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
  return Math.max(1, Math.floor(base * (0.5 + Math.random() * 0.5)));
}

const BEGIN_SQL_BY_ISOLATION: Readonly<Record<TransactionIsolation, string>> = {
  "read committed": "BEGIN ISOLATION LEVEL READ COMMITTED",
  "repeatable read": "BEGIN ISOLATION LEVEL REPEATABLE READ",
  serializable: "BEGIN ISOLATION LEVEL SERIALIZABLE",
};

function beginSql(isolation: TransactionIsolation | undefined): string {
  return isolation === undefined ? "BEGIN" : BEGIN_SQL_BY_ISOLATION[isolation];
}

function assertTimeoutMs(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AppError({
      domain: "config",
      kind: "invalid_number",
      message: `${name} must be a non-negative integer`,
      context: { name, value },
    });
  }
  return value;
}

async function runSingleTransaction<T>(
  pool: Pool,
  options: TransactionOptions,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let rollbackError: unknown;
  let tx: Tx | undefined;
  try {
    await client.query(beginSql(options.isolation));
    if (options.lockTimeoutMs !== undefined) {
      const ms = assertTimeoutMs(options.lockTimeoutMs, "lockTimeoutMs");
      await client.query("SELECT set_config('lock_timeout', $1, true)", [`${ms}ms`]);
    }
    if (options.statementTimeoutMs !== undefined) {
      const ms = assertTimeoutMs(options.statementTimeoutMs, "statementTimeoutMs");
      await client.query("SELECT set_config('statement_timeout', $1, true)", [`${ms}ms`]);
    }
    tx = brandTx(client);
    const result = await fn(tx);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rbError) {
      rollbackError = rbError;
      logWarn("postgres_rollback_failed", {
        message: errorMessage(rbError),
      });
    }
    throw error;
  } finally {
    if (tx !== undefined) unbrandTx(tx);
    client.release(rollbackError !== undefined ? true : undefined);
  }
}

export function withTransaction<T>(pool: Pool, fn: (tx: Tx) => Promise<T>): Promise<T>;
export function withTransaction<T>(
  pool: Pool,
  options: TransactionOptions,
  fn: (tx: Tx) => Promise<T>,
): Promise<T>;
export async function withTransaction<T>(
  pool: Pool,
  optionsOrFn: TransactionOptions | ((tx: Tx) => Promise<T>),
  maybeFn?: (tx: Tx) => Promise<T>,
): Promise<T> {
  const options: TransactionOptions = typeof optionsOrFn === "function" ? {} : optionsOrFn;
  const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
  if (fn === undefined) {
    throw new AppError({
      domain: "db",
      kind: "transaction_required",
      message: "withTransaction requires a callback",
    });
  }
  const maxAttempts = options.retryable
    ? Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)
    : 1;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runSingleTransaction(pool, options, fn);
    } catch (error) {
      const code = errorCode(error);
      if (
        !options.retryable ||
        code == null ||
        RETRYABLE_PG_CODES[code] !== true ||
        attempt >= maxAttempts
      ) {
        throw error;
      }
      logWarn("postgres_transaction_retry", { code, attempt, maxAttempts });
      await sleep(retryDelayMs(attempt));
    }
  }
}

export async function withSavepoint<T>(
  tx: Tx,
  name: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!SAVEPOINT_NAME_PATTERN.test(name)) {
    throw new AppError({
      domain: "db",
      kind: "invalid_savepoint_name",
      message: "Savepoint name must be a lowercase SQL identifier",
      context: { name },
    });
  }
  await tx.query(`SAVEPOINT ${name}`);
  try {
    const result = await fn(tx);
    await tx.query(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (error) {
    await tx.query(`ROLLBACK TO SAVEPOINT ${name}`);
    await tx.query(`RELEASE SAVEPOINT ${name}`);
    throw error;
  }
}
