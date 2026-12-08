import { fencedWrite } from "./fencedWrite.ts";
import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { AppErrorCode } from "../errors/appErrorCodes.ts";
import { AppError } from "../errors/appError.ts";
import { queryOne } from "../db/postgres.ts";

export type OperationIntentStatus = "pending" | "reconciled" | "failed" | "outcome_unknown";
export type OperationIntentRow = {
  readonly id: string;
  readonly workItemId: string;
  readonly operationKey: string;
  readonly mutationKind: string;
  readonly status: OperationIntentStatus;
  readonly publishRecordId: string | null;
  readonly leaseEpoch?: number | null;
  readonly detail: Record<string, unknown>;
};

type RetainedDescriptionLookup = {
  readonly workItemId: string;
  readonly operationKey: string;
  readonly parentOperationKey?: string;
  readonly operationMarker?: string;
};

export type RetainedDescriptionSurfaceIdentity = {
  readonly operationKey: string;
  readonly inputHash: string;
};

export function selectRetainedDescriptionSurfaceIdentity(
  rows: readonly {
    readonly operation_key: string;
    readonly detail: Record<string, unknown>;
  }[],
  params: RetainedDescriptionLookup,
) {
  const retained = rows[0];
  if (retained == null)
    return ((pinnedReturn: RetainedDescriptionSurfaceIdentity | null) => pinnedReturn)(null);
  const inputHash = retained.detail.inputHash;
  const prefix =
    params.parentOperationKey == null
      ? "pr-surface:publishDescription:"
      : `${params.parentOperationKey}:surface:publishDescription:`;
  if (
    rows.length !== 1 ||
    (retained.detail.parentOperationKey ?? undefined) !== params.parentOperationKey ||
    (retained.detail.operationMarker ?? undefined) !== params.operationMarker ||
    typeof inputHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(inputHash) ||
    retained.operation_key !== `${prefix}${inputHash}` ||
    (!params.operationMarker && retained.operation_key !== params.operationKey)
  ) {
    throw new AppError({
      domain: "operation_intent",
      kind: "description_identity_conflict",
      message: "Retained description mutation identity is ambiguous or cannot be proved",
      context: { workItemId: params.workItemId, operationKey: params.operationKey },
    });
  }
  return ((pinnedReturn: RetainedDescriptionSurfaceIdentity | null) => pinnedReturn)({
    operationKey: retained.operation_key,
    inputHash,
  });
}

export async function findRetainedDescriptionSurfaceIdentity(
  client: Pool | PoolClient,
  params: RetainedDescriptionLookup,
) {
  const { rows } = await client.query<{
    operation_key: string;
    detail: Record<string, unknown>;
  }>(
    `SELECT operation_key, detail
       FROM operation_intents
      WHERE work_item_id = $1
        AND mutation_kind = 'github.pr_surface.publishDescription'
        AND detail->>'surfaceMethod' = 'publishDescription'
        AND detail->>'parentOperationKey' IS NOT DISTINCT FROM $2::text
        AND detail->>'operationMarker' IS NOT DISTINCT FROM $3::text
      LIMIT 2`,
    [params.workItemId, params.parentOperationKey ?? null, params.operationMarker ?? null],
  );
  return ((
    pinnedReturn:
      | (RetainedDescriptionSurfaceIdentity | null)
      | Promise<RetainedDescriptionSurfaceIdentity | null>,
  ) => pinnedReturn)(selectRetainedDescriptionSurfaceIdentity(rows, params));
}

