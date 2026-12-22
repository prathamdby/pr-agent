import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { queryOne } from "../db/postgres.ts";
import { logWarn } from "../evlog.ts";
import { redactOutboundSecrets } from "../security/redact.ts";
import { isRecord } from "../util/typeGuards.ts";
import { assertPrActorLeaseHeld } from "./prActorLease.ts";
import { fencedWrite, type WriteFence } from "./writeFence.ts";

export const WORK_OUTPUT_ARTIFACT_MAX_BYTES = 1_048_576;

export type WorkOutputArtifactKind =
  | "ask_reply"
  | "description_payload"
  | "verification_payload"
  | "review_summary"
  | "triage_payload";

export type WorkOutputArtifactRow = {
  readonly workItemId: string;
  readonly artifactKind: WorkOutputArtifactKind;
  readonly headSha: string;
  readonly inputFingerprint: string;
  readonly payloadHash: string;
  readonly envelope: string;
  readonly encodedBytes: number;
  readonly leaseEpoch: number | null;
  readonly attemptCount: number;
};

type DbWorkOutputArtifactRow = {
  work_item_id: string;
  artifact_kind: WorkOutputArtifactKind;
  head_sha: string;
  input_fingerprint: string;
  payload_hash: string;
  envelope: string;
  encoded_bytes: number;
  lease_epoch: string | number | null;
  attempt_count: number;
};

function mapRow(row: DbWorkOutputArtifactRow): WorkOutputArtifactRow {
  return {
    workItemId: row.work_item_id,
    artifactKind: row.artifact_kind,
    headSha: row.head_sha,
    inputFingerprint: row.input_fingerprint,
    payloadHash: row.payload_hash,
    envelope: row.envelope,
    encodedBytes: row.encoded_bytes,
    leaseEpoch: row.lease_epoch == null ? null : Number(row.lease_epoch),
    attemptCount: row.attempt_count,
  };
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function workOutputInputFingerprint(parts: Record<string, unknown>): string {
  return sha256Hex(JSON.stringify(parts));
}

function leaseEpochOf(fence: WriteFence): number | null {
  return fence.kind === "lease" ? fence.epoch : null;
}

function redactArtifactValue(value: unknown): unknown {
  if (typeof value === "string") return redactOutboundSecrets(value);
  if (Array.isArray(value)) return value.map(redactArtifactValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = redactArtifactValue(entry);
    }
    return out;
  }
  return value;
}

export function redactWorkOutputArtifactPayload<T extends Record<string, unknown>>(payload: T): T {
  return redactArtifactValue(payload) as T;
}

export async function saveWorkOutputArtifact(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly artifactKind: WorkOutputArtifactKind;
    readonly headSha: string;
    readonly inputFingerprint: string;
    readonly payload: Record<string, unknown>;
    readonly preEncodedEnvelope?: string;
    readonly fence: WriteFence;
    readonly attemptCount: number;
  },
): Promise<WorkOutputArtifactRow | null> {
  const envelope = params.preEncodedEnvelope ?? JSON.stringify(redactArtifactValue(params.payload));
  const encodedBytes = Buffer.byteLength(envelope, "utf8");
  if (encodedBytes > WORK_OUTPUT_ARTIFACT_MAX_BYTES) {
    logWarn("work_output_artifact_oversized", {
      workItemId: params.workItemId,
      artifactKind: params.artifactKind,
      encodedBytes,
      maxBytes: WORK_OUTPUT_ARTIFACT_MAX_BYTES,
    });
    return null;
  }
  const payloadHash = sha256Hex(envelope);
  const leaseEpoch = leaseEpochOf(params.fence);

  const row = await fencedWrite(
    client,
    params.workItemId,
    params.fence,
    { before: true, rejected: (result) => result == null },
    async () => {
      if (leaseEpoch != null) {
        return queryOne<DbWorkOutputArtifactRow>(
          client,
          `INSERT INTO work_output_artifacts (
             work_item_id, artifact_kind, head_sha, input_fingerprint,
             payload_hash, envelope, lease_epoch, attempt_count, updated_at
           )
           SELECT $1, $2, $3, $4, $5, $6, $7, $8, now()
            WHERE EXISTS (
              SELECT 1
                FROM pr_actor_leases l
               WHERE l.work_item_id = $1
                 AND l.lease_epoch = $7
                 AND l.expires_at > now()
            )
           ON CONFLICT (work_item_id, artifact_kind) DO UPDATE
             SET head_sha = EXCLUDED.head_sha,
                 input_fingerprint = EXCLUDED.input_fingerprint,
                 payload_hash = EXCLUDED.payload_hash,
                 envelope = EXCLUDED.envelope,
                 lease_epoch = EXCLUDED.lease_epoch,
                 attempt_count = EXCLUDED.attempt_count,
                 updated_at = now()
           WHERE (
             work_output_artifacts.lease_epoch IS NULL
             OR work_output_artifacts.lease_epoch <= EXCLUDED.lease_epoch
           )
             AND EXISTS (
               SELECT 1
                 FROM pr_actor_leases l
                WHERE l.work_item_id = $1
                  AND l.lease_epoch = $7
                  AND l.expires_at > now()
             )
           RETURNING work_item_id, artifact_kind, head_sha, input_fingerprint,
                     payload_hash, envelope, encoded_bytes, lease_epoch, attempt_count`,
          [
            params.workItemId,
            params.artifactKind,
            params.headSha,
            params.inputFingerprint,
            payloadHash,
            envelope,
            leaseEpoch,
            params.attemptCount,
          ],
        );
      }
      return queryOne<DbWorkOutputArtifactRow>(
        client,
        `INSERT INTO work_output_artifacts (
           work_item_id, artifact_kind, head_sha, input_fingerprint,
           payload_hash, envelope, lease_epoch, attempt_count, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, now())
         ON CONFLICT (work_item_id, artifact_kind) DO UPDATE
           SET head_sha = EXCLUDED.head_sha,
               input_fingerprint = EXCLUDED.input_fingerprint,
               payload_hash = EXCLUDED.payload_hash,
               envelope = EXCLUDED.envelope,
               lease_epoch = NULL,
               attempt_count = EXCLUDED.attempt_count,
               updated_at = now()
         RETURNING work_item_id, artifact_kind, head_sha, input_fingerprint,
                   payload_hash, envelope, encoded_bytes, lease_epoch, attempt_count`,
        [
          params.workItemId,
          params.artifactKind,
          params.headSha,
          params.inputFingerprint,
          payloadHash,
          envelope,
          params.attemptCount,
        ],
      );
    },
  );
  return row ? mapRow(row) : null;
}

