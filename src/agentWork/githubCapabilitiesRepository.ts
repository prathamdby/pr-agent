import type { Pool, PoolClient } from "pg";
import { parsePgNonNegBigint } from "../db/decode.ts";
import { withTransaction } from "../db/postgres.ts";
import type { CiSourceAccess, CiSourceAvailability } from "../review/ci.ts";
import { RETENTION_DELETE_BATCH_SIZE } from "../settings/index.ts";
import {
  parseInstallationPermissions,
  type InstallationCapabilities,
  type InstallationOperation,
  type InstallationPermissions,
} from "../github/installationCapabilities.ts";
import { fencedWrite } from "./writeFence.ts";

export type GithubCapabilities = Partial<InstallationCapabilities["availability"]>;

export type GithubCapabilityObservation = {
  readonly generation: number;
  readonly capabilities: GithubCapabilities;
  readonly permissions?: InstallationPermissions;
};

type StoredGithubCapabilities = GithubCapabilities & {
  readonly permissions?: InstallationPermissions;
};

export type GithubRepositoryScope = {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
};
export type GithubHeadScope = GithubRepositoryScope & { readonly headSha: string };
export type GithubCiSourceAvailability = CiSourceAvailability & { readonly generation: number };

const sources = ["checks", "statuses"] as const;
const CAPABILITY_FANOUT_BATCH_SIZE = 100;
type Source = (typeof sources)[number];
type SourceRow = {
  source: Source;
  generation: string | number;
  access: CiSourceAccess;
  listing_required: boolean;
  unknown_read_count: number;
};

export async function nextGithubCapabilityObservationGeneration(
  db: Pool | PoolClient,
): Promise<string> {
  const result = await db.query<{ generation: string }>(
    "SELECT nextval('github_capability_observation_generation_seq')::text AS generation",
  );
  const row = result.rows[0];
  if (!row) throw new Error("Capability observation generation sequence returned no row");
  return row.generation;
}

export async function loadGithubCapabilityObservation(
  db: Pool | PoolClient,
  scope: GithubRepositoryScope,
): Promise<GithubCapabilityObservation | null> {
  const result = await db.query<{ generation: string; capabilities: StoredGithubCapabilities }>(
    `SELECT generation, capabilities FROM github_repository_capabilities
      WHERE installation_id = $1 AND owner = $2 AND repo = $3`,
    [scope.installationId, scope.owner, scope.repo],
  );
  const row = result.rows[0];
  if (row == null) return null;
  const { permissions: storedPermissions, ...capabilities } = row.capabilities;
  const permissions = parseInstallationPermissions(storedPermissions);
  return {
    generation: Number(row.generation),
    capabilities,
    ...(permissions != null ? { permissions } : {}),
  };
}

export async function saveGithubCapabilityObservation(
  pool: Pool,
  input: GithubRepositoryScope & {
    readonly observation: GithubCapabilityObservation | InstallationCapabilities;
  },
): Promise<boolean> {
  const observation: GithubCapabilityObservation =
    "availability" in input.observation
      ? {
          generation: Number(input.observation.generation),
          capabilities: input.observation.availability,
          ...(input.observation.permissions != null
            ? { permissions: input.observation.permissions }
            : {}),
        }
      : input.observation;
  if (!Number.isSafeInteger(observation.generation) || observation.generation < 0) {
    throw new Error("GitHub capability observation requires an ordered numeric generation");
  }
  const storedCapabilities: StoredGithubCapabilities =
    observation.permissions != null
      ? { ...observation.capabilities, permissions: observation.permissions }
      : observation.capabilities;
  return withTransaction(pool, async (client) => {
    const saved = await client.query<{
      generation: string;
      capabilities: StoredGithubCapabilities;
    }>(
      `INSERT INTO github_repository_capabilities
         (installation_id, owner, repo, generation, capabilities)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (installation_id, owner, repo) DO UPDATE
         SET generation = EXCLUDED.generation,
             capabilities = EXCLUDED.capabilities || COALESCE((
               SELECT jsonb_object_agg(prior.key, prior.value)
                 FROM jsonb_each(github_repository_capabilities.capabilities) prior
                WHERE prior.value = '"denied"'::jsonb
                  AND COALESCE(EXCLUDED.capabilities->>prior.key, 'unknown') = 'unknown'
             ), '{}'::jsonb),
             observed_at = now()
         WHERE github_repository_capabilities.generation < EXCLUDED.generation
       RETURNING generation, capabilities`,
      [
        input.installationId,
        input.owner,
        input.repo,
        observation.generation,
        JSON.stringify(storedCapabilities),
      ],
    );
    const row = saved.rows[0];
    if (saved.rowCount === 0 || !row) {
      return false;
    }
    const { permissions: _savedPermissions, ...savedAvailability } = row.capabilities;
    await fanoutObservation(client, input, {
      generation: parsePgNonNegBigint(row.generation, "generation"),
      capabilities: savedAvailability,
    });
    return true;
  });
}

