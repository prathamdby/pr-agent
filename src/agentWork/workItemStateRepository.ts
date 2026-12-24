import * as v from "valibot";
import { AppError, errorMessage } from "../errors/appError.ts";
import { fencedWrite, UNLEASED_WORK_TYPES, unleasedFence, type WriteFence } from "./writeFence.ts";
import type { Pool, PoolClient } from "pg";
import { inTransaction, queryOne } from "../db/postgres.ts";
import { logWarn } from "../evlog.ts";
import { sanitizeLogMessage } from "../security/redact.ts";
import {
  ASK_QUEUE,
  DESCRIPTION_QUEUE,
  isAnyReviewLens,
  LEGACY_REVIEW_LENSES,
  normalizeReviewLens,
  REVIEW_QUEUE,
  STALE_QUEUED_WORK_GRACE_SECONDS,
  TRIAGE_QUEUE,
  VERIFICATION_QUEUE,
  type AnyReviewLens,
} from "../settings/index.ts";
import type { WorkSource } from "../review/reviewSchema.ts";
import { isRecord, nonEmptyString } from "../util/typeGuards.ts";
import {
  WORK_QUEUES,
  type AgentWorkItem,
  type AgentWorkItemCore,
  type AskWorkPayload,
  type DescriptionWorkPayload,
  type ReviewWorkPayload,
  type StaleHeadReplacement,
  type StaleHeadReplacementState,
  type TriageWorkPayload,
  type VerificationWorkPayload,
  type WorkStatus,
  type WorkType,
} from "./types.ts";
import { lockPrActorLeaseForUpdate } from "./prActorLease.ts";

type AgentWorkRow = {
  id: string;
  webhook_event_id: string | null;
  type: WorkType;
  source: "auto" | "slash";
  status: WorkStatus;
  owner: string;
  repo: string;
  pr_number: number;
  installation_id: string;
  head_sha: string;
  review_lens: AnyReviewLens | "description" | "ask" | "triage" | "verification" | null;
  resource_key: string;
  attempt_count: number;
  payload: unknown;
  cancel_requested_at: Date | null;
};

function workItemRowBase(row: Omit<AgentWorkRow, "payload" | "type" | "source" | "review_lens">) {
  return {
    id: row.id,
    webhookEventId: row.webhook_event_id,
    status: row.status,
    owner: row.owner,
    repo: row.repo,
    prNumber: row.pr_number,
    installationId: Number(row.installation_id),
    headSha: row.head_sha,
    resourceKey: row.resource_key,
    attemptCount: row.attempt_count,
    cancelRequestedAt: row.cancel_requested_at,
  };
}

function invalidWorkItemRow(row: Omit<AgentWorkRow, "payload">, detail: string): never {
  throw new WorkItemPayloadValidationError(
    row.type,
    `Invalid ${row.type} work item ${row.id}: ${detail}`,
  );
}

function mapWorkItemCore(row: Omit<AgentWorkRow, "payload">): AgentWorkItemCore {
  const base = workItemRowBase(row);
  switch (row.type) {
    case "review": {
      if (row.review_lens == null) {
        invalidWorkItemRow(row, "missing review_lens");
      }
      if (!isAnyReviewLens(row.review_lens)) {
        invalidWorkItemRow(row, `invalid review_lens "${row.review_lens}"`);
      }
      return {
        ...base,
        type: "review",
        source: row.source,
        reviewLens: normalizeReviewLens(row.review_lens),
      };
    }
    case "ask": {
      if (row.source !== "slash") {
        invalidWorkItemRow(row, `expected source "slash", got "${row.source}"`);
      }
      return {
        ...base,
        type: "ask",
        source: "slash",
        reviewLens: null,
      };
    }
    case "description": {
      return {
        ...base,
        type: "description",
        source: row.source,
        reviewLens: null,
      };
    }
    case "triage": {
      if (row.source !== "slash") {
        invalidWorkItemRow(row, `expected source "slash", got "${row.source}"`);
      }
      return {
        ...base,
        type: "triage",
        source: "slash",
        reviewLens: null,
      };
    }
    case "verification": {
      return {
        ...base,
        type: "verification",
        source: row.source,
        reviewLens: null,
      };
    }
    default: {
      const exhaustive: never = row.type;
      throw new WorkItemPayloadValidationError(
        "review",
        `Unknown work item type: ${String(exhaustive)}`,
      );
    }
  }
}

function mapWorkItem(row: AgentWorkRow): AgentWorkItem {
  return attachWorkItemPayload(mapWorkItemCore(row), row.payload);
}

export async function getWorkItem(
  client: Pool | PoolClient,
  id: string,
): Promise<AgentWorkItem | null> {
  const row = await queryOne<AgentWorkRow>(
    client,
    `SELECT id, webhook_event_id, type, source, status, owner, repo, pr_number, installation_id, head_sha,
		        review_lens, resource_key, attempt_count, payload, cancel_requested_at
		   FROM agent_work_items
		  WHERE id = $1`,
    [id],
  );
  return row ? mapWorkItem(row) : null;
}

export async function getWorkItemCore(pool: Pool, id: string): Promise<AgentWorkItemCore | null> {
  const row = await queryOne<Omit<AgentWorkRow, "payload">>(
    pool,
    `SELECT id, webhook_event_id, type, source, status, owner, repo, pr_number, installation_id, head_sha,
		        review_lens, resource_key, attempt_count, cancel_requested_at
		   FROM agent_work_items
		  WHERE id = $1`,
    [id],
  );
  return row ? mapWorkItemCore(row) : null;
}

