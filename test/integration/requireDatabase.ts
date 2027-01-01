import { Pool } from "pg";

export const INTEGRATION_ALLOW_SKIP_ENV = "INTEGRATION_ALLOW_SKIP_WITHOUT_DB";

export const INTEGRATION_DATABASE_HINT = [
  "Integration tests require a reachable Postgres database.",
  "",
  "Start one, then re-run:",
  "  docker compose -f docker-compose.dev.yml up -d",
  "  export DATABASE_URL=postgres://pr_agent:pr_agent@localhost:5432/pr_agent",
  "  npm run test:integration",
  "",
  "Or with a one-off container:",
  "  docker run -d --name pr-agent-postgres \\",
  "    -e POSTGRES_DB=pr_agent -e POSTGRES_USER=pr_agent -e POSTGRES_PASSWORD=pr_agent \\",
  "    -p 5432:5432 postgres:18.7-alpine",
  "",
  "Inventory-only (skips DB suites when unavailable):",
  "  npm run test:integration:inventory",
].join("\n");

export function allowIntegrationSkipWithoutDatabase(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[INTEGRATION_ALLOW_SKIP_ENV] === "1";
}

export function formatMissingDatabaseUrlError(): Error {
  return new Error(`DATABASE_URL is unset.\n\n${INTEGRATION_DATABASE_HINT}`);
}

export function formatUnreachableDatabaseError(cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    `Postgres at DATABASE_URL is unreachable (${detail}).\n\n${INTEGRATION_DATABASE_HINT}`,
  );
}

export async function assertIntegrationDatabaseReady(env: NodeJS.ProcessEnv = process.env) {
  if (allowIntegrationSkipWithoutDatabase(env)) return;

  const databaseUrl = env.DATABASE_URL;
  if (typeof databaseUrl !== "string" || databaseUrl.length === 0) {
    throw formatMissingDatabaseUrlError();
  }

  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 2_000 });
  try {
    const res = await pool.query<{ version_num: string }>(
      "SELECT current_setting('server_version_num') AS version_num",
    );
    const versionNum = Number(res.rows[0]?.version_num ?? "0");
    if (!Number.isSafeInteger(versionNum) || versionNum < 180000) {
      throw new Error(
        `Integration tests require PostgreSQL 18+ (server_version_num >= 180000), got ${res.rows[0]?.version_num ?? "unknown"}`,
      );
    }
  } catch (cause) {
    if (
      cause instanceof Error &&
      cause.message.startsWith("Integration tests require PostgreSQL")
    ) {
      throw cause;
    }
    throw formatUnreachableDatabaseError(cause);
  } finally {
    await pool.end();
  }
}
