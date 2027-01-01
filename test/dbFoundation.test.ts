import type { Pool, PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  parsePgBigintSafe,
  parsePgCount,
  parsePgNonNegBigint,
  parsePgOptionalPositiveBigint,
  parsePgPositiveBigint,
} from "../src/db/decode.ts";
import { isTx, withSavepoint, withTransaction } from "../src/db/tx.ts";
import { createMigrationPool, createPgPool } from "../src/db/postgres.ts";
import { assertDirectOrSessionDatabaseUrl } from "../src/settings/config.ts";
import { POSTGRES_QUERY_TIMEOUT_MS } from "../src/settings/constants.ts";
import { makeTestConfig } from "./helpers/config.ts";

function makeFakePool(handler: (sql: string, values?: unknown[]) => Promise<unknown>) {
  const releaseCalls: Array<boolean | undefined> = [];
  const queries: Array<{ readonly sql: string; readonly values?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      return handler(sql, values);
    }),
    release: vi.fn((destroy?: boolean) => {
      releaseCalls.push(destroy);
    }),
  } as unknown as PoolClient;
  const pool = {
    connect: vi.fn(async () => client),
  } as unknown as Pool;
  return { pool, client, queries, releaseCalls };
}

describe("withTransaction and withSavepoint", () => {
  it("brands Tx inside callback, unbrands after commit, and applies local timeouts", async () => {
    const { pool, queries, releaseCalls } = makeFakePool(async () => ({ rows: [] }));
    let seenTx = false;
    let capturedClient: PoolClient | undefined;
    const result = await withTransaction(
      pool,
      { lockTimeoutMs: 2500, statementTimeoutMs: 5000, isolation: "serializable" },
      async (tx) => {
        seenTx = isTx(tx);
        capturedClient = tx;
        await tx.query("SELECT 1");
        return "ok";
      },
    );
    expect(result).toBe("ok");
    expect(seenTx).toBe(true);
    expect(capturedClient != null && isTx(capturedClient)).toBe(false);
    expect(queries.map((q) => q.sql)).toEqual([
      "BEGIN ISOLATION LEVEL SERIALIZABLE",
      "SELECT set_config('lock_timeout', $1, true)",
      "SELECT set_config('statement_timeout', $1, true)",
      "SELECT 1",
      "COMMIT",
    ]);
    expect(releaseCalls).toEqual([undefined]);
  });

  it("destroys client on rollback failure without masking original error", async () => {
    const original = new Error("insert failed");
    const { pool, releaseCalls } = makeFakePool(async (sql) => {
      if (sql === "INSERT") throw original;
      if (sql === "ROLLBACK") throw new Error("socket closed");
      return { rows: [] };
    });
    await expect(
      withTransaction(pool, async (tx) => {
        await tx.query("INSERT");
      }),
    ).rejects.toBe(original);
    expect(releaseCalls).toEqual([true]);
  });

  it("retries 40P01 and 40001 only when retryable is true", async () => {
    let attempts = 0;
    const { pool } = makeFakePool(async (sql) => {
      if (sql === "WORK") {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error("deadlock"), { code: attempts === 1 ? "40P01" : "40001" });
        }
      }
      return { rows: [] };
    });
    await expect(
      withTransaction(pool, { retryable: true, maxAttempts: 3 }, async (tx) => {
        await tx.query("WORK");
        return attempts;
      }),
    ).resolves.toBe(3);

    attempts = 0;
    await expect(
      withTransaction(pool, async (tx) => {
        await tx.query("WORK");
      }),
    ).rejects.toThrow("deadlock");
    expect(attempts).toBe(1);
  });

  it("recovers errors inside withSavepoint without poisoning outer transaction", async () => {
    const { pool, queries } = makeFakePool(async (sql) => {
      if (sql === "BAD") throw new Error("duplicate");
      return { rows: [] };
    });
    await withTransaction(pool, async (tx) => {
      await expect(
        withSavepoint(tx, "sp_inner", async (sp) => {
          await sp.query("BAD");
        }),
      ).rejects.toThrow("duplicate");
      await tx.query("GOOD");
    });
    expect(queries.map((q) => q.sql)).toEqual([
      "BEGIN",
      "SAVEPOINT sp_inner",
      "BAD",
      "ROLLBACK TO SAVEPOINT sp_inner",
      "RELEASE SAVEPOINT sp_inner",
      "GOOD",
      "COMMIT",
    ]);
  });

  it("rejects invalid savepoint identifiers", async () => {
    const { pool } = makeFakePool(async () => ({ rows: [] }));
    await expect(
      withTransaction(pool, async (tx) => {
        await withSavepoint(tx, "bad; DROP TABLE x", async () => undefined);
      }),
    ).rejects.toMatchObject({ domain: "db", kind: "invalid_savepoint_name" });
  });
});

describe("Postgres bigint decoding", () => {
  it("accepts safe integers and rejects values above MAX_SAFE_INTEGER", () => {
    expect(parsePgBigintSafe("9007199254740991", "id")).toBe(Number.MAX_SAFE_INTEGER);
    expect(parsePgPositiveBigint("42", "id")).toBe(42);
    expect(parsePgNonNegBigint("0", "epoch")).toBe(0);
    expect(parsePgOptionalPositiveBigint(null, "repo_id")).toBeNull();
    expect(parsePgCount("12")).toBe(12);

    expect(() => parsePgBigintSafe("9007199254740992", "id")).toThrow(/safe integer/);
    expect(() => parsePgPositiveBigint("0", "id")).toThrow(/positive/);
    expect(() => parsePgNonNegBigint("-1", "epoch")).toThrow(/non-negative/);
    expect(() => parsePgBigintSafe("12.34", "id")).toThrow(/integer string/);
  });
});

describe("assertDirectOrSessionDatabaseUrl", () => {
  it("allows direct and session-mode Postgres URLs", () => {
    expect(assertDirectOrSessionDatabaseUrl("postgres://user:pass@localhost:5432/pr_agent")).toBe(
      "postgres://user:pass@localhost:5432/pr_agent",
    );
    expect(
      assertDirectOrSessionDatabaseUrl(
        "postgresql://user:pass@db.example.com:5432/pr_agent?sslmode=require",
      ),
    ).toBe("postgresql://user:pass@db.example.com:5432/pr_agent?sslmode=require");
  });

  it.each([
    "postgres://user:pass@aws-0-us-east-1.pooler.supabase.com:6543/postgres",
    "postgres://user:pass@ep-cool-pooler.us-east-2.aws.neon.tech:5432/neondb",
    "postgres://user:pass@localhost:5432/pr_agent?pgbouncer=true",
    "postgres://user:pass@localhost:5432/pr_agent?pool_mode=transaction",
  ])("rejects transaction-mode pooler URL %s", (url) => {
    expect(() => assertDirectOrSessionDatabaseUrl(url)).toThrow(/transaction-mode/);
  });
});

describe("createMigrationPool", () => {
  it("omits client-side query_timeout so long concurrent index builds rely on session timeouts", async () => {
    const cfg = makeTestConfig();
    const appPool = createPgPool(cfg);
    const migPool = createMigrationPool(cfg);
    try {
      expect(appPool.options.query_timeout).toBe(POSTGRES_QUERY_TIMEOUT_MS);
      expect(migPool.options.query_timeout).toBeUndefined();
      expect(migPool.options.max).toBe(1);
    } finally {
      await appPool.end();
      await migPool.end();
    }
  });
});