export async function getActiveReviewWorkItem(
  client: Pool | PoolClient,
  resourceKey: string,
): Promise<{ id: string } | null> {
  const result = await client.query<{ id: string }>(
    `SELECT id
       FROM agent_work_items
      WHERE resource_key = $1
        AND type = 'review'
        AND status IN ('queued', 'running')
      LIMIT 1`,
    [resourceKey],
  );
  return result.rows[0] ?? null;
}

export type QueuedLeaseWaiter = {
  readonly id: string;
  readonly installationId: number;
  readonly webhookEventId: string | null;
};

export async function findQueuedLeaseWaiter(
  db: Pool | PoolClient,
  params: {
    readonly resourceKey: string;
    readonly workType: WorkType;
    readonly excludeWorkItemId: string;
  },
): Promise<QueuedLeaseWaiter | null> {
  const row = await queryOne<{
    id: string;
    installation_id: string;
    webhook_event_id: string | null;
  }>(
    db,
    `SELECT w.id, w.installation_id, w.webhook_event_id
       FROM agent_work_items w
      WHERE w.resource_key = $1
        AND w.type = $2
        AND w.status = 'queued'
        AND w.attempt_count = 0
        AND w.cancel_requested_at IS NULL
        AND w.last_error IS NULL
        AND w.id <> $3
        AND EXISTS (
          SELECT 1
            FROM pgboss.job j
           WHERE j.name = $4
             AND j.singleton_key = w.id::text
             AND j.state IN ('created', 'retry')
        )
        AND NOT EXISTS (
          SELECT 1
            FROM pgboss.job j
           WHERE j.name = $4
             AND j.singleton_key IS NULL
             AND j.data->>'workItemId' = w.id::text
             AND j.state IN ('created', 'retry')
        )
      ORDER BY w.created_at ASC, w.id ASC
      LIMIT 1`,
    [params.resourceKey, params.workType, params.excludeWorkItemId, WORK_QUEUES[params.workType]],
  );
  if (!row) return null;
  return {
    id: row.id,
    installationId: Number(row.installation_id),
    webhookEventId: row.webhook_event_id,
  };
}

export type ReviewQueuePosition = {
  readonly position: number;
  readonly total: number;
};

export async function getReviewQueuePosition(
  pool: Pool,
  workItemId: string,
): Promise<ReviewQueuePosition | null> {
  const row = await queryOne<{ position: number; total: number }>(
    pool,
    `WITH target AS (
       SELECT id, created_at, resource_key
         FROM agent_work_items
        WHERE id = $1
          AND type = 'review'
          AND status = 'queued'
     ),
     queued AS (
       SELECT q.id, q.created_at
         FROM agent_work_items q
         JOIN target t ON q.resource_key = t.resource_key
        WHERE q.type = 'review'
          AND q.status = 'queued'
     )
     SELECT
       (SELECT COUNT(*)::int FROM queued q, target t
         WHERE (q.created_at, q.id) <= (t.created_at, t.id)) AS position,
       (SELECT COUNT(*)::int FROM queued) AS total
     FROM target`,
    [workItemId],
  );
  if (row == null) return null;
  const position = row.position;
  const total = row.total;
  if (
    !Number.isSafeInteger(position) ||
    !Number.isSafeInteger(total) ||
    position < 1 ||
    total < position
  ) {
    return null;
  }
  return { position, total };
}

export async function getWorkItemPayload(pool: Pool, id: string): Promise<unknown> {
  const row = await queryOne<{ payload: unknown }>(
    pool,
    "SELECT payload FROM agent_work_items WHERE id = $1",
    [id],
  );
  return row == null ? undefined : row.payload;
}

function sanitizeWorkError(error: unknown): string {
  return sanitizeLogMessage(errorMessage(error));
}

export type WorkClaim = {
  readonly createdAt: Date;
  readonly startedAt: Date;
  readonly attemptCount: number;
  readonly resumed: boolean;
};

export async function claimWorkForExecution(
  db: Pool | PoolClient,
  id: string,
  leaseEpoch?: number | null,
): Promise<WorkClaim | null> {
  const claimed = await transition(db, {
    selector: { id },
    lockPrior: { id },
    from: ["queued", "running"],
    to: "running",
    unlessCancelRequested: true,
    fence: typeof leaseEpoch === "number" ? { kind: "lease", epoch: leaseEpoch } : unleasedFence(),
    executionEpoch: leaseEpoch ?? null,
    returning: ["created_at", "started_at", "attempt_count", "prior_status"],
  });
  const row = claimed.rows[0];
  if (!row) return null;
  return {
    createdAt: row.created_at,
    startedAt: row.started_at,
    attemptCount: row.attempt_count,
    resumed: row.prior_status === "running",
  };
}

export type WorkAttemptResult =
  | { readonly kind: "started"; readonly claim: Omit<WorkClaim, "resumed"> }
  | { readonly kind: "exhausted"; readonly attemptCount: number }
  | { readonly kind: "unavailable" };

