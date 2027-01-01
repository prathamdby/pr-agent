import type { Pool, PoolClient } from "pg";
import { queryOne } from "../db/postgres.ts";
import {
  DEFERRED_HEAD_SHA,
  VERDICT_PROJECTION_SWEEP_BATCH_SIZE,
  VERDICT_PROJECTION_SWEEP_MAX_BACKOFF_SECONDS,
  VERDICT_PROJECTION_SWEEP_MIN_AGE_SECONDS,
} from "../settings/index.ts";
import { sanitizeLogMessage } from "../security/redact.ts";
import { isRecord } from "../util/typeGuards.ts";
import { canonicalJsonStringify } from "./canonicalArtifact.ts";
import { assertPrActorLeaseHeld } from "./prActorLease.ts";
import { redactWorkOutputArtifactPayload, sha256Hex } from "./workOutputArtifactRepository.ts";
import { fencedWrite, type WriteFence } from "./writeFence.ts";

export type VerdictProjectionKind = "review_verdict" | "verification_verdict";

export type VerdictProjectionStatus = "pending" | "projected" | "superseded" | "failed";

export type VerdictProjectionRow = {
  readonly workItemId: string;
  readonly projectionKind: VerdictProjectionKind;
  readonly resourceKey: string;
  readonly reviewLens: string;
  readonly headSha: string;
  readonly verdictStatus: VerdictProjectionStatus;
  readonly payloadHash: string;
  readonly payload: Record<string, unknown>;
  readonly leaseEpoch: number | null;
  readonly publicationAttempts: number;
  readonly lastError: string | null;
  readonly projectedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

type DbVerdictProjectionRow = {
  work_item_id: string;
  projection_kind: VerdictProjectionKind;
  resource_key: string;
  review_lens: string;
  head_sha: string;
  verdict_status: VerdictProjectionStatus;
  payload_hash: string;
  payload: unknown;
  lease_epoch: string | number | null;
  publication_attempts: number;
  last_error: string | null;
  projected_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

function mapRow(row: DbVerdictProjectionRow): VerdictProjectionRow {
  return {
    workItemId: row.work_item_id,
    projectionKind: row.projection_kind,
    resourceKey: row.resource_key,
    reviewLens: row.review_lens,
    headSha: row.head_sha,
    verdictStatus: row.verdict_status,
    payloadHash: row.payload_hash,
    payload: isRecord(row.payload) ? row.payload : {},
    leaseEpoch: row.lease_epoch == null ? null : Number(row.lease_epoch),
    publicationAttempts: row.publication_attempts,
    lastError: row.last_error,
    projectedAt: row.projected_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function leaseEpochOf(fence: WriteFence): number | null {
  return fence.kind === "lease" ? fence.epoch : null;
}

const SELECT_COLUMNS = `work_item_id, projection_kind, resource_key, review_lens, head_sha,
  verdict_status, payload_hash, payload, lease_epoch, publication_attempts,
  last_error, projected_at, created_at, updated_at`;

export async function upsertVerdictProjection(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly projectionKind: VerdictProjectionKind;
    readonly resourceKey: string;
    readonly reviewLens: string;
    readonly headSha: string;
    readonly payload: Record<string, unknown>;
    readonly fence: WriteFence;
  },
): Promise<VerdictProjectionRow | null> {
  const redacted = redactWorkOutputArtifactPayload(params.payload);
  const canonicalJson = canonicalJsonStringify(redacted);
  const payloadHash = sha256Hex(canonicalJson);
  const leaseEpoch = leaseEpochOf(params.fence);

  const row = await fencedWrite(
    client,
    params.workItemId,
    params.fence,
    { before: true, rejected: (result) => result == null },
    async () => {
      if (leaseEpoch != null) {
        return queryOne<DbVerdictProjectionRow>(
          client,
          `INSERT INTO verdict_projections (
             work_item_id, projection_kind, resource_key, review_lens, head_sha,
             verdict_status, payload_hash, payload, lease_epoch, publication_attempts,
             last_error, projected_at, installation_id, repo_id, updated_at
           )
           SELECT $1, $2, $3, $4, $5, 'pending', $6, $7::jsonb, $8, 0, NULL, NULL,
                  awi.installation_id, awi.repo_id, now()
             FROM (SELECT 1) AS _seed
             LEFT JOIN agent_work_items AS awi ON awi.id = $1
            WHERE EXISTS (
              SELECT 1
                FROM pr_actor_leases l
               WHERE l.work_item_id = $1
                 AND l.lease_epoch = $8
                 AND l.expires_at > now()
            )
           ON CONFLICT (work_item_id, projection_kind) DO UPDATE
             SET resource_key = EXCLUDED.resource_key,
                 review_lens = EXCLUDED.review_lens,
                 head_sha = EXCLUDED.head_sha,
                 verdict_status = CASE
                   WHEN verdict_projections.payload_hash = EXCLUDED.payload_hash
                    AND verdict_projections.verdict_status = 'projected'
                   THEN 'projected'
                   ELSE 'pending'
                 END,
                 publication_attempts = CASE
                   WHEN verdict_projections.payload_hash = EXCLUDED.payload_hash
                   THEN verdict_projections.publication_attempts
                   ELSE 0
                 END,
                 payload_hash = EXCLUDED.payload_hash,
                 payload = EXCLUDED.payload,
                 lease_epoch = EXCLUDED.lease_epoch,
                 installation_id = COALESCE(EXCLUDED.installation_id, verdict_projections.installation_id),
                 repo_id = COALESCE(EXCLUDED.repo_id, verdict_projections.repo_id),
                 last_error = CASE
                   WHEN verdict_projections.payload_hash = EXCLUDED.payload_hash
                    AND verdict_projections.verdict_status = 'projected'
                   THEN verdict_projections.last_error
                   ELSE NULL
                 END,
                 projected_at = CASE
                   WHEN verdict_projections.payload_hash = EXCLUDED.payload_hash
                    AND verdict_projections.verdict_status = 'projected'
                   THEN verdict_projections.projected_at
                   ELSE NULL
                 END,
                 updated_at = now()
           WHERE (
             verdict_projections.lease_epoch IS NULL
             OR verdict_projections.lease_epoch <= EXCLUDED.lease_epoch
           )
             AND EXISTS (
               SELECT 1
                 FROM pr_actor_leases l
                WHERE l.work_item_id = $1
                  AND l.lease_epoch = $8
                  AND l.expires_at > now()
             )
           RETURNING ${SELECT_COLUMNS}`,
          [
            params.workItemId,
            params.projectionKind,
            params.resourceKey,
            params.reviewLens,
            params.headSha,
            payloadHash,
            canonicalJson,
            leaseEpoch,
          ],
        );
      }
      return queryOne<DbVerdictProjectionRow>(
        client,
        `INSERT INTO verdict_projections (
           work_item_id, projection_kind, resource_key, review_lens, head_sha,
           verdict_status, payload_hash, payload, lease_epoch, publication_attempts,
           last_error, projected_at, installation_id, repo_id, updated_at
         )
         SELECT $1, $2, $3, $4, $5, 'pending', $6, $7::jsonb, NULL, 0, NULL, NULL,
                awi.installation_id, awi.repo_id, now()
           FROM (SELECT 1) AS _seed
           LEFT JOIN agent_work_items AS awi ON awi.id = $1
         ON CONFLICT (work_item_id, projection_kind) DO UPDATE
           SET resource_key = EXCLUDED.resource_key,
               review_lens = EXCLUDED.review_lens,
               head_sha = EXCLUDED.head_sha,
               verdict_status = CASE
                 WHEN verdict_projections.payload_hash = EXCLUDED.payload_hash
                  AND verdict_projections.verdict_status = 'projected'
                 THEN 'projected'
                 ELSE 'pending'
               END,
               publication_attempts = CASE
                 WHEN verdict_projections.payload_hash = EXCLUDED.payload_hash
                 THEN verdict_projections.publication_attempts
                 ELSE 0
               END,
               payload_hash = EXCLUDED.payload_hash,
               payload = EXCLUDED.payload,
               lease_epoch = verdict_projections.lease_epoch,
               installation_id = COALESCE(EXCLUDED.installation_id, verdict_projections.installation_id),
               repo_id = COALESCE(EXCLUDED.repo_id, verdict_projections.repo_id),
               last_error = CASE
                 WHEN verdict_projections.payload_hash = EXCLUDED.payload_hash
                  AND verdict_projections.verdict_status = 'projected'
                 THEN verdict_projections.last_error
                 ELSE NULL
               END,
               projected_at = CASE
                 WHEN verdict_projections.payload_hash = EXCLUDED.payload_hash
                  AND verdict_projections.verdict_status = 'projected'
                 THEN verdict_projections.projected_at
                 ELSE NULL
               END,
               updated_at = now()
         WHERE verdict_projections.lease_epoch IS NULL
         RETURNING ${SELECT_COLUMNS}`,
        [
          params.workItemId,
          params.projectionKind,
          params.resourceKey,
          params.reviewLens,
          params.headSha,
          payloadHash,
          canonicalJson,
        ],
      );
    },
  );
  return row ? mapRow(row) : null;
}

export async function getVerdictProjection(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly projectionKind: VerdictProjectionKind;
    readonly fence: WriteFence;
  },
): Promise<VerdictProjectionRow | null> {
  const leaseEpoch = leaseEpochOf(params.fence);
  if (leaseEpoch != null) {
    await assertPrActorLeaseHeld(client, params.workItemId, leaseEpoch);
  }
  const row = await queryOne<DbVerdictProjectionRow>(
    client,
    `SELECT ${SELECT_COLUMNS}
       FROM verdict_projections
      WHERE work_item_id = $1
        AND projection_kind = $2`,
    [params.workItemId, params.projectionKind],
  );
  if (row == null) return null;
  const mapped = mapRow(row);
  if (leaseEpoch != null && mapped.leaseEpoch != null && mapped.leaseEpoch > leaseEpoch) {
    await assertPrActorLeaseHeld(client, params.workItemId, leaseEpoch);
    return null;
  }
  return mapped;
}

export async function getVerdictProjectionForRecovery(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly projectionKind: VerdictProjectionKind;
  },
): Promise<VerdictProjectionRow | null> {
  const row = await queryOne<DbVerdictProjectionRow>(
    client,
    `SELECT ${SELECT_COLUMNS}
       FROM verdict_projections
      WHERE work_item_id = $1
        AND projection_kind = $2`,
    [params.workItemId, params.projectionKind],
  );
  return row ? mapRow(row) : null;
}

export async function recordVerdictProjectionAttempt(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly projectionKind: VerdictProjectionKind;
    readonly fence: WriteFence;
    readonly error?: string | null;
  },
): Promise<VerdictProjectionRow | null> {
  const leaseEpoch = leaseEpochOf(params.fence);
  const sanitizedError =
    params.error == null ? null : sanitizeLogMessage(params.error).slice(0, 1000);
  const row = await fencedWrite(
    client,
    params.workItemId,
    params.fence,
    { before: true },
    async () => {
      if (leaseEpoch != null) {
        return queryOne<DbVerdictProjectionRow>(
          client,
          `UPDATE verdict_projections
              SET publication_attempts = publication_attempts + 1,
                  last_error = $4,
                  updated_at = now()
            WHERE work_item_id = $1
              AND projection_kind = $2
              AND (lease_epoch IS NULL OR lease_epoch <= $3)
              AND EXISTS (
                SELECT 1
                  FROM pr_actor_leases l
                 WHERE l.work_item_id = $1
                   AND l.lease_epoch = $3
                   AND l.expires_at > now()
              )
            RETURNING ${SELECT_COLUMNS}`,
          [params.workItemId, params.projectionKind, leaseEpoch, sanitizedError],
        );
      }
      return queryOne<DbVerdictProjectionRow>(
        client,
        `UPDATE verdict_projections
            SET publication_attempts = publication_attempts + 1,
                last_error = $3,
                updated_at = now()
          WHERE work_item_id = $1
            AND projection_kind = $2
          RETURNING ${SELECT_COLUMNS}`,
        [params.workItemId, params.projectionKind, sanitizedError],
      );
    },
  );
  return row ? mapRow(row) : null;
}