export async function recordGithubCapabilityDenial(
  pool: Pool,
  input: GithubRepositoryScope & {
    readonly generation: string | number;
    readonly operation: InstallationOperation;
  },
): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const result = await client.query<{
      generation: string;
      capabilities: StoredGithubCapabilities;
    }>(
      `UPDATE github_repository_capabilities
          SET capabilities = jsonb_set(capabilities, ARRAY[$5::text], '"denied"'::jsonb),
              observed_at = now()
        WHERE installation_id = $1 AND owner = $2 AND repo = $3 AND generation = $4
          AND capabilities->>$5 IS DISTINCT FROM 'denied'
        RETURNING generation, capabilities`,
      [input.installationId, input.owner, input.repo, input.generation, input.operation],
    );
    const row = result.rows[0];
    if (row != null) {
      const { permissions: _deniedPermissions, ...deniedAvailability } = row.capabilities;
      await fanoutObservation(client, input, {
        generation: parsePgNonNegBigint(row.generation, "generation"),
        capabilities: deniedAvailability,
      });
    }
    return row != null;
  });
}

async function fanoutObservation(
  client: PoolClient,
  input: GithubRepositoryScope,
  observation: GithubCapabilityObservation,
) {
  const checksAccess = observation.capabilities.checksRead ?? "unknown";
  const statusesAccess = observation.capabilities.statusesRead ?? "unknown";
  await client.query(
    `WITH locked_heads AS (
       SELECT h.head_sha
         FROM pr_head_ci_state h
        WHERE h.owner = $2 AND h.repo = $3
          AND EXISTS (
            SELECT 1 FROM github_head_ci_sources s
             WHERE s.installation_id = $1 AND s.owner = h.owner AND s.repo = h.repo
               AND s.head_sha = h.head_sha
          )
        ORDER BY h.head_sha
        LIMIT $4
        FOR UPDATE
     ),
     desired AS (
       SELECT lh.head_sha, d.source, d.access
         FROM locked_heads lh
        CROSS JOIN (VALUES ('checks', $6::text), ('statuses', $7::text)) AS d(source, access)
     ),
     prior AS (
       SELECT s.head_sha, s.source, s.access, s.unknown_read_count
         FROM github_head_ci_sources s
         JOIN locked_heads lh ON lh.head_sha = s.head_sha
        WHERE s.installation_id = $1 AND s.owner = $2 AND s.repo = $3
     ),
     upserted AS (
       INSERT INTO github_head_ci_sources
         (installation_id, owner, repo, head_sha, source, generation, access)
       SELECT $1, $2, $3, d.head_sha, d.source, $5, d.access
         FROM desired d
       ON CONFLICT (installation_id, owner, repo, head_sha, source) DO UPDATE
         SET generation = EXCLUDED.generation,
             access = EXCLUDED.access,
             listing_required = CASE
               WHEN github_head_ci_sources.access IS DISTINCT FROM EXCLUDED.access THEN true
               ELSE github_head_ci_sources.listing_required
             END,
             unknown_read_count = 0,
             updated_at = now()
         WHERE github_head_ci_sources.generation < EXCLUDED.generation
            OR (
              github_head_ci_sources.generation = EXCLUDED.generation
              AND EXCLUDED.access = 'denied'
              AND github_head_ci_sources.access <> 'denied'
            )
       RETURNING head_sha, source, access
     ),
     head_changes AS (
       SELECT u.head_sha,
              bool_or(COALESCE(p.access IS DISTINCT FROM u.access, true)) AS changed,
              bool_or(COALESCE(p.access = 'unknown' AND p.unknown_read_count > 0, false)) AS reopened
         FROM upserted u
         LEFT JOIN prior p ON p.head_sha = u.head_sha AND p.source = u.source
        GROUP BY u.head_sha
     )
     UPDATE pr_head_ci_state h
        SET version = h.version + CASE WHEN hc.changed THEN 1 ELSE 0 END,
            projection_repair_pending = true,
            updated_at = now()
       FROM head_changes hc
      WHERE h.owner = $2 AND h.repo = $3 AND h.head_sha = hc.head_sha
        AND (hc.changed OR hc.reopened)`,
    [
      input.installationId,
      input.owner,
      input.repo,
      CAPABILITY_FANOUT_BATCH_SIZE,
      observation.generation,
      checksAccess,
      statusesAccess,
    ],
  );
}

