import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { getConstructionPlans } from "pg-boss";
import { afterAll } from "vitest";

const migrations = new URL("../migrations/", import.meta.url);
let postgres: Promise<PGlite> | undefined;

type OraclePool = {
  query: <Row extends QueryResultRow>(
    sql: string,
    args?: unknown[],
  ) => Promise<{ rows: Row[]; rowCount: number }>;
  options: { max: number };
  connect: () => Promise<PoolClient>;
};

async function startDatabase() {
  const engine = new PGlite();
  try {
    const names = (await readdir(migrations)).filter((name) => name.endsWith(".sql")).toSorted();
    for (const name of names) await engine.exec(await readFile(new URL(name, migrations), "utf8"));
    await engine.exec(getConstructionPlans());
    return engine;
  } catch (error) {
    await engine.close();
    throw error;
  }
}

afterAll(async () => {
  if (postgres) await (await postgres).close();
});

export async function inOracleDatabase<T>(run: (db: Pool) => Promise<T>) {
  const engine = await (postgres ??= startDatabase());
  async function query<Row extends QueryResultRow>(sql: string, args?: unknown[]) {
    const result = await engine.query<Row>(sql, args);
    return { ...result, rowCount: result.affectedRows || result.rows.length };
  }
  const db = {
    query,
    options: { max: 1 },
    connect: async () => {
      let inTransaction = false;
      const client: PoolClient = {
        async query<Row extends QueryResultRow>(sql: string, args?: unknown[]) {
          switch (sql) {
            case "SET TRANSACTION ISOLATION LEVEL READ COMMITTED":
              return query<Row>("SHOW transaction_isolation");
            case "BEGIN":
              inTransaction = true;
              return query<Row>("SAVEPOINT oracle_transaction");
            case "COMMIT":
              inTransaction = false;
              return query<Row>("RELEASE SAVEPOINT oracle_transaction");
            case "ROLLBACK":
              if (!inTransaction) return query<Row>("SELECT 1 WHERE false");
              await query("ROLLBACK TO SAVEPOINT oracle_transaction");
              inTransaction = false;
              return query<Row>("RELEASE SAVEPOINT oracle_transaction");
            default:
              return query<Row>(sql, args);
          }
        },
        release() {},
      } as PoolClient;
      return client;
    },
  } satisfies OraclePool;

  await engine.exec("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    return await run(db as unknown as Pool);
  } finally {
    await engine.exec("ROLLBACK");
  }
}
