import { Pool } from "pg";
import {
  allowIntegrationSkipWithoutDatabase,
  assertIntegrationDatabaseReady,
} from "./requireDatabase.ts";
import { quoteDatabaseIdent, workerDatabaseNames } from "./workerDatabases.ts";

export default async function globalSetup(): Promise<Awaited<() => Promise<void>>> {
  await assertIntegrationDatabaseReady();
  const adminUrl = process.env.DATABASE_URL;
  if (typeof adminUrl !== "string" || adminUrl.length === 0) {
    return async () => {};
  }
  if (allowIntegrationSkipWithoutDatabase() && !(await databaseAcceptsConnections(adminUrl))) {
    return async () => {};
  }

  const names = workerDatabaseNames(adminUrl);
  await recreateWorkerDatabases(adminUrl, names);
  return async () => {
    await dropWorkerDatabases(adminUrl, names);
  };
}

async function databaseAcceptsConnections(connectionString: string): Promise<boolean> {
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 2_000 });
  try {
    await pool.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

const LOOPBACK_HOSTS: Readonly<Record<string, true>> = {
  localhost: true,
  "127.0.0.1": true,
  "::1": true,
};

function assertDisposableIntegrationTarget(adminUrl: string): void {
  if (process.env.INTEGRATION_ALLOW_REMOTE_DB === "1") return;
  let parsed: URL;
  try {
    parsed = new URL(adminUrl);
  } catch {
    throw new Error("Refusing destructive integration database setup: invalid DATABASE_URL");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (LOOPBACK_HOSTS[host] !== true) {
    throw new Error(
      `Refusing DROP DATABASE ... WITH (FORCE) against non-loopback host "${host}". Set INTEGRATION_ALLOW_REMOTE_DB=1 only for an explicit disposable remote test instance.`,
    );
  }
}

async function recreateWorkerDatabases(adminUrl: string, names: readonly string[]) {
  assertDisposableIntegrationTarget(adminUrl);
  const pool = new Pool({ connectionString: adminUrl, max: 1 });
  try {
    for (const name of names) {
      const ident = quoteDatabaseIdent(name);
      await pool.query(`DROP DATABASE IF EXISTS ${ident} WITH (FORCE)`);
      await pool.query(`CREATE DATABASE ${ident}`);
    }
  } finally {
    await pool.end();
  }
}

async function dropWorkerDatabases(adminUrl: string, names: readonly string[]) {
  assertDisposableIntegrationTarget(adminUrl);
  const pool = new Pool({ connectionString: adminUrl, max: 1 });
  try {
    for (const name of names) {
      await pool.query(`DROP DATABASE IF EXISTS ${quoteDatabaseIdent(name)} WITH (FORCE)`);
    }
  } finally {
    await pool.end();
  }
}