export async function persistOperationIntent(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly operationKey: string;
    readonly mutationKind: string;
    readonly leaseEpoch?: number | null;
    readonly detail?: Record<string, unknown>;
  },
) {
  const id = crypto.randomUUID();
  const row = await fencedWrite(
    client,
    params.workItemId,
    params.leaseEpoch,
    { before: true, rejected: (written) => written == null },
    () =>
      queryOne<{
        id: string;
        work_item_id: string;
        operation_key: string;
        mutation_kind: string;
        status: OperationIntentStatus;
        publish_record_id: string | null;
        lease_epoch: string | number | null;
        detail: Record<string, unknown>;
      }>(
        client,
        `INSERT INTO operation_intents (
       id, work_item_id, operation_key, mutation_kind, status, lease_epoch, detail
     )
     SELECT $1, $2, $3, $4, 'pending', $5, $6::jsonb
      WHERE $5::bigint IS NULL
         OR EXISTS (
              SELECT 1
                FROM pr_actor_leases
               WHERE work_item_id = $2
                 AND lease_epoch = $5
                 AND expires_at > now()
            )
     ON CONFLICT (work_item_id, operation_key) DO UPDATE SET
       lease_epoch = COALESCE(EXCLUDED.lease_epoch, operation_intents.lease_epoch),
       updated_at = now()
     WHERE $5::bigint IS NULL
        OR EXISTS (
             SELECT 1
               FROM pr_actor_leases
              WHERE work_item_id = EXCLUDED.work_item_id
                AND lease_epoch = $5
                AND expires_at > now()
           )
     RETURNING id, work_item_id, operation_key, mutation_kind, status, publish_record_id, lease_epoch, detail`,
        [
          id,
          params.workItemId,
          params.operationKey,
          params.mutationKind,
          params.leaseEpoch ?? null,
          JSON.stringify(params.detail ?? {}),
        ],
      ),
  );
  if (!row) {
    throw new AppError({
      domain: "operation_intent",
      kind: "persist_no_row",
      message: "persistOperationIntent returned no row",
      context: {
        workItemId: params.workItemId,
        operationKey: params.operationKey,
      },
    });
  }
  return ((pinnedReturn: OperationIntentRow | Promise<OperationIntentRow>) => pinnedReturn)(
    mapRow(row),
  );
}

export async function mergeOperationIntentDetail(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly operationKey: string;
    readonly leaseEpoch?: number | null;
    readonly detail: Record<string, unknown>;
  },
) {
  const row = await fencedWrite(
    client,
    params.workItemId,
    params.leaseEpoch,
    { before: true },
    () =>
      queryOne<{
        id: string;
        work_item_id: string;
        operation_key: string;
        mutation_kind: string;
        status: OperationIntentStatus;
        publish_record_id: string | null;
        lease_epoch: string | number | null;
        detail: Record<string, unknown>;
      }>(
        client,
        `UPDATE operation_intents
        SET status = CASE WHEN status = 'failed' THEN 'pending' ELSE status END,
            reconciled_at = CASE WHEN status = 'failed' THEN NULL ELSE reconciled_at END,
            lease_epoch = COALESCE($3::bigint, lease_epoch),
            detail = detail || $4::jsonb,
            updated_at = now()
      WHERE work_item_id = $1
        AND operation_key = $2
        AND status IN ('pending', 'failed')
        AND ($3::bigint IS NULL OR EXISTS (
          SELECT 1 FROM pr_actor_leases
           WHERE work_item_id = $1 AND lease_epoch = $3
             AND expires_at > now()
        ))
      RETURNING id, work_item_id, operation_key, mutation_kind, status, publish_record_id, lease_epoch, detail`,
        [
          params.workItemId,
          params.operationKey,
          params.leaseEpoch ?? null,
          JSON.stringify(params.detail),
        ],
      ),
  );
  return ((pinnedReturn: (OperationIntentRow | null) | Promise<OperationIntentRow | null>) =>
    pinnedReturn)(row ? mapRow(row) : null);
}

export async function releaseUnsentInFlightIntent(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly operationKey: string;
    readonly leaseEpoch: number;
  },
) {
  await queryOne(
    client,
    `UPDATE operation_intents
        SET detail = detail || jsonb_build_object('__mutating', false),
            updated_at = now()
      WHERE work_item_id = $1
        AND operation_key = $2
        AND status = 'pending'
        AND detail->'__mutating' = 'true'::jsonb
        AND NOT (detail ? '__result')
        AND detail->'__sendStarted' = 'false'::jsonb
        AND jsonb_typeof(detail->'__mutatingEpoch') = 'number'
        AND detail->'__mutatingEpoch' = to_jsonb($3::bigint)
      RETURNING id`,
    [params.workItemId, params.operationKey, params.leaseEpoch],
  );
}