export async function beginWorkAttempt(
  pool: Pool,
  id: string,
  leaseEpoch: number | null,
  attemptLimit: number,
): Promise<WorkAttemptResult> {
  return inTransaction(pool, async (client) => {
    if (leaseEpoch != null) await lockPrActorLeaseForUpdate(client, id, leaseEpoch);
    const row = await queryOne<{
      status: WorkStatus;
      cancel_requested_at: Date | null;
      attempt_count: number;
      created_at: Date;
      started_at: Date;
    }>(
      client,
      `SELECT status, cancel_requested_at, attempt_count, created_at, started_at
         FROM agent_work_items WHERE id = $1 FOR UPDATE`,
      [id],
    );
    if (row == null || row.status !== "running" || row.cancel_requested_at != null) {
      return { kind: "unavailable" };
    }
    if (row.attempt_count >= attemptLimit) {
      return { kind: "exhausted", attemptCount: row.attempt_count };
    }
    await client.query(
      `UPDATE agent_work_items SET attempt_count = attempt_count + 1, updated_at = now()
         WHERE id = $1`,
      [id],
    );
    return {
      kind: "started",
      claim: {
        createdAt: row.created_at,
        startedAt: row.started_at,
        attemptCount: row.attempt_count + 1,
      },
    };
  });
}

export async function markWorkPublishDegraded(pool: Pool, id: string, leaseEpoch: number | null) {
  const result = await fencedWrite(pool, id, leaseEpoch, { before: false }, () =>
    pool.query(
      `UPDATE agent_work_items
		    SET payload = payload || '{"publishDegraded": true}'::jsonb,
		        updated_at = now()
		  WHERE id = $1
		    ${leaseFenceSql("agent_work_items.id", "$2")}`,
      [id, leaseEpoch],
    ),
  );
  if ((result.rowCount ?? 0) === 0) {
    logWarn("agent_work_publish_degraded_mark_rejected", {
      workItemId: id,
      leaseEpoch,
      rowCount: result.rowCount,
    });
  }
}

export async function markWorkCompleted(
  pool: Pool,
  id: string,
  leaseEpoch: number | null,
): Promise<boolean> {
  const result = await transition(pool, {
    selector: { id },
    from: ["running"],
    to: "completed",
    unlessCancelRequested: true,
    fence: typeof leaseEpoch === "number" ? { kind: "lease", epoch: leaseEpoch } : unleasedFence(),
  });
  return result.rowCount > 0;
}

export async function forceMarkRescheduledParentCompleted(
  pool: Pool,
  id: string,
  leaseEpoch: number,
): Promise<boolean> {
  const result = await transition(pool, {
    selector: { id },
    from: ["running", "queued"],
    to: "completed",
    unlessCancelRequested: true,
    keepCompletedAt: true,
    where: () => `AND ${STALE_HEAD_REPLACEMENT_ID_SQL} IS NOT NULL`,
    fence: { kind: "lease", epoch: leaseEpoch },
  });
  return result.rowCount > 0;
}

export async function updateRunningWorkHeadSha(
  pool: Pool,
  id: string,
  headSha: string,
  leaseEpoch: number | null,
): Promise<boolean> {
  const result = await fencedWrite(pool, id, leaseEpoch, { before: false }, () =>
    pool.query(
      `UPDATE agent_work_items
	    SET head_sha = $2,
	        updated_at = now()
	  WHERE id = $1
	    AND status = 'running'
	    AND cancel_requested_at IS NULL
	    ${leaseFenceSql("agent_work_items.id", "$3")}`,
      [id, headSha, leaseEpoch],
    ),
  );
  return (result.rowCount ?? 0) > 0;
}

export async function transitionCancelRequestedLostRunning(
  pool: Pool,
  row: { readonly id: string; readonly linked: boolean },
): Promise<boolean> {
  const result = await transition(pool, {
    selector: { id: row.id },
    from: ["running"],
    to: row.linked ? "superseded" : "cancelled",
    fence: unleasedFence(),
    where: () =>
      `AND w.cancel_requested_at IS NOT NULL
      ${lostRunningWorkLivenessSql("statement_timestamp()")}`,
  });
  return result.rowCount > 0;
}

export async function transitionCancelRequestedStaleQueued(
  pool: Pool,
  row: { readonly id: string; readonly linked: boolean; readonly type: WorkType },
): Promise<boolean> {
  const result = await transition(pool, {
    selector: { id: row.id },
    from: ["queued"],
    to: row.linked ? "superseded" : "cancelled",
    fence: unleasedFence(),
    where: () =>
      `AND w.cancel_requested_at IS NOT NULL
      ${row.type === "ask" ? liveQueueJobSql() : staleQueuedWorkLivenessSql("statement_timestamp()")}`,
  });
  return result.rowCount > 0;
}