const SYNC_CI_SOURCE_SQL = `
  WITH prior AS (
    SELECT access, unknown_read_count FROM github_head_ci_sources
     WHERE installation_id = $1 AND owner = $2 AND repo = $3 AND head_sha = $4 AND source = $5
  )
  INSERT INTO github_head_ci_sources
    (installation_id, owner, repo, head_sha, source, generation, access)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  ON CONFLICT (installation_id, owner, repo, head_sha, source) DO UPDATE
    SET generation = EXCLUDED.generation, access = EXCLUDED.access,
        listing_required = CASE
          WHEN github_head_ci_sources.access IS DISTINCT FROM EXCLUDED.access THEN true
          ELSE github_head_ci_sources.listing_required END,
        unknown_read_count = 0, updated_at = now()
    WHERE github_head_ci_sources.generation < EXCLUDED.generation
       OR (github_head_ci_sources.generation = EXCLUDED.generation
           AND EXCLUDED.access = 'denied' AND github_head_ci_sources.access <> 'denied')
  RETURNING COALESCE((SELECT access IS DISTINCT FROM $7::text FROM prior), true) AS changed,
            COALESCE((SELECT access = 'unknown' AND unknown_read_count > 0 FROM prior), false) AS reopened`;

async function syncSources(
  client: PoolClient,
  scope: GithubHeadScope,
  observation: GithubCapabilityObservation | null,
) {
  const generation = observation?.generation ?? 0;
  let changed = false;
  let reopened = false;
  for (const source of sources) {
    const access =
      observation?.capabilities[source === "checks" ? "checksRead" : "statusesRead"] ?? "unknown";
    const result = await client.query<{ changed: boolean; reopened: boolean }>(SYNC_CI_SOURCE_SQL, [
      scope.installationId,
      scope.owner,
      scope.repo,
      scope.headSha,
      source,
      generation,
      access,
    ]);
    changed ||= result.rows.some((row) => row.changed);
    reopened ||= result.rows.some((row) => row.reopened);
  }
  if (changed || reopened) {
    await client.query(
      `UPDATE pr_head_ci_state SET version = version + CASE WHEN $4 THEN 1 ELSE 0 END,
          projection_repair_pending = true, updated_at = now()
        WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
      [scope.owner, scope.repo, scope.headSha, changed],
    );
  }
}

export async function loadGithubCiSourceAvailability(
  pool: Pool,
  scope: GithubHeadScope,
): Promise<GithubCiSourceAvailability> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query(
      `SELECT head_sha FROM pr_head_ci_state WHERE owner = $1 AND repo = $2 AND head_sha = $3 FOR UPDATE`,
      [scope.owner, scope.repo, scope.headSha],
    );
    const observation = await loadGithubCapabilityObservation(client, scope);
    if (locked.rowCount) await syncSources(client, scope, observation);
    const result = await client.query<SourceRow>(
      `SELECT source, generation, access, listing_required, unknown_read_count FROM github_head_ci_sources
        WHERE installation_id = $1 AND owner = $2 AND repo = $3 AND head_sha = $4`,
      [scope.installationId, scope.owner, scope.repo, scope.headSha],
    );
    const sourceState = (source: Source) => {
      const row = result.rows.find((item) => item.source === source);
      return {
        access:
          row?.access ??
          observation?.capabilities[source === "checks" ? "checksRead" : "statusesRead"] ??
          "unknown",
        listingRequired: row?.listing_required ?? true,
        unknownReadCount: row?.unknown_read_count ?? 0,
      };
    };
    return {
      checks: sourceState("checks"),
      statuses: sourceState("statuses"),
      generation: observation?.generation ?? 0,
    };
  });
}

export type GithubCiSourceRead = {
  readonly source: Source;
  readonly access: CiSourceAccess;
  readonly complete: boolean;
};

export async function recordGithubCiSourceReads(
  pool: Pool,
  input: GithubHeadScope & {
    readonly generation: number;
    readonly reads: readonly GithubCiSourceRead[];
  },
): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query(
      `SELECT head_sha FROM pr_head_ci_state WHERE owner = $1 AND repo = $2 AND head_sha = $3 FOR UPDATE`,
      [input.owner, input.repo, input.headSha],
    );
    if ((locked.rowCount ?? 0) === 0) return false;
    const observation = await loadGithubCapabilityObservation(client, input);
    await syncSources(client, input, observation);
    const effectiveGeneration = Math.max(input.generation, observation?.generation ?? 0);
    let changedCount = 0;
    for (const read of input.reads) {
      const updated = await client.query<{ changed: boolean }>(
        `WITH prior AS (
          SELECT access, listing_required FROM github_head_ci_sources
            WHERE installation_id = $1 AND owner = $2 AND repo = $3 AND head_sha = $4
              AND source = $5 AND generation = $8
        )
        UPDATE github_head_ci_sources SET access = $6, listing_required = $7,
            unknown_read_count = CASE WHEN $6 = 'unknown' THEN unknown_read_count + 1 ELSE 0 END,
            updated_at = now()
          WHERE installation_id = $1 AND owner = $2 AND repo = $3 AND head_sha = $4
            AND source = $5 AND generation = $8
            AND NOT (access = 'denied' AND $6 <> 'denied')
            AND ((access, listing_required) IS DISTINCT FROM ($6::text, $7::boolean) OR $6 = 'unknown')
          RETURNING (SELECT (access, listing_required) IS DISTINCT FROM ($6::text, $7::boolean) FROM prior) AS changed`,
        [
          input.installationId,
          input.owner,
          input.repo,
          input.headSha,
          read.source,
          read.access,
          !(read.access === "available" && read.complete),
          effectiveGeneration,
        ],
      );
      if (updated.rows.some((row) => row.changed)) changedCount += 1;
    }
    if (changedCount > 0) {
      await client.query(
        `UPDATE pr_head_ci_state SET version = version + $4, updated_at = now()
          WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
        [input.owner, input.repo, input.headSha, changedCount],
      );
    }
    return changedCount > 0;
  });
}