export async function refuseInFlightOperationIntent(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly operationKey: string;
    readonly leaseEpoch: number;
    readonly errorCode: AppErrorCode;
    readonly errorMessage: string;
  },
) {
  await queryOne(
    client,
    `UPDATE operation_intents
        SET status = 'failed',
            detail = detail || jsonb_build_object(
              '__mutating', false,
              '__sendStarted', false,
              'errorCode', $4::text,
              'errorMessage', $5::text
            ),
            reconciled_at = now(),
            updated_at = now()
      WHERE work_item_id = $1
        AND operation_key = $2
        AND status = 'pending'
        AND detail->'__mutating' = 'true'::jsonb
        AND jsonb_typeof(detail->'__mutatingEpoch') = 'number'
        AND detail->'__mutatingEpoch' = to_jsonb($3::bigint)`,
    [
      params.workItemId,
      params.operationKey,
      params.leaseEpoch,
      params.errorCode,
      params.errorMessage,
    ],
  );
}

export async function findBlockingMutationIntent(
  client: Pool | PoolClient,
  params: { readonly workItemId: string; readonly operationKey: string },
) {
  const row = await queryOne<{
    id: string;
    work_item_id: string;
    operation_key: string;
    mutation_kind: string;
    status: OperationIntentStatus;
    publish_record_id: string | null;
    lease_epoch: string | number | null;
    detail: Record<string, unknown>;
  }>(
    client,
    `SELECT i.id, i.work_item_id, i.operation_key, i.mutation_kind, i.status,
            i.publish_record_id, i.lease_epoch, i.detail
       FROM operation_intents i
       JOIN agent_work_items owner_item ON owner_item.id = i.work_item_id
       JOIN agent_work_items caller ON caller.id = $1
      WHERE owner_item.resource_key = caller.resource_key
        AND owner_item.type = caller.type
        AND NOT (i.detail ? '__result')
        AND (
          (i.status = 'outcome_unknown'
           AND i.detail->>'unknownResolution' = 'terminal'
           AND i.operation_key = $2)
          OR (
            i.status = 'pending'
            AND i.detail->'__mutating' = 'true'::jsonb
            AND NOT (
              i.detail->'__sendStarted' = 'false'::jsonb
              AND i.detail ? '__mutatingEpoch'
              AND jsonb_typeof(i.detail->'__mutatingEpoch') = 'number'
              AND NOT EXISTS (
                SELECT 1
                  FROM pr_actor_leases armed
                 WHERE armed.resource_key = caller.resource_key
                   AND armed.work_type = caller.type
                   AND armed.lease_epoch = CASE
                         WHEN jsonb_typeof(i.detail->'__mutatingEpoch') = 'number'
                         THEN (i.detail->>'__mutatingEpoch')::bigint
                         ELSE NULL
                       END
                   AND armed.expires_at > now()
              )
            )
          )
        )
        AND (
          (i.work_item_id = $1 AND i.operation_key = $2)
          OR (
            i.work_item_id <> $1
            AND EXISTS (
              SELECT 1
                FROM pr_actor_leases live
               WHERE live.resource_key = caller.resource_key
                 AND live.work_type = caller.type
                 AND live.work_item_id = caller.id
                 AND live.expires_at > now()
            )
          )
        )
      ORDER BY (i.status = 'outcome_unknown') DESC, i.created_at ASC
      LIMIT 1`,
    [params.workItemId, params.operationKey],
  );
  return ((pinnedReturn: (OperationIntentRow | null) | Promise<OperationIntentRow | null>) =>
    pinnedReturn)(row ? mapRow(row) : null);
}