async function markOrphanedWorkFailed(
  pool: Pool,
  id: string,
  status: "running" | "queued",
  lastError: "worker_lost" | "queue_delivery_lost",
  where: (bind: (value: unknown) => string, type: WorkType) => string,
): Promise<boolean> {
  const queryState = { protected: false };
  try {
    return await inTransaction(pool, async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL statement_timeout = '1000ms'");
      await client.query("SET LOCAL idle_in_transaction_session_timeout = '1000ms'");
      const target = await queryOne<{ resource_key: string; type: WorkType }>(
        client,
        `SELECT resource_key, type FROM agent_work_items
          WHERE id = $1
            AND type IN ('review', 'description', 'triage', 'verification', 'ask')
            AND status = $2 AND cancel_requested_at IS NULL`,
        [id, status],
      );
      if (!target) return false;

      queryState.protected = true;
      const unleased = (UNLEASED_WORK_TYPES as readonly string[]).includes(target.type);
      if (!unleased) {
        const leaseSql = `SELECT 1 FROM pr_actor_leases
          WHERE resource_key = $1 AND work_type = $2 FOR UPDATE NOWAIT`;
        const lease = await client.query(leaseSql, [target.resource_key, target.type]);
        if (lease.rows.length === 0) {
          await client.query("LOCK TABLE pr_actor_leases IN SHARE MODE NOWAIT");
          await client.query(leaseSql, [target.resource_key, target.type]);
        }
      }
      await client.query("LOCK TABLE pgboss.job IN SHARE MODE NOWAIT");
      await client.query("LOCK TABLE agent_work_items IN ROW EXCLUSIVE MODE NOWAIT");
      const locked = await client.query(
        `SELECT id FROM agent_work_items
          WHERE id = $1 AND resource_key = $2 AND type = $3 FOR UPDATE NOWAIT`,
        [id, target.resource_key, target.type],
      );
      if (locked.rows.length === 0) {
        queryState.protected = false;
        return false;
      }
      const result = await transition(client, {
        selector: { id, resourceKey: target.resource_key, type: target.type },
        from: [status],
        to: "failed",
        unlessCancelRequested: true,
        lastError,
        where: (bind) => where(bind, target.type),
        fence: unleasedFence(),
      });
      queryState.protected = false;
      return result.rowCount > 0;
    });
  } catch (error) {
    if (
      queryState.protected &&
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "55P03" || error.code === "57014")
    ) {
      return false;
    }
    throw error;
  }
}

export async function markLostRunningWorkFailed(
  pool: Pool,
  id: string,
  minAgeSeconds: number,
): Promise<boolean> {
  return markOrphanedWorkFailed(
    pool,
    id,
    "running",
    "worker_lost",
    (bind) =>
      `AND w.type IN ('review', 'description', 'triage', 'verification', 'ask')
            AND w.started_at IS NOT NULL
            AND w.started_at < statement_timestamp() - (${bind(minAgeSeconds)} * interval '1 second')
            ${lostRunningWorkLivenessSql("statement_timestamp()")}`,
  );
}

export async function markStaleQueuedWorkFailed(pool: Pool, id: string): Promise<boolean> {
  return markOrphanedWorkFailed(
    pool,
    id,
    "queued",
    "queue_delivery_lost",
    (bind, type) =>
      `AND w.type IN ('review', 'description', 'triage', 'verification', 'ask')
            AND w.created_at < statement_timestamp() - (${bind(STALE_QUEUED_WORK_GRACE_SECONDS)} * interval '1 second')
            ${type === "ask" ? liveQueueJobSql() : staleQueuedWorkLivenessSql("statement_timestamp()")}`,
  );
}

export async function markWorkFailed(
  pool: Pool,
  id: string,
  error: unknown,
  leaseEpoch?: number | null,
): Promise<boolean> {
  const result = await transition(pool, {
    selector: { id },
    from: ["running"],
    to: "failed",
    unlessCancelRequested: true,
    lastError: sanitizeWorkError(error),
    fence: typeof leaseEpoch === "number" ? { kind: "lease", epoch: leaseEpoch } : unleasedFence(),
  });
  return result.rowCount > 0;
}

export async function markQueuedWorkCancelled(
  pool: Pool,
  id: string,
  error: unknown,
): Promise<boolean> {
  const cancel = {
    selector: { id },
    to: "cancelled" as const,
    requestCancel: true,
    lastError: sanitizeWorkError(error),
    fence: unleasedFence(),
  };
  if ((await transition(pool, { ...cancel, from: ["queued"] })).rowCount > 0) return true;

  type CancellationTarget = { status: WorkStatus; execution_epoch: string | number | null };
  const targetSql = "SELECT status, execution_epoch FROM agent_work_items WHERE id = $1";
  let target = await queryOne<CancellationTarget>(pool, targetSql, [id]);
  if (!target) return false;
  if (target.status === "cancelled") return true;
  const observedEpoch = Number(target.execution_epoch);
  if (target.status === "queued") {
    const queuedEpoch = target.execution_epoch;
    const retry = await transition(pool, {
      ...cancel,
      from: ["queued"],
      where: (bind) => `AND w.execution_epoch IS NOT DISTINCT FROM ${bind(queuedEpoch)}::bigint`,
      fence: unleasedFence(),
    });
    if (retry.rowCount > 0) return true;
    target = await queryOne<CancellationTarget>(pool, targetSql, [id]);
    if (!target) return false;
    if (observedEpoch > 0 && Number(target.execution_epoch) !== observedEpoch) return false;
    if (target.status === "cancelled") return true;
  }
  const epoch = observedEpoch > 0 ? observedEpoch : Number(target.execution_epoch);
  if (target.status !== "running" || !Number.isSafeInteger(epoch) || epoch <= 0) return false;
  return inTransaction(pool, async (client) => {
    await lockPrActorLeaseForUpdate(client, id, epoch);
    const cancelled = await transition(client, {
      ...cancel,
      from: ["queued", "running"],
      where: (bind) => `AND w.execution_epoch = ${bind(epoch)}`,
      fence: { kind: "lease", epoch },
    });
    if (cancelled.rowCount > 0) return true;
    const current = await queryOne<CancellationTarget>(client, targetSql, [id]);
    return current?.status === "cancelled" && Number(current.execution_epoch) === epoch;
  });
}

