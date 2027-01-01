import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import { AppError, errorLogFields, errorMessage } from "../errors/appError.ts";
import { logInfo, logWarn } from "../evlog.ts";
import { POSTGRES_LOCK_TIMEOUT_MS } from "../settings/index.ts";
import {
  dropConcurrentIndexSafely,
  ensureConcurrentIndex,
  withAdvisoryLock,
  type PinnedSession,
} from "./concurrentIndex.ts";
import {
  formatMigrationDiagnostics,
  isHistoricalMigrationFile,
  parseMigrationFileName,
  parseMigrationSql,
  type ConcurrentMigrationStatement,
} from "./migrationSql.ts";

const MIGRATIONS_DIR_NAME = "migrations";

const MIGRATION_ADVISORY_LOCK_KEY = 4_785_219;

const DEFAULT_MIGRATIONS_DIR = path.join(process.cwd(), MIGRATIONS_DIR_NAME);

export type RunMigrationsOptions = {
  readonly migrationsDir?: string;
};

type MigrationFileEntry = {
  readonly fileName: string;
  readonly number: number;
};

async function enumerateMigrationFiles(migrationsDir: string): Promise<MigrationFileEntry[]> {
  const entries = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql"));
  const parsed: MigrationFileEntry[] = [];
  const seenNumbers = new Map<number, string>();

  for (const fileName of entries) {
    const meta = parseMigrationFileName(fileName);
    if (meta === null) {
      throw new AppError({
        domain: "db",
        kind: "migration_statement_disallowed",
        message: `Invalid migration filename "${fileName}"; expected NNN_snake_slug.sql`,
        context: { version: fileName },
      });
    }
    const existing = seenNumbers.get(meta.number);
    if (existing !== undefined) {
      throw new AppError({
        domain: "db",
        kind: "migration_statement_disallowed",
        message: `Duplicate migration number ${meta.number}: "${existing}" and "${fileName}"`,
        context: { migrationNumber: meta.number, existing, duplicate: fileName },
      });
    }
    seenNumbers.set(meta.number, fileName);
    parsed.push({ fileName, number: meta.number });
  }

  return parsed.toSorted((a, b) => a.number - b.number || a.fileName.localeCompare(b.fileName));
}

async function applyTransactionalMigration(
  client: PoolClient,
  session: PinnedSession,
  fileName: string,
  sql: string,
): Promise<void> {
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    await client.query("SELECT set_config('lock_timeout', $1, true)", [
      `${POSTGRES_LOCK_TIMEOUT_MS}ms`,
    ]);
    await client.query(sql);
    await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [fileName]);
    await client.query("COMMIT");
    inTx = false;
  } catch (error) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        session.markPoisoned();
        logWarn("postgres_session_cleanup_failed", {
          phase: "migration_rollback",
          version: fileName,
          message: errorMessage(rollbackError),
          ...errorLogFields(rollbackError),
        });
      }
    }
    throw error;
  }
}

async function applyNonTransactionalMigration(
  client: PoolClient,
  session: PinnedSession,
  fileName: string,
  statements: readonly ConcurrentMigrationStatement[],
): Promise<void> {
  for (let index = 0; index < statements.length; index += 1) {
    const statement = statements[index];
    if (statement === undefined) continue;
    const statementOrdinal = index + 1;
    switch (statement.kind) {
      case "create_index":
        await ensureConcurrentIndex(client, session, statement, {
          migration: fileName,
          statementOrdinal,
        });
        break;
      case "drop_index":
        await dropConcurrentIndexSafely(client, session, statement);
        break;
      default: {
        const exhaustive: never = statement;
        return exhaustive;
      }
    }
  }

  await client.query(
    "INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING",
    [fileName],
  );
}

export async function runMigrations(pool: Pool, options?: RunMigrationsOptions): Promise<void> {
  const migrationsDir = options?.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;

  await withAdvisoryLock(
    pool,
    {
      lockKey: MIGRATION_ADVISORY_LOCK_KEY,
      onLockWait: ({ attempt, elapsedMs }) => {
        if (attempt === 1 || attempt % 5 === 0) {
          logInfo("schema_migration_lock_wait", {
            attempt,
            elapsedMs,
          });
        }
      },
    },
    async (client, session) => {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);

      const files = await enumerateMigrationFiles(migrationsDir);
      const appliedRows = await client.query<{ version: string }>(
        "SELECT version FROM schema_migrations",
      );
      const applied = new Set(appliedRows.rows.map((row) => row.version));

      for (const entry of files) {
        if (applied.has(entry.fileName)) continue;

        const sql = await readFile(path.join(migrationsDir, entry.fileName), "utf8");
        if (isHistoricalMigrationFile(entry.fileName)) {
          await applyTransactionalMigration(client, session, entry.fileName, sql);
          applied.add(entry.fileName);
          logInfo("schema_migration_applied", { version: entry.fileName });
          continue;
        }

        const parsed = parseMigrationSql(entry.fileName, sql);
        if (!parsed.ok) {
          const primary = parsed.diagnostics[0];
          throw new AppError({
            domain: "db",
            kind: primary?.kind ?? "migration_statement_disallowed",
            message: formatMigrationDiagnostics(parsed.diagnostics),
            context: {
              version: entry.fileName,
              line: primary?.line,
              diagnosticCount: parsed.diagnostics.length,
            },
          });
        }

        if (parsed.migration.mode === "transactional") {
          await applyTransactionalMigration(client, session, entry.fileName, parsed.migration.sql);
        } else {
          await applyNonTransactionalMigration(
            client,
            session,
            entry.fileName,
            parsed.migration.statements,
          );
        }

        applied.add(entry.fileName);
        logInfo("schema_migration_applied", { version: entry.fileName });
      }
    },
  );
}