export async function markVerdictProjectionProjected(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly projectionKind: VerdictProjectionKind;
    readonly payloadHash: string;
    readonly fence: WriteFence;
  },
): Promise<boolean> {
  const leaseEpoch = leaseEpochOf(params.fence);
  return fencedWrite(client, params.workItemId, params.fence, { before: true }, async () => {
    if (leaseEpoch != null) {
      const res = await client.query(
        `UPDATE verdict_projections
              SET verdict_status = 'projected',
                  projected_at = now(),
                  last_error = NULL,
                  updated_at = now()
            WHERE work_item_id = $1
              AND projection_kind = $2
              AND payload_hash = $3
              AND verdict_status = 'pending'
              AND (lease_epoch IS NULL OR lease_epoch <= $4)
              AND EXISTS (
                SELECT 1
                  FROM pr_actor_leases l
                 WHERE l.work_item_id = $1
                   AND l.lease_epoch = $4
                   AND l.expires_at > now()
              )`,
        [params.workItemId, params.projectionKind, params.payloadHash, leaseEpoch],
      );
      return (res.rowCount ?? 0) > 0;
    }
    const res = await client.query(
      `UPDATE verdict_projections
            SET verdict_status = 'projected',
                projected_at = now(),
                last_error = NULL,
                updated_at = now()
          WHERE work_item_id = $1
            AND projection_kind = $2
            AND payload_hash = $3
            AND verdict_status = 'pending'`,
      [params.workItemId, params.projectionKind, params.payloadHash],
    );
    return (res.rowCount ?? 0) > 0;
  });
}