export async function markWorkRetrying(
  pool: Pool,
  id: string,
  error: unknown,
  leaseEpoch: number | null,
): Promise<boolean> {
  const result = await transition(pool, {
    selector: { id },
    from: ["running"],
    to: "queued",
    unlessCancelRequested: true,
    lastError: sanitizeWorkError(error),
    fence: typeof leaseEpoch === "number" ? { kind: "lease", epoch: leaseEpoch } : unleasedFence(),
  });
  return result.rowCount > 0;
}

export async function markWorkCancelled(
  pool: Pool,
  id: string,
  leaseEpoch?: number | null,
): Promise<boolean> {
  const result = await transition(pool, {
    selector: { id },
    from: ["queued", "running"],
    to: "cancelled",
    fence: typeof leaseEpoch === "number" ? { kind: "lease", epoch: leaseEpoch } : unleasedFence(),
  });
  return result.rowCount > 0;
}

export async function shouldSkipWork(
  pool: Pool,
  item: Pick<AgentWorkItem, "id">,
): Promise<boolean> {
  const row = await queryOne<{
    status: WorkStatus;
    cancel_requested_at: Date | null;
  }>(pool, "SELECT status, cancel_requested_at FROM agent_work_items WHERE id = $1", [item.id]);
  if (!row) return true;
  return (
    row.status === "superseded" || row.status === "cancelled" || row.cancel_requested_at != null
  );
}

export async function observeWorkCancelAndLease(
  pool: Pool,
  workItemId: string,
  leaseEpoch: number,
): Promise<{ readonly skip: boolean; readonly held: boolean }> {
  const row = await queryOne<{
    active: boolean;
    lease_held: boolean;
  }>(
    pool,
    `SELECT
       EXISTS (
         SELECT 1
           FROM agent_work_items
          WHERE id = $1
            AND status NOT IN ('superseded', 'cancelled')
            AND cancel_requested_at IS NULL
       ) AS active,
       EXISTS (
         SELECT 1
           FROM pr_actor_leases
          WHERE work_item_id = $1
            AND lease_epoch = $2
            AND expires_at > now()
       ) AS lease_held`,
    [workItemId, leaseEpoch],
  );
  return {
    skip: !(row?.active ?? false),
    held: row?.lease_held ?? false,
  };
}

export function liveQueueJobSql(): string {
  return `AND NOT EXISTS (
            SELECT 1 FROM pgboss.job j
             WHERE j.name = CASE w.type
               WHEN 'review' THEN '${REVIEW_QUEUE}'
               WHEN 'description' THEN '${DESCRIPTION_QUEUE}'
               WHEN 'triage' THEN '${TRIAGE_QUEUE}'
               WHEN 'verification' THEN '${VERIFICATION_QUEUE}'
               WHEN 'ask' THEN '${ASK_QUEUE}'
             END
               AND j.state IN ('created', 'active', 'retry')
               AND (
                 j.id = w.id
                 OR j.singleton_key = w.id::text
                 OR j.data @> jsonb_build_object('workItemId', w.id::text)
               )
          )`;
}

export function lostRunningWorkLivenessSql(
  clock: "$1::timestamptz" | "statement_timestamp()",
): string {
  return `AND NOT EXISTS (
            SELECT 1 FROM pr_actor_leases l
             WHERE l.work_item_id = w.id
               AND l.expires_at > ${clock}
          )
          ${liveQueueJobSql()}`;
}

export function staleQueuedWorkLivenessSql(
  clock: "$1::timestamptz" | "statement_timestamp()",
): string {
  return `AND CASE
            WHEN w.type = 'ask' THEN true
            ELSE NOT EXISTS (
              SELECT 1 FROM pr_actor_leases l
               WHERE l.resource_key = w.resource_key
                 AND l.work_type = w.type
                 AND l.work_item_id IS NOT NULL
                 AND l.expires_at > ${clock}
            )
          END
          ${liveQueueJobSql()}`;
}

export function leaseFenceSql(workItemIdColumn: string, epochParam: string): string {
  return `AND (${epochParam}::bigint IS NULL OR EXISTS (
	          SELECT 1 FROM pr_actor_leases l
	          WHERE l.work_item_id = ${workItemIdColumn} AND l.lease_epoch = ${epochParam}
	            AND l.expires_at > now()))`;
}

type TransitionRow = {
  readonly id: string;
  readonly source: WorkSource;
  readonly head_sha: string;
  readonly created_at: Date;
  readonly started_at: Date;
  readonly attempt_count: number;
  readonly payload: unknown;
  readonly execution_epoch: string | number | null;
  readonly prior_status: WorkStatus;
};

export type TransitionColumn = keyof TransitionRow;

type TransitionSelectorFields = {
  readonly resourceKey?: string;
  readonly type?: WorkType;
  readonly reviewLens?: string;
  readonly source?: WorkSource;
};

export type TransitionSelector =
  | (TransitionSelectorFields & { readonly id: string })
  | (TransitionSelectorFields & { readonly resourceKey: string; readonly type: WorkType })
  | (TransitionSelectorFields & {
      readonly resourceKey: string;
      readonly reviewLens: string;
      readonly source: WorkSource;
    });