export async function recordGithubCiSourceRead(
  pool: Pool,
  input: GithubHeadScope & {
    readonly source: Source;
    readonly generation: number;
    readonly access: CiSourceAccess;
    readonly complete: boolean;
  },
): Promise<boolean> {
  return recordGithubCiSourceReads(pool, {
    installationId: input.installationId,
    owner: input.owner,
    repo: input.repo,
    headSha: input.headSha,
    generation: input.generation,
    reads: [{ source: input.source, access: input.access, complete: input.complete }],
  });
}

export async function changeGithubPreflightFailureCount(
  pool: Pool,
  input: { readonly workItemId: string; readonly leaseEpoch: number; readonly reset?: boolean },
): Promise<number | null> {
  return withTransaction(pool, async (client) => {
    await client.query(
      `SELECT work_item_id FROM pr_actor_leases
        WHERE work_item_id = $1 AND lease_epoch = $2 FOR UPDATE`,
      [input.workItemId, input.leaseEpoch],
    );
    return fencedWrite(
      client,
      input.workItemId,
      input.leaseEpoch,
      { before: true, rejected: (value: number | null) => value == null },
      async () => {
        const result = await client.query<{ github_preflight_failure_count: number }>(
          `UPDATE agent_work_items
          SET github_preflight_failure_count = CASE WHEN $3 THEN 0 ELSE github_preflight_failure_count + 1 END
        WHERE id = $1 AND status = 'running' AND cancel_requested_at IS NULL
          AND EXISTS (SELECT 1 FROM pr_actor_leases l WHERE l.work_item_id = $1 AND l.lease_epoch = $2 AND l.expires_at > now())
        RETURNING github_preflight_failure_count`,
          [input.workItemId, input.leaseEpoch, input.reset ?? false],
        );
        return result.rows[0]?.github_preflight_failure_count ?? null;
      },
    );
  });
}

export async function deleteExpiredGithubCapabilities(
  pool: Pool,
  retentionSeconds: number,
): Promise<number> {
  let deleted = 0;
  for (;;) {
    const result = await pool.query(
      `DELETE FROM github_repository_capabilities WHERE (installation_id, owner, repo) IN (
        SELECT c.installation_id, c.owner, c.repo FROM github_repository_capabilities c
          WHERE c.observed_at < now() - ($1::bigint * interval '1 second')
            AND NOT EXISTS (SELECT 1 FROM agent_work_items w
              WHERE w.installation_id = c.installation_id AND w.owner = c.owner AND w.repo = c.repo)
          ORDER BY c.observed_at ASC
          LIMIT $2
      )`,
      [retentionSeconds, RETENTION_DELETE_BATCH_SIZE],
    );
    const batch = result.rowCount ?? 0;
    deleted += batch;
    if (batch < RETENTION_DELETE_BATCH_SIZE) return deleted;
  }
}