export async function markVerdictProjectionSuperseded(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly projectionKind: VerdictProjectionKind;
    readonly payloadHash?: string;
    readonly fence: WriteFence;
  },
): Promise<boolean> {
  const leaseEpoch = leaseEpochOf(params.fence);
  return fencedWrite(client, params.workItemId, params.fence, { before: true }, async () => {
    if (leaseEpoch != null) {
      const res = await client.query(
        `UPDATE verdict_projections
              SET verdict_status = 'superseded',
                  updated_at = now()
            WHERE work_item_id = $1
              AND projection_kind = $2
              AND verdict_status = 'pending'
              AND ($4::text IS NULL OR payload_hash = $4)
              AND (lease_epoch IS NULL OR lease_epoch <= $3)
              AND EXISTS (
                SELECT 1
                  FROM pr_actor_leases l
                 WHERE l.work_item_id = $1
                   AND l.lease_epoch = $3
                   AND l.expires_at > now()
              )`,
        [params.workItemId, params.projectionKind, leaseEpoch, params.payloadHash ?? null],
      );
      return (res.rowCount ?? 0) > 0;
    }
    const res = await client.query(
      `UPDATE verdict_projections
            SET verdict_status = 'superseded',
                updated_at = now()
          WHERE work_item_id = $1
            AND projection_kind = $2
            AND verdict_status = 'pending'
            AND ($3::text IS NULL OR payload_hash = $3)`,
      [params.workItemId, params.projectionKind, params.payloadHash ?? null],
    );
    return (res.rowCount ?? 0) > 0;
  });
}