export type TransitionSpec<K extends TransitionColumn> = {
  readonly selector: TransitionSelector;
  readonly from: readonly WorkStatus[];
  readonly to: WorkStatus;
  readonly unlessCancelRequested?: boolean;
  readonly fence: WriteFence;
  readonly where?: (bind: (value: unknown) => string) => string;
  readonly lastError?: string;
  readonly requestCancel?: boolean;
  readonly payloadPatch?: string;
  readonly executionEpoch?: number | null;
  readonly keepCompletedAt?: boolean;
  readonly lockPrior?: { readonly id: string };
  readonly returning?: readonly K[];
};

export type TransitionResult<K extends TransitionColumn> = {
  readonly rowCount: number;
  readonly rows: readonly Pick<TransitionRow, K>[];
};

const SELECTOR_COLUMNS = [
  ["id", "id"],
  ["resourceKey", "resource_key"],
  ["type", "type"],
  ["reviewLens", "review_lens"],
  ["source", "source"],
] as const;

function selectorValue(
  selector: TransitionSelector,
  key: (typeof SELECTOR_COLUMNS)[number][0],
): string | undefined {
  switch (key) {
    case "id":
      return "id" in selector ? selector.id : undefined;
    case "resourceKey":
      return selector.resourceKey;
    case "type":
      return "type" in selector ? selector.type : undefined;
    case "reviewLens":
      return "reviewLens" in selector ? selector.reviewLens : undefined;
    case "source":
      return "source" in selector ? selector.source : undefined;
    default:
      return undefined;
  }
}

const TARGET_STAMP: Record<WorkStatus, "started" | "completed" | "none"> = {
  queued: "none",
  running: "started",
  superseded: "none",
  cancelled: "completed",
  completed: "completed",
  failed: "completed",
};

function statusLiteral(status: WorkStatus): string {
  return `'${status}'`;
}

function statusPredicate(from: readonly WorkStatus[]): string {
  const [only, ...rest] = from;
  if (only != null && rest.length === 0) return `w.status = ${statusLiteral(only)}`;
  return `w.status IN (${from.map(statusLiteral).join(", ")})`;
}