export async function reconcileOperationIntent(
  client: Pool | PoolClient,
  params: {
    readonly workItemId: string;
    readonly operationKey: string;
    readonly status: Exclude<OperationIntentStatus, "pending">;
    readonly publishRecordId?: string | null;
    readonly leaseEpoch?: number | null;
    readonly leaseHolderWorkItemId?: string;
    readonly detail?: Record<string, unknown>;
  },
) {
  const leaseHolderWorkItemId = params.leaseHolderWorkItemId ?? params.workItemId;
  type IntentSqlRow = {
    id: string;
    work_item_id: string;
    operation_key: string;
    mutation_kind: string;
    status: OperationIntentStatus;
    publish_record_id: string | null;
    lease_epoch: string | number | null;
    detail: Record<string, unknown>;
  };
  const row = await fencedWrite(
    client,
    leaseHolderWorkItemId,
    params.leaseEpoch,
    { before: true },
    async () => {
      const updated = await queryOne<IntentSqlRow>(
        client,
        `UPDATE operation_intents
        SET status = $3,
            publish_record_id = COALESCE($4::uuid, publish_record_id),
            lease_epoch = COALESCE($6::bigint, lease_epoch),
            detail = CASE
              WHEN $5::jsonb IS NULL THEN detail
              ELSE detail || $5::jsonb
            END,
            reconciled_at = now(),
            updated_at = now()
      WHERE work_item_id = $1
        AND operation_key = $2
        AND (
          status = 'pending'
          OR status = $3
          OR (status = 'outcome_unknown' AND $3 = 'reconciled')
        )
        AND ($6::bigint IS NULL OR EXISTS (
          SELECT 1 FROM pr_actor_leases
           WHERE work_item_id = $7 AND lease_epoch = $6
             AND expires_at > now()
        ))
      RETURNING id, work_item_id, operation_key, mutation_kind, status, publish_record_id, lease_epoch, detail`,
        [
          params.workItemId,
          params.operationKey,
          params.status,
          params.publishRecordId ?? null,
          params.detail ? JSON.stringify(params.detail) : null,
          params.leaseEpoch ?? null,
          leaseHolderWorkItemId,
        ],
      );
      if (updated != null) return updated;
      if (params.status !== "outcome_unknown" && params.status !== "failed") return null;
      const current = await queryOne<IntentSqlRow>(
        client,
        `SELECT id, work_item_id, operation_key, mutation_kind, status, publish_record_id, lease_epoch, detail
         FROM operation_intents
        WHERE work_item_id = $1
          AND operation_key = $2
          AND status = 'reconciled'`,
        [params.workItemId, params.operationKey],
      );
      return current;
    },
  );
  return ((pinnedReturn: (OperationIntentRow | null) | Promise<OperationIntentRow | null>) =>
    pinnedReturn)(row ? mapRow(row) : null);
}

export async function getOperationIntent(
  client: Pool | PoolClient,
  workItemId: string,
  operationKey: string,
) {
  const row = await queryOne<{
    id: string;
    work_item_id: string;
    operation_key: string;
    mutation_kind: string;
    status: OperationIntentStatus;
    publish_record_id: string | null;
    lease_epoch: string | number | null;
    detail: Record<string, unknown>;
  }>(
    client,
    `SELECT id, work_item_id, operation_key, mutation_kind, status, publish_record_id, lease_epoch, detail
       FROM operation_intents
      WHERE work_item_id = $1
        AND operation_key = $2
      LIMIT 1`,
    [workItemId, operationKey],
  );
  return ((pinnedReturn: (OperationIntentRow | null) | Promise<OperationIntentRow | null>) =>
    pinnedReturn)(row ? mapRow(row) : null);
}

export async function listPendingOperationIntents(client: Pool | PoolClient, workItemId: string) {
  const result = await client.query<{
    id: string;
    work_item_id: string;
    operation_key: string;
    mutation_kind: string;
    status: OperationIntentStatus;
    publish_record_id: string | null;
    lease_epoch: string | number | null;
    detail: Record<string, unknown>;
  }>(
    `SELECT id, work_item_id, operation_key, mutation_kind, status, publish_record_id, lease_epoch, detail
       FROM operation_intents
      WHERE work_item_id = $1
        AND status = 'pending'
      ORDER BY created_at ASC`,
    [workItemId],
  );
  return ((pinnedReturn: readonly OperationIntentRow[] | Promise<readonly OperationIntentRow[]>) =>
    pinnedReturn)(result.rows.map(mapRow));
}

function mapRow(row: {
  id: string;
  work_item_id: string;
  operation_key: string;
  mutation_kind: string;
  status: OperationIntentStatus;
  publish_record_id: string | null;
  lease_epoch: string | number | null;
  detail: Record<string, unknown>;
}) {
  return ((pinnedReturn: OperationIntentRow) => pinnedReturn)({
    id: row.id,
    workItemId: row.work_item_id,
    operationKey: row.operation_key,
    mutationKind: row.mutation_kind,
    status: row.status,
    publishRecordId: row.publish_record_id,
    leaseEpoch: row.lease_epoch == null ? null : Number(row.lease_epoch),
    detail: row.detail,
  });
}