export async function markVerdictProjectionFailed(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly projectionKind: VerdictProjectionKind;
    readonly payloadHash?: string;
    readonly error: string;
    readonly fence: WriteFence;
  },
): Promise<boolean> {
  const leaseEpoch = leaseEpochOf(params.fence);
  const sanitizedError = sanitizeLogMessage(params.error).slice(0, 1000);
  return fencedWrite(client, params.workItemId, params.fence, { before: true }, async () => {
    if (leaseEpoch != null) {
      const res = await client.query(
        `UPDATE verdict_projections
              SET verdict_status = 'failed',
                  last_error = $3,
                  updated_at = now()
            WHERE work_item_id = $1
              AND projection_kind = $2
              AND verdict_status = 'pending'
              AND ($5::text IS NULL OR payload_hash = $5)
              AND (lease_epoch IS NULL OR lease_epoch <= $4)
              AND EXISTS (
                SELECT 1
                  FROM pr_actor_leases l
                 WHERE l.work_item_id = $1
                   AND l.lease_epoch = $4
                   AND l.expires_at > now()
              )`,
        [
          params.workItemId,
          params.projectionKind,
          sanitizedError,
          leaseEpoch,
          params.payloadHash ?? null,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    }
    const res = await client.query(
      `UPDATE verdict_projections
            SET verdict_status = 'failed',
                last_error = $3,
                updated_at = now()
          WHERE work_item_id = $1
            AND projection_kind = $2
            AND verdict_status = 'pending'
            AND ($4::text IS NULL OR payload_hash = $4)`,
      [params.workItemId, params.projectionKind, sanitizedError, params.payloadHash ?? null],
    );
    return (res.rowCount ?? 0) > 0;
  });
}

export async function supersedePendingVerdictProjectionsForWorkItem(
  client: Pool | PoolClient,
  workItemId: string,
): Promise<number> {
  const res = await client.query(
    `UPDATE verdict_projections
        SET verdict_status = 'superseded',
            updated_at = now()
      WHERE work_item_id = $1
        AND verdict_status = 'pending'`,
    [workItemId],
  );
  return res.rowCount ?? 0;
}

export async function isVerdictProjectionStaleForResource(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly resourceKey: string;
    readonly workType: string;
    readonly reviewLens: string;
    readonly headSha: string;
  },
): Promise<boolean> {
  const res = await client.query<{ stale: boolean }>(
    `SELECT EXISTS (
        SELECT 1
          FROM agent_work_items cur
          JOIN agent_work_items newer
            ON newer.resource_key = $2
           AND newer.id <> cur.id
           AND newer.status NOT IN ('cancelled', 'superseded')
           AND (newer.created_at, newer.id) > (cur.created_at, cur.id)
         WHERE cur.id = $1
           AND (
             (newer.type = $3 AND newer.review_lens = $4)
             OR (
               newer.type IN ('review', 'verification')
               AND newer.head_sha <> ''
               AND newer.head_sha <> $6
               AND newer.head_sha <> $5
             )
           )
      ) AS stale`,
    [
      params.workItemId,
      params.resourceKey,
      params.workType,
      params.reviewLens,
      params.headSha,
      DEFERRED_HEAD_SHA,
    ],
  );
  return res.rows[0]?.stale === true;
}

export async function listStrandedPendingVerdictProjections(
  pool: Pool,
  params?: {
    readonly limit?: number;
    readonly minAgeSeconds?: number;
  },
): Promise<readonly VerdictProjectionRow[]> {
  const limit = params?.limit ?? VERDICT_PROJECTION_SWEEP_BATCH_SIZE;
  const minAgeSeconds = params?.minAgeSeconds ?? VERDICT_PROJECTION_SWEEP_MIN_AGE_SECONDS;
  const result = await pool.query<DbVerdictProjectionRow>(
    `SELECT vp.work_item_id, vp.projection_kind, vp.resource_key, vp.review_lens, vp.head_sha,
            vp.verdict_status, vp.payload_hash, vp.payload, vp.lease_epoch, vp.publication_attempts,
            vp.last_error, vp.projected_at, vp.created_at, vp.updated_at
       FROM verdict_projections vp
       JOIN agent_work_items w
         ON w.id = vp.work_item_id
       LEFT JOIN github_repository_capabilities g
         ON g.installation_id = w.installation_id
        AND g.owner = w.owner
        AND g.repo = w.repo
      WHERE vp.verdict_status = 'pending'
        AND (
          w.status IN ('failed', 'cancelled', 'superseded')
          OR (
            w.status = 'completed'
            AND (
              CASE
                WHEN jsonb_typeof(vp.payload->'provisional') = 'boolean'
                THEN (vp.payload->>'provisional')::boolean
                ELSE false
              END
            ) = false
            AND (
              vp.publication_attempts = 0
              OR vp.updated_at < now() - (
                LEAST($2::int * power(2, LEAST(vp.publication_attempts - 1, 30)), $3::int)
                * interval '1 second'
              )
            )
            AND (
              g.installation_id IS NULL
              OR g.capabilities->>'checksWrite' = 'available'
              OR g.capabilities->>'statusesWrite' = 'available'
              OR (
                (vp.projection_kind = 'verification_verdict' OR vp.payload ? 'reviewEvent')
                AND g.capabilities->>'reviewWrite' = 'available'
              )
            )
          )
        )
      ORDER BY vp.updated_at ASC
      LIMIT $1::int`,
    [limit, minAgeSeconds, VERDICT_PROJECTION_SWEEP_MAX_BACKOFF_SECONDS],
  );
  return result.rows.map(mapRow);
}

export type VerdictProjectionStore = {
  readonly upsertVerdictProjection: typeof upsertVerdictProjection;
  readonly getVerdictProjection: typeof getVerdictProjection;
  readonly recordVerdictProjectionAttempt: typeof recordVerdictProjectionAttempt;
  readonly markVerdictProjectionProjected: typeof markVerdictProjectionProjected;
  readonly markVerdictProjectionSuperseded: typeof markVerdictProjectionSuperseded;
  readonly markVerdictProjectionFailed: typeof markVerdictProjectionFailed;
};

export const postgresVerdictProjectionStore: VerdictProjectionStore = {
  upsertVerdictProjection,
  getVerdictProjection,
  recordVerdictProjectionAttempt,
  markVerdictProjectionProjected,
  markVerdictProjectionSuperseded,
  markVerdictProjectionFailed,
};