export async function transition<K extends TransitionColumn = never>(
  db: Pool | PoolClient,
  spec: TransitionSpec<K>,
): Promise<TransitionResult<K>> {
  const params: unknown[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  const assignments = [`status = ${statusLiteral(spec.to)}`];
  const stamp = TARGET_STAMP[spec.to];
  if (stamp === "started") assignments.push("started_at = COALESCE(w.started_at, now())");
  if (spec.executionEpoch !== undefined) {
    assignments.push(
      `execution_epoch = COALESCE(${bind(spec.executionEpoch)}::bigint, w.execution_epoch)`,
    );
  }
  if (spec.requestCancel) {
    assignments.push("cancel_requested_at = COALESCE(w.cancel_requested_at, now())");
  }
  if (spec.lastError !== undefined) assignments.push(`last_error = ${bind(spec.lastError)}`);
  if (stamp === "completed") {
    assignments.push(
      spec.keepCompletedAt
        ? "completed_at = COALESCE(w.completed_at, now())"
        : "completed_at = now()",
    );
  }
  if (spec.payloadPatch !== undefined) {
    assignments.push(
      `payload = COALESCE(w.payload, '{}'::jsonb) || ${bind(spec.payloadPatch)}::jsonb`,
    );
  }
  assignments.push("updated_at = now()");

  let prior = "";
  let from = "";
  const predicates: string[] = [];
  if (spec.lockPrior) {
    prior = `WITH prior AS (
       SELECT id, status
       FROM agent_work_items
       WHERE id = ${bind(spec.lockPrior.id)}
       FOR UPDATE
     )
     `;
    from = "FROM prior";
    predicates.push("w.id = prior.id");
  }
  for (const [key, column] of SELECTOR_COLUMNS) {
    const value = selectorValue(spec.selector, key);
    if (value === undefined) continue;
    if (spec.lockPrior != null && key === "id" && value === spec.lockPrior.id) continue;
    predicates.push(`w.${column} = ${bind(value)}`);
  }
  predicates.push(statusPredicate(spec.from));
  if (spec.unlessCancelRequested) predicates.push("w.cancel_requested_at IS NULL");
  const extra = [
    spec.where?.(bind),
    spec.fence.kind === "lease" && spec.executionEpoch === undefined
      ? leaseFenceSql("w.id", bind(spec.fence.epoch))
      : undefined,
  ].filter((fragment) => fragment !== undefined);

  const returning = (spec.returning ?? []).map((column) =>
    column === "prior_status" ? "prior.status AS prior_status" : `w.${column}`,
  );
  const result = await db.query<Pick<TransitionRow, K>>(
    `${prior}UPDATE agent_work_items AS w
        SET ${assignments.join(",\n            ")}
       ${from}
      WHERE ${predicates.join("\n        AND ")}
        ${extra.join("\n        ")}${returning.length > 0 ? `\n    RETURNING ${returning.join(", ")}` : ""}`,
    params,
  );
  return {
    rowCount: result.rowCount ?? 0,
    rows: result.rows,
  };
}

export const STALE_HEAD_REPLACEMENT_ID_SQL = `COALESCE(
          payload->'staleHeadReplacement'->>'replacementWorkItemId',
          NULLIF(payload->>'staleHeadReplacementWorkItemId', '')
        )`;

function asReplacementState(value: unknown): StaleHeadReplacementState | undefined {
  return value === "pending-enqueue" || value === "enqueued" ? value : undefined;
}

export function normalizeStaleHeadReplacement(raw: {
  readonly staleHeadRescheduled?: unknown;
  readonly staleHeadReplacement?: unknown;
  readonly staleHeadReplacementWorkItemId?: unknown;
  readonly staleHeadReplacementEnqueued?: unknown;
}): StaleHeadReplacement | undefined {
  const nested = isRecord(raw.staleHeadReplacement) ? raw.staleHeadReplacement : undefined;
  const nestedId = nonEmptyString(nested?.replacementWorkItemId);
  const legacyId = nonEmptyString(raw.staleHeadReplacementWorkItemId);
  const replacementWorkItemId =
    nestedId ?? (raw.staleHeadRescheduled === true ? undefined : legacyId);
  if (!replacementWorkItemId) return undefined;
  const state =
    asReplacementState(nested?.state) ??
    (raw.staleHeadReplacementEnqueued === true ? "enqueued" : "pending-enqueue");
  return {
    replacementWorkItemId,
    state,
  };
}

const ReviewModeSchema = v.pipe(
  v.picklist(["review", ...LEGACY_REVIEW_LENSES]),
  v.transform(normalizeReviewLens),
);
const WorkSourceSchema = v.picklist(["auto", "slash"]);

const positiveInt = () => v.pipe(v.number(), v.integer(), v.gtValue(0));

const ReplyTargetSchema = v.variant("kind", [
  v.looseObject({
    kind: v.literal("prConversation"),
    prNumber: positiveInt(),
  }),
  v.looseObject({
    kind: v.literal("inlineReviewThread"),
    prNumber: positiveInt(),
    inReplyToCommentId: positiveInt(),
  }),
]);

const CodeAnchorSchema = v.looseObject({
  path: v.pipe(v.string(), v.minLength(1)),
  line: positiveInt(),
  startLine: v.optional(positiveInt()),
  side: v.optional(v.picklist(["LEFT", "RIGHT"])),
  diffHunk: v.optional(v.string()),
});

const AckTargetSchema = v.variant("kind", [
  v.looseObject({
    kind: v.literal("pr"),
    prNumber: positiveInt(),
  }),
  v.looseObject({
    kind: v.literal("issueComment"),
    commentId: positiveInt(),
  }),
  v.looseObject({
    kind: v.literal("reviewComment"),
    commentId: positiveInt(),
  }),
]);

const ReviewWorkPayloadFieldsSchema = v.looseObject({
  mode: ReviewModeSchema,
  source: WorkSourceSchema,
  repositorySizeKb: v.optional(v.number()),
  userSupplement: v.optional(v.string()),
  commenterId: v.optional(v.pipe(v.number(), v.integer())),
  ackTargets: v.optional(v.array(AckTargetSchema)),
  publishDegraded: v.optional(v.boolean()),
  staleHeadRescheduled: v.optional(v.boolean()),
  staleHeadReplacement: v.optional(v.unknown()),
  staleHeadReplacementWorkItemId: v.optional(v.unknown()),
  staleHeadReplacementEnqueued: v.optional(v.unknown()),
  pushFollowUp: v.optional(
    v.object({
      webhookEventId: v.pipe(v.string(), v.minLength(1)),
      replacementWorkItemId: v.optional(v.pipe(v.string(), v.minLength(1))),
      state: v.optional(v.picklist(["pending-enqueue", "enqueued"])),
    }),
  ),
  cancelAttribution: v.optional(
    v.variant("kind", [
      v.object({ kind: v.literal("user"), login: v.pipe(v.string(), v.minLength(1)) }),
      v.object({ kind: v.literal("merged") }),
      v.object({ kind: v.literal("closed") }),
    ]),
  ),
});

const ReviewWorkPayloadSchema = v.pipe(
  ReviewWorkPayloadFieldsSchema,
  v.transform((input) => {
    const {
      staleHeadReplacement: _nested,
      staleHeadReplacementWorkItemId: _legacyId,
      staleHeadReplacementEnqueued: _legacyEnqueued,
      ...rest
    } = input;
    const staleHeadReplacement = normalizeStaleHeadReplacement(input);
    return staleHeadReplacement === undefined ? rest : { ...rest, staleHeadReplacement };
  }),
);

const AskWorkPayloadSchema = v.looseObject({
  question: v.string(),
  replyTarget: ReplyTargetSchema,
  repositorySizeKb: v.optional(v.number()),
  codeAnchor: v.optional(CodeAnchorSchema),
  commenterId: v.optional(v.pipe(v.number(), v.integer())),
  commentId: positiveInt(),
  ackTargets: v.optional(v.array(AckTargetSchema)),
});

const DescriptionWorkPayloadSchema = v.looseObject({
  source: WorkSourceSchema,
  repositorySizeKb: v.optional(v.number()),
  userSupplement: v.optional(v.string()),
  commenterId: v.optional(v.pipe(v.number(), v.integer())),
  ackTargets: v.optional(v.array(AckTargetSchema)),
});

const TriageWorkPayloadFieldsSchema = v.looseObject({
  source: v.literal("slash"),
  repositorySizeKb: v.optional(v.number()),
  commenterId: v.optional(v.pipe(v.number(), v.integer())),
  commentId: positiveInt(),
  scope: v.picklist(["all", "thread"]),
  mode: v.optional(v.picklist(["apply", "preview", "bulk"])),
  excludeThreadRootCommentIds: v.optional(v.array(positiveInt())),
  threadAnchorCommentId: v.optional(positiveInt()),
  needsThreadRootResolution: v.optional(v.boolean()),
  replyTarget: ReplyTargetSchema,
  publishDegraded: v.optional(v.boolean()),
  ackTargets: v.optional(v.array(AckTargetSchema)),
  cancelAttribution: v.optional(
    v.variant("kind", [
      v.object({ kind: v.literal("user"), login: v.pipe(v.string(), v.minLength(1)) }),
      v.object({ kind: v.literal("merged") }),
      v.object({ kind: v.literal("closed") }),
    ]),
  ),
});

const TriageWorkPayloadSchema = v.pipe(
  TriageWorkPayloadFieldsSchema,
  v.transform((input) => ({
    ...input,
    mode: input.mode ?? "apply",
  })),
);

const VerificationTriggerKindSchema = v.picklist([
  "push",
  "thread_reply",
  "thread_resolved",
  "thread_unresolved",
  "slash",
]);

const VerificationWorkPayloadSchema = v.looseObject({
  source: WorkSourceSchema,
  repositorySizeKb: v.optional(v.number()),
  pushBeforeSha: v.optional(v.pipe(v.string(), v.minLength(1))),
  ackTargets: v.optional(v.array(AckTargetSchema)),
  publishDegraded: v.optional(v.boolean()),
  triggerKind: v.optional(VerificationTriggerKindSchema),
  targetThreadCommentIds: v.optional(v.array(v.pipe(v.number(), v.integer(), v.minValue(1)))),
});

export class WorkItemPayloadValidationError extends AppError {
  readonly workType: WorkType;

  constructor(workType: WorkType, message: string) {
    super({
      domain: "agent_work",
      kind: "invalid_payload",
      message,
      context: { workType },
    });
    this.name = "WorkItemPayloadValidationError";
    this.workType = workType;
  }
}

function parseWithSchema<T>(
  workType: WorkType,
  schema: v.GenericSchema<unknown, T>,
  raw: unknown,
): T {
  const result = v.safeParse(schema, raw);
  if (!result.success) {
    const issue = result.issues[0];
    const detail = `${v.getDotPath(issue) ?? "(root)"}: ${issue.message}`;
    throw new WorkItemPayloadValidationError(
      workType,
      `Invalid ${workType} work item payload: ${detail}`,
    );
  }
  return result.output;
}

export function parseWorkItemPayload(type: "review", raw: unknown): ReviewWorkPayload;
export function parseWorkItemPayload(type: "ask", raw: unknown): AskWorkPayload;
export function parseWorkItemPayload(type: "description", raw: unknown): DescriptionWorkPayload;
export function parseWorkItemPayload(type: "triage", raw: unknown): TriageWorkPayload;
export function parseWorkItemPayload(type: "verification", raw: unknown): VerificationWorkPayload;
export function parseWorkItemPayload(
  type: WorkType,
  raw: unknown,
):
  | ReviewWorkPayload
  | AskWorkPayload
  | DescriptionWorkPayload
  | TriageWorkPayload
  | VerificationWorkPayload;
export function parseWorkItemPayload(
  type: WorkType,
  raw: unknown,
):
  | ReviewWorkPayload
  | AskWorkPayload
  | DescriptionWorkPayload
  | TriageWorkPayload
  | VerificationWorkPayload {
  switch (type) {
    case "review":
      return parseWithSchema(type, ReviewWorkPayloadSchema, raw);
    case "ask":
      return parseWithSchema(type, AskWorkPayloadSchema, raw);
    case "description":
      return parseWithSchema(type, DescriptionWorkPayloadSchema, raw);
    case "triage":
      return parseWithSchema(type, TriageWorkPayloadSchema, raw);
    case "verification":
      return parseWithSchema(type, VerificationWorkPayloadSchema, raw);
    default: {
      const exhaustive: never = type;
      throw new WorkItemPayloadValidationError(
        "review",
        `Unknown work item type: ${String(exhaustive)}`,
      );
    }
  }
}

export function attachWorkItemPayload<T extends WorkType>(
  core: Extract<AgentWorkItemCore, { type: T }>,
  raw: unknown,
): Extract<AgentWorkItem, { type: T }>;
export function attachWorkItemPayload(core: AgentWorkItemCore, raw: unknown): AgentWorkItem;
export function attachWorkItemPayload(core: AgentWorkItemCore, raw: unknown): AgentWorkItem {
  switch (core.type) {
    case "review":
      return {
        ...core,
        payload: parseWorkItemPayload("review", raw),
      };
    case "ask":
      return {
        ...core,
        payload: parseWorkItemPayload("ask", raw),
      };
    case "description":
      return {
        ...core,
        payload: parseWorkItemPayload("description", raw),
      };
    case "triage":
      return {
        ...core,
        payload: parseWorkItemPayload("triage", raw),
      };
    case "verification":
      return {
        ...core,
        payload: parseWorkItemPayload("verification", raw),
      };
    default: {
      const exhaustive: never = core;
      throw new WorkItemPayloadValidationError(
        "review",
        `Unknown work item core: ${String(exhaustive)}`,
      );
    }
  }
}