export async function getWorkOutputArtifact(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly artifactKind: WorkOutputArtifactKind;
    readonly fence: WriteFence;
  },
): Promise<WorkOutputArtifactRow | null> {
  const leaseEpoch = leaseEpochOf(params.fence);
  if (leaseEpoch != null) {
    await assertPrActorLeaseHeld(client, params.workItemId, leaseEpoch);
  }
  const row = await queryOne<DbWorkOutputArtifactRow>(
    client,
    `SELECT work_item_id, artifact_kind, head_sha, input_fingerprint,
            payload_hash, envelope, encoded_bytes, lease_epoch, attempt_count
       FROM work_output_artifacts
      WHERE work_item_id = $1
        AND artifact_kind = $2`,
    [params.workItemId, params.artifactKind],
  );
  if (row == null) return null;
  const mapped = mapRow(row);
  if (leaseEpoch != null && mapped.leaseEpoch != null && mapped.leaseEpoch > leaseEpoch) {
    await assertPrActorLeaseHeld(client, params.workItemId, leaseEpoch);
    return null;
  }
  return mapped;
}

export async function deleteWorkOutputArtifact(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly artifactKind: WorkOutputArtifactKind;
    readonly fence: WriteFence;
  },
): Promise<boolean> {
  const leaseEpoch = leaseEpochOf(params.fence);
  const deleted = await fencedWrite(
    client,
    params.workItemId,
    params.fence,
    { before: true },
    async () => {
      if (leaseEpoch != null) {
        const res = await client.query(
          `DELETE FROM work_output_artifacts
            WHERE work_item_id = $1
              AND artifact_kind = $2
              AND (lease_epoch IS NULL OR lease_epoch <= $3)
              AND EXISTS (
                SELECT 1
                  FROM pr_actor_leases l
                 WHERE l.work_item_id = $1
                   AND l.lease_epoch = $3
                   AND l.expires_at > now()
              )`,
          [params.workItemId, params.artifactKind, leaseEpoch],
        );
        return (res.rowCount ?? 0) > 0;
      }
      const res = await client.query(
        `DELETE FROM work_output_artifacts
          WHERE work_item_id = $1
            AND artifact_kind = $2`,
        [params.workItemId, params.artifactKind],
      );
      return (res.rowCount ?? 0) > 0;
    },
  );
  return deleted;
}

export async function incrementWorkOutputArtifactAttempt(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly artifactKind: WorkOutputArtifactKind;
    readonly fence: WriteFence;
  },
): Promise<number | null> {
  const leaseEpoch = leaseEpochOf(params.fence);
  const row = await fencedWrite(
    client,
    params.workItemId,
    params.fence,
    { before: true },
    async () => {
      if (leaseEpoch != null) {
        return queryOne<{ attempt_count: number }>(
          client,
          `UPDATE work_output_artifacts
              SET attempt_count = attempt_count + 1,
                  updated_at = now()
            WHERE work_item_id = $1
              AND artifact_kind = $2
              AND (lease_epoch IS NULL OR lease_epoch <= $3)
              AND EXISTS (
                SELECT 1
                  FROM pr_actor_leases l
                 WHERE l.work_item_id = $1
                   AND l.lease_epoch = $3
                   AND l.expires_at > now()
              )
            RETURNING attempt_count`,
          [params.workItemId, params.artifactKind, leaseEpoch],
        );
      }
      return queryOne<{ attempt_count: number }>(
        client,
        `UPDATE work_output_artifacts
            SET attempt_count = attempt_count + 1,
                updated_at = now()
          WHERE work_item_id = $1
            AND artifact_kind = $2
          RETURNING attempt_count`,
        [params.workItemId, params.artifactKind],
      );
    },
  );
  return row ? row.attempt_count : null;
}
