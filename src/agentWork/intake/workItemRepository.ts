import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import { pgBossDb } from "../../db/postgres.ts";
import { AppError } from "../../errors/appError.ts";
import type { ReviewMode, WorkSource } from "../../review/reviewSchema.ts";
import {
  ACK_QUEUE,
  ASK_QUEUE,
  DESCRIPTION_QUEUE,
  RETENTION_DELETE_BATCH_SIZE,
  REVIEW_QUEUE,
  reviewCancelLastError,
  TRIAGE_QUEUE,
  VERIFICATION_QUEUE,
  type ReviewCancelAttribution,
} from "../../settings/index.ts";
import { releasePrActorLeaseHeldByWorkItems } from "../prActorLease.ts";
import {
  installationGroupId,
  prResourceKey,
  type AckJobData,
  type AckTarget,
  type AskWorkPayload,
  type CodeAnchor,
  type DescriptionWorkPayload,
  type JobCorrelation,
  type PrRef,
  type ReplyTarget,
  type ReviewWorkPayload,
  type TriageMode,
  type TriageScope,
  type TriageWorkPayload,
  type VerificationTriggerKind,
  type VerificationWorkPayload,
  type WebhookHeaders,
} from "../types.ts";
import { parseWorkItemPayload } from "../workItemStateRepository.ts";
import { transition, type TransitionSelector } from "../workItemStateRepository.ts";
import { unleasedFence } from "../writeFence.ts";

export type ConflictAwareInsertResult =
  | { readonly created: true; readonly id: string }
  | { readonly created: false; readonly id: string };
export type SlashActiveWorkInsertResult = ConflictAwareInsertResult;

export type ReviewLifecycleObservation = {
  readonly state: "open" | "closed" | "merged";
  readonly observedAt: string;
};

export type AutoWorkSupersedeTarget =
  | { readonly kind: "review"; readonly resourceKey: string }
  | { readonly kind: "description"; readonly resourceKey: string }
  | { readonly kind: "triage"; readonly resourceKey: string }
  | { readonly kind: "verification"; readonly resourceKey: string };

export type AutoWorkLifecycleChange = {
  readonly id: string;
  readonly headSha: string;
  readonly source: WorkSource;
  readonly workType: AutoWorkSupersedeTarget["kind"];
  readonly lifecycleStatus: "superseded" | "cancel_requested";
};

export type CancelledActiveReview = {
  readonly id: string;
  readonly source: WorkSource;
  readonly headSha: string;
};

export type CancelledActiveTriage = CancelledActiveReview & {
  readonly ackTargets: readonly AckTarget[];
  readonly replyTarget: ReplyTarget;
};

type ApprovalTarget = {
  resource_key: string;
  owner: string;
  repo: string;
  pr_number: number;
  head_sha: string;
};

const SLASH_ACTIVE_PREDICATE = `source = 'slash'
  AND type IN ('review', 'description', 'triage')
  AND status IN ('queued', 'running')
  AND (payload->>'staleHeadRescheduled') IS DISTINCT FROM 'true'`;
const SLASH_ACTIVE_CONFLICT = `(resource_key, type, review_lens) WHERE ${SLASH_ACTIVE_PREDICATE}`;
const VERIFICATION_SLASH_CONFLICT = `(resource_key, type, review_lens) WHERE source = 'slash'
  AND type = 'verification' AND status IN ('queued', 'running')
  AND (payload->>'staleHeadRescheduled') IS DISTINCT FROM 'true'`;
const INSERT_COLS =
  "id, webhook_event_id, type, source, status, owner, repo, pr_number, installation_id, head_sha, review_lens, resource_key, priority, payload";
const INSERT_VALS = "$1, $2, $3, $4, 'queued', $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb";

const LEASED_QUEUE = {
  review: REVIEW_QUEUE,
  description: DESCRIPTION_QUEUE,
  triage: TRIAGE_QUEUE,
  verification: VERIFICATION_QUEUE,
} as const;

export function jobCorrelation(
  eventId: string,
  headers: Pick<WebhookHeaders, "delivery">,
): JobCorrelation {
  return { webhookEventId: eventId, delivery: headers.delivery };
}

async function requireSend(
  boss: PgBoss,
  queue: string,
  data: object,
  options: Parameters<PgBoss["send"]>[2],
) {
  if ((await boss.send(queue, data, options)) == null) {
    throw new AppError({
      domain: "agent_work",
      kind: "enqueue_failed",
      message: `pg-boss did not enqueue ${queue} job`,
      context: { queue },
    });
  }
}

export async function enqueueAck(boss: PgBoss, client: PoolClient, data: AckJobData) {
  await requireSend(boss, ACK_QUEUE, data, {
    db: pgBossDb(client),
    priority: 100,
    group: { id: installationGroupId(data.installationId) },
  });
}

export async function enqueueAskAckIdempotent(
  boss: PgBoss,
  client: PoolClient,
  data: AckJobData,
  webhookEventId: string,
): Promise<"enqueued" | "already_present"> {
  const id = await boss.send(ACK_QUEUE, data, {
    db: pgBossDb(client),
    id: webhookEventId,
    priority: 100,
    group: { id: installationGroupId(data.installationId) },
  });
  return id == null ? "already_present" : "enqueued";
}

export async function enqueueAsk(
  boss: PgBoss,
  client: PoolClient,
  ref: PrRef,
  workItemId: string,
  correlation: JobCorrelation,
): Promise<"enqueued" | "already_present"> {
  const id = await boss.send(
    ASK_QUEUE,
    { kind: "ask", workItemId, ...correlation },
    {
      db: pgBossDb(client),
      id: workItemId,
      priority: 50,
      group: { id: installationGroupId(ref.installationId) },
    },
  );
  return id == null ? "already_present" : "enqueued";
}

export async function enqueueLeasedWorkItem(
  boss: PgBoss,
  client: PoolClient,
  kind: keyof typeof LEASED_QUEUE,
  ref: PrRef,
  workItemId: string,
  correlation: JobCorrelation,
) {
  await requireSend(
    boss,
    LEASED_QUEUE[kind],
    { kind, workItemId, ...correlation },
    { db: pgBossDb(client), group: { id: installationGroupId(ref.installationId) } },
  );
}

export async function acquireAutoWorkIntakeLock(
  client: PoolClient,
  target: AutoWorkSupersedeTarget,
) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify(["auto_work_intake", target.kind, target.resourceKey]),
  ]);
}

export async function supersedeActiveAutoWork(
  client: PoolClient,
  target: AutoWorkSupersedeTarget,
  options?: { readonly preserveQueuedIds?: readonly string[] },
): Promise<{
  readonly supersededIds: readonly string[];
  readonly lifecycleChanges: readonly AutoWorkLifecycleChange[];
}> {
  await acquireAutoWorkIntakeLock(client, target);
  const preserve = options?.preserveQueuedIds ?? [];
  const selector: TransitionSelector =
    target.kind === "review"
      ? { resourceKey: target.resourceKey, reviewLens: "review", source: "auto" }
      : { resourceKey: target.resourceKey, type: target.kind, source: "auto" };
  const queued = await transition(client, {
    selector,
    from: ["queued"],
    to: "superseded",
    returning: ["id", "execution_epoch", "head_sha", "source"],
    fence: unleasedFence(),
    ...(preserve.length > 0
      ? { where: (bind) => `AND w.id <> ALL(${bind(preserve)}::uuid[])` }
      : {}),
  });
  const running = await transition(client, {
    selector,
    from: ["running"],
    to: "superseded",
    requestCancel: true,
    returning: ["id", "execution_epoch", "head_sha", "source"],
    fence: unleasedFence(),
  });
  const rows = [...queued.rows, ...running.rows];
  const holders = rows
    .map((r) => ({ workItemId: r.id, leaseEpoch: Number(r.execution_epoch ?? 0) }))
    .filter((h) => h.leaseEpoch > 0);
  await releasePrActorLeaseHeldByWorkItems(client, {
    resourceKey: target.resourceKey,
    workType: target.kind,
    holders,
  });
  return {
    supersededIds: rows.map((r) => r.id),
    lifecycleChanges: rows.map((r) => ({
      id: r.id,
      headSha: r.head_sha,
      source: r.source,
      workType: target.kind,
      lifecycleStatus: "superseded",
    })),
  };
}

export async function replaceAutoWorkItem(params: {
  readonly client: PoolClient;
  readonly target: AutoWorkSupersedeTarget;
  readonly createWorkItem: () => Promise<string>;
  readonly onlyIfActive?: boolean;
}) {
  const { supersededIds, lifecycleChanges } = await supersedeActiveAutoWork(
    params.client,
    params.target,
  );
  if (params.onlyIfActive && supersededIds.length === 0) {
    return { workItemId: null as string | null, supersededIds, lifecycleChanges };
  }
  const workItemId = await params.createWorkItem();
  if (supersededIds.length > 0) {
    await params.client.query(
      "UPDATE agent_work_items SET superseded_by = $1 WHERE id = ANY($2::uuid[])",
      [workItemId, supersededIds],
    );
  }
  return { workItemId, supersededIds, lifecycleChanges };
}

export async function loadReviewLifecycle(client: PoolClient, resourceKey: string) {
  const { rows } = await client.query<{ state: ReviewLifecycleObservation["state"] }>(
    "SELECT state FROM pr_review_lifecycle WHERE resource_key = $1",
    [resourceKey],
  );
  return rows[0];
}

export async function reviewLifecycleObservationAccepted(
  client: PoolClient,
  resourceKey: string,
  observation: ReviewLifecycleObservation,
): Promise<boolean> {
  const { rows } = await client.query<{ accepted: boolean }>(
    `SELECT NOT EXISTS (
       SELECT 1 FROM pr_review_lifecycle
       WHERE resource_key = $1
         AND NOT (state <> 'merged'
           AND ($3::timestamptz > observed_at
             OR ($3::timestamptz = observed_at
               AND ($2 = 'merged' OR ($2 = 'closed' AND state = 'open')))))
     ) AS accepted`,
    [resourceKey, observation.state, observation.observedAt],
  );
  return rows[0]?.accepted ?? false;
}

export async function recordReviewLifecycleObservation(
  client: PoolClient,
  resourceKey: string,
  observation: ReviewLifecycleObservation,
  webhookEventId: string,
): Promise<boolean> {
  const { rows } = await client.query<{ state: ReviewLifecycleObservation["state"] }>(
    `INSERT INTO pr_review_lifecycle (resource_key, state, observed_at, webhook_event_id)
     VALUES ($1, $2, $3::timestamptz, $4)
     ON CONFLICT (resource_key) DO UPDATE
       SET state = EXCLUDED.state, observed_at = EXCLUDED.observed_at,
           webhook_event_id = EXCLUDED.webhook_event_id, updated_at = now()
     WHERE pr_review_lifecycle.state <> 'merged'
       AND (EXCLUDED.observed_at > pr_review_lifecycle.observed_at
         OR (EXCLUDED.observed_at = pr_review_lifecycle.observed_at
           AND (EXCLUDED.state = 'merged'
             OR (EXCLUDED.state = 'closed' AND pr_review_lifecycle.state = 'open'))))
     RETURNING state`,
    [resourceKey, observation.state, observation.observedAt, webhookEventId],
  );
  return rows[0] != null;
}

export async function insertAwaitingApproval(
  client: PoolClient,
  ref: PrRef,
  eventId: string,
  workflowStartAdmits: boolean,
) {
  const { rows } = await client.query(
    `INSERT INTO pr_review_approvals
       (resource_key, owner, repo, pr_number, head_sha, state, webhook_event_id, workflow_start_admits)
     SELECT $1, $2, $3, $4, $5, 'awaiting', $6, $7
     WHERE NOT EXISTS (SELECT 1 FROM agent_work_items WHERE resource_key = $1 AND type = 'review')
     ON CONFLICT DO NOTHING RETURNING resource_key`,
    [
      prResourceKey(ref.owner, ref.repo, ref.prNumber),
      ref.owner,
      ref.repo,
      ref.prNumber,
      ref.headSha,
      eventId,
      workflowStartAdmits,
    ],
  );
  return rows.length > 0;
}

export async function moveAwaitingHead(client: PoolClient, resourceKey: string, headSha: string) {
  await client.query(
    "UPDATE pr_review_approvals SET head_sha = $2, updated_at = now() WHERE resource_key = $1 AND state = 'awaiting'",
    [resourceKey, headSha],
  );
}

export async function approveAwaiting(
  client: PoolClient,
  resourceKey: string,
  by: "workflow_run" | "pull_request_review" | "slash",
  headSha?: string,
) {
  const extra = by === "workflow_run" ? " AND workflow_start_admits" : "";
  const { rows } = await client.query<ApprovalTarget>(
    `UPDATE pr_review_approvals SET state = 'approved', approved_by = $2, updated_at = now()
      WHERE resource_key = $1 AND state = 'awaiting' AND ($3::text IS NULL OR head_sha = $3)${extra}
      RETURNING resource_key, owner, repo, pr_number, head_sha`,
    [resourceKey, by, headSha ?? null],
  );
  return rows[0] ?? null;
}

export async function reviewPushAdmitted(
  client: PoolClient,
  resourceKey: string,
): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM agent_work_items WHERE resource_key = $1 AND type = 'review'
     UNION ALL
     SELECT 1 FROM pr_review_approvals WHERE resource_key = $1 AND state = 'approved'
     LIMIT 1`,
    [resourceKey],
  );
  return rows.length > 0;
}

export async function loadAwaitingApproval(
  client: PoolClient,
  resourceKey: string,
  headSha?: string,
) {
  const { rows } = await client.query<ApprovalTarget & { workflow_start_admits: boolean }>(
    `SELECT resource_key, owner, repo, pr_number, head_sha, workflow_start_admits
       FROM pr_review_approvals
      WHERE resource_key = $1 AND state = 'awaiting' AND ($2::text IS NULL OR head_sha = $2)
      FOR UPDATE`,
    [resourceKey, headSha ?? null],
  );
  return rows[0] ?? null;
}

export async function withdrawAwaiting(client: PoolClient, resourceKey: string) {
  const { rows } = await client.query(
    "UPDATE pr_review_approvals SET state = 'withdrawn', updated_at = now() WHERE resource_key = $1 AND state = 'awaiting' RETURNING resource_key",
    [resourceKey],
  );
  return rows.length > 0;
}

export async function findAwaitingForHead(
  client: PoolClient,
  owner: string,
  repo: string,
  headSha: string,
) {
  const { rows } = await client.query<ApprovalTarget>(
    `SELECT resource_key, owner, repo, pr_number, head_sha FROM pr_review_approvals
      WHERE owner = $1 AND repo = $2 AND head_sha = $3 AND state = 'awaiting'`,
    [owner, repo, headSha],
  );
  return rows;
}

export async function canPublishApprovalNotice(
  client: PoolClient,
  resourceKey: string,
  state: "awaiting" | "withdrawn",
) {
  const { rows } = await client.query(
    `SELECT 1 FROM pr_review_approvals a
      WHERE a.resource_key = $1 AND a.state = $2
        AND NOT EXISTS (SELECT 1 FROM publish_records p WHERE p.resource_key = a.resource_key AND p.step = 'progress_comment')
        AND ($2 = 'awaiting' OR EXISTS (
          SELECT 1 FROM pr_review_lifecycle l WHERE l.resource_key = a.resource_key AND l.state IN ('closed', 'merged')
        ))`,
    [resourceKey, state],
  );
  return rows.length > 0;
}

export async function deleteExpiredReviewApprovals(pool: Pool, retentionSeconds: number) {
  let deleted = 0;
  for (;;) {
    const result = await pool.query(
      `DELETE FROM pr_review_approvals
        WHERE resource_key IN (
          SELECT resource_key FROM pr_review_approvals
           WHERE updated_at < now() - ($1::bigint * interval '1 second') LIMIT $2::int
        ) AND updated_at < now() - ($1::bigint * interval '1 second')`,
      [retentionSeconds, RETENTION_DELETE_BATCH_SIZE],
    );
    const batch = result.rowCount ?? 0;
    deleted += batch;
    if (batch < RETENTION_DELETE_BATCH_SIZE) return deleted;
  }
}

export async function transferProgressCommentOwnership(
  client: PoolClient,
  params: {
    readonly workItemId: string;
    readonly resourceKey: string;
    readonly reviewLens: ReviewMode;
  },
) {
  await client.query(
    `INSERT INTO publish_records (id, work_item_id, resource_key, review_lens, step, status, detail)
     VALUES ($1, $2, $3, $4, 'progress_comment', 'pending', '{"progressGeneration":0}'::jsonb)
     ON CONFLICT (resource_key, review_lens, step) WHERE review_lens <> 'ask' AND step <> 'check_run'
     DO UPDATE SET work_item_id = EXCLUDED.work_item_id, status = 'pending',
       detail = jsonb_set(
         COALESCE(publish_records.detail, '{}'::jsonb),
         '{progressGeneration}',
         to_jsonb(COALESCE((publish_records.detail->>'progressGeneration')::integer, 0) + 1),
         true
       ) - 'progressRevision',
       updated_at = now()
     WHERE publish_records.work_item_id IS DISTINCT FROM EXCLUDED.work_item_id`,
    [crypto.randomUUID(), params.workItemId, params.resourceKey, params.reviewLens],
  );
}

async function insertWorkItem(
  client: PoolClient,
  row: {
    readonly id: string;
    readonly webhookEventId: string;
    readonly type: "review" | "description" | "triage" | "verification" | "ask";
    readonly source: WorkSource;
    readonly ref: PrRef;
    readonly reviewLens: ReviewMode | null;
    readonly resourceKey: string;
    readonly priority: number;
    readonly payload: unknown;
    readonly conflict: "none" | "slash_active" | "slash_active_verification" | "ask_webhook";
  },
): Promise<ConflictAwareInsertResult> {
  const values = [
    row.id,
    row.webhookEventId,
    row.type,
    row.source,
    row.ref.owner,
    row.ref.repo,
    row.ref.prNumber,
    row.ref.installationId,
    row.ref.headSha,
    row.reviewLens,
    row.resourceKey,
    row.priority,
    JSON.stringify(row.payload),
  ];
  if (row.conflict === "none") {
    await client.query(
      `INSERT INTO agent_work_items (${INSERT_COLS}) VALUES (${INSERT_VALS})`,
      values,
    );
    return { created: true, id: row.id };
  }
  if (row.conflict === "ask_webhook") {
    const ins = await client.query<{ id: string }>(
      `INSERT INTO agent_work_items (${INSERT_COLS}) VALUES (${INSERT_VALS})
       ON CONFLICT (webhook_event_id) WHERE type = 'ask' AND webhook_event_id IS NOT NULL DO NOTHING
       RETURNING id`,
      values,
    );
    if (ins.rows[0]?.id) return { created: true, id: ins.rows[0].id };
    const existing = await client.query<{ id: string }>(
      "SELECT id FROM agent_work_items WHERE webhook_event_id = $1 AND type = 'ask' LIMIT 1",
      [row.webhookEventId],
    );
    if (!existing.rows[0]?.id) {
      throw new AppError({
        domain: "agent_work",
        kind: "ask_conflict_no_row",
        message: "ask work item conflict without existing row",
      });
    }
    return { created: false, id: existing.rows[0].id };
  }
  const target =
    row.conflict === "slash_active" ? SLASH_ACTIVE_CONFLICT : VERIFICATION_SLASH_CONFLICT;
  const res = await client.query<{ id: string; created: boolean }>(
    `INSERT INTO agent_work_items (${INSERT_COLS}) VALUES (${INSERT_VALS})
     ON CONFLICT ${target} DO UPDATE SET updated_at = agent_work_items.updated_at
     RETURNING id, (id = $1::uuid) AS created`,
    values,
  );
  const winner = res.rows[0];
  if (!winner) {
    throw new AppError({
      domain: "agent_work",
      kind: "slash_active_conflict_no_winner",
      message: "slash active resolution returned no work item",
    });
  }
  return winner.created ? { created: true, id: winner.id } : { created: false, id: winner.id };
}

type ReviewParams = {
  webhookEventId: string;
  ref: PrRef;
  priority?: number;
  userSupplement?: string;
  commenterId?: number;
  ackTargets?: readonly AckTarget[];
};
export async function createReviewWorkItem(
  client: PoolClient,
  params: ReviewParams & { source: "auto" },
): Promise<string>;
export async function createReviewWorkItem(
  client: PoolClient,
  params: ReviewParams & { source: "slash" },
): Promise<SlashActiveWorkInsertResult>;
export async function createReviewWorkItem(
  client: PoolClient,
  params: ReviewParams & { source: WorkSource },
): Promise<string | SlashActiveWorkInsertResult> {
  const resourceKey = prResourceKey(params.ref.owner, params.ref.repo, params.ref.prNumber);
  const payload: ReviewWorkPayload = {
    mode: "review",
    source: params.source,
    repositorySizeKb: params.ref.repositorySizeKb,
    userSupplement: params.userSupplement,
    commenterId: params.commenterId,
    ...(params.ackTargets != null ? { ackTargets: params.ackTargets } : {}),
  };
  const insert = await insertWorkItem(client, {
    id: crypto.randomUUID(),
    webhookEventId: params.webhookEventId,
    type: "review",
    source: params.source,
    ref: params.ref,
    reviewLens: "review",
    resourceKey,
    priority: params.priority ?? 0,
    payload,
    conflict: params.source === "slash" ? "slash_active" : "none",
  });
  if (insert.created) {
    await transferProgressCommentOwnership(client, {
      workItemId: insert.id,
      resourceKey,
      reviewLens: "review",
    });
  }
  return params.source === "slash" ? insert : insert.id;
}

type DescriptionParams = {
  webhookEventId: string;
  ref: PrRef;
  userSupplement?: string;
  commenterId?: number;
  ackTargets?: readonly AckTarget[];
};
export async function createDescriptionWorkItem(
  client: PoolClient,
  params: DescriptionParams & { source: "auto" },
): Promise<string>;
export async function createDescriptionWorkItem(
  client: PoolClient,
  params: DescriptionParams & { source: "slash" },
): Promise<SlashActiveWorkInsertResult>;
export async function createDescriptionWorkItem(
  client: PoolClient,
  params: DescriptionParams & { source: WorkSource },
): Promise<string | SlashActiveWorkInsertResult> {
  const insert = await insertWorkItem(client, {
    id: crypto.randomUUID(),
    webhookEventId: params.webhookEventId,
    type: "description",
    source: params.source,
    ref: params.ref,
    reviewLens: null,
    resourceKey: prResourceKey(params.ref.owner, params.ref.repo, params.ref.prNumber),
    priority: params.source === "slash" ? 50 : 0,
    payload: {
      source: params.source,
      repositorySizeKb: params.ref.repositorySizeKb,
      userSupplement: params.userSupplement,
      commenterId: params.commenterId,
      ...(params.ackTargets != null ? { ackTargets: params.ackTargets } : {}),
    } satisfies DescriptionWorkPayload,
    conflict: params.source === "slash" ? "slash_active" : "none",
  });
  return params.source === "slash" ? insert : insert.id;
}

export async function createTriageWorkItem(
  client: PoolClient,
  params: {
    webhookEventId: string;
    ref: PrRef;
    commentId: number;
    commenterId?: number;
    scope: TriageScope;
    mode?: TriageMode;
    excludeThreadRootCommentIds?: readonly number[];
    threadAnchorCommentId?: number;
    needsThreadRootResolution?: boolean;
    replyTarget: ReplyTarget;
    ackTargets?: readonly AckTarget[];
  },
): Promise<SlashActiveWorkInsertResult> {
  return insertWorkItem(client, {
    id: crypto.randomUUID(),
    webhookEventId: params.webhookEventId,
    type: "triage",
    source: "slash",
    ref: params.ref,
    reviewLens: null,
    resourceKey: prResourceKey(params.ref.owner, params.ref.repo, params.ref.prNumber),
    priority: 50,
    payload: {
      source: "slash",
      repositorySizeKb: params.ref.repositorySizeKb,
      commentId: params.commentId,
      commenterId: params.commenterId,
      scope: params.scope,
      ...(params.mode && params.mode !== "apply" ? { mode: params.mode } : {}),
      ...(params.excludeThreadRootCommentIds?.length
        ? { excludeThreadRootCommentIds: params.excludeThreadRootCommentIds }
        : {}),
      threadAnchorCommentId: params.threadAnchorCommentId,
      needsThreadRootResolution: params.needsThreadRootResolution,
      replyTarget: params.replyTarget,
      ...(params.ackTargets != null ? { ackTargets: params.ackTargets } : {}),
    } satisfies TriageWorkPayload,
    conflict: "slash_active",
  });
}

type VerificationParams = {
  webhookEventId: string;
  ref: PrRef;
  source?: WorkSource;
  pushBeforeSha?: string;
  ackTargets?: readonly AckTarget[];
  triggerKind?: VerificationTriggerKind;
  targetThreadCommentIds?: readonly number[];
};
export async function createVerificationWorkItem(
  client: PoolClient,
  params: VerificationParams & { source?: "auto" },
): Promise<string>;
export async function createVerificationWorkItem(
  client: PoolClient,
  params: VerificationParams & { source: "slash" },
): Promise<SlashActiveWorkInsertResult>;
export async function createVerificationWorkItem(
  client: PoolClient,
  params: VerificationParams & { source?: WorkSource },
): Promise<string | SlashActiveWorkInsertResult> {
  const source = params.source ?? "auto";
  const insert = await insertWorkItem(client, {
    id: crypto.randomUUID(),
    webhookEventId: params.webhookEventId,
    type: "verification",
    source,
    ref: params.ref,
    reviewLens: null,
    resourceKey: prResourceKey(params.ref.owner, params.ref.repo, params.ref.prNumber),
    priority: source === "slash" ? 50 : 0,
    payload: {
      source,
      repositorySizeKb: params.ref.repositorySizeKb,
      ...(params.pushBeforeSha != null ? { pushBeforeSha: params.pushBeforeSha } : {}),
      ...(params.ackTargets != null ? { ackTargets: params.ackTargets } : {}),
      ...(params.triggerKind != null ? { triggerKind: params.triggerKind } : {}),
      ...(params.targetThreadCommentIds != null && params.targetThreadCommentIds.length > 0
        ? { targetThreadCommentIds: [...new Set(params.targetThreadCommentIds)] }
        : {}),
    } satisfies VerificationWorkPayload,
    conflict: source === "slash" ? "slash_active_verification" : "none",
  });
  return source === "slash" ? insert : insert.id;
}

export async function createAskWorkItem(
  client: PoolClient,
  params: {
    workItemId?: string;
    webhookEventId: string;
    ref: PrRef;
    question: string;
    replyTarget: ReplyTarget;
    commentId: number;
    commenterId: number;
    codeAnchor?: CodeAnchor;
    ackTargets?: readonly AckTarget[];
  },
): Promise<ConflictAwareInsertResult> {
  return insertWorkItem(client, {
    id: params.workItemId ?? crypto.randomUUID(),
    webhookEventId: params.webhookEventId,
    type: "ask",
    source: "slash",
    ref: params.ref,
    reviewLens: null,
    resourceKey: prResourceKey(params.ref.owner, params.ref.repo, params.ref.prNumber),
    priority: 50,
    payload: {
      question: params.question,
      replyTarget: params.replyTarget,
      repositorySizeKb: params.ref.repositorySizeKb,
      commentId: params.commentId,
      commenterId: params.commenterId,
      codeAnchor: params.codeAnchor,
      ...(params.ackTargets != null ? { ackTargets: params.ackTargets } : {}),
    } satisfies AskWorkPayload,
    conflict: "ask_webhook",
  });
}

export async function fetchActiveVerificationWorkItem(
  client: PoolClient,
  resourceKey: string,
  statuses: readonly ("queued" | "running")[] = ["queued", "running"],
): Promise<{ id: string } | null> {
  const { rows } = await client.query<{ id: string }>(
    "SELECT id FROM agent_work_items WHERE resource_key = $1 AND type = 'verification' AND status = ANY($2::text[]) LIMIT 1",
    [resourceKey, statuses],
  );
  return rows[0] ? { id: rows[0].id } : null;
}

export async function coalesceQueuedVerificationWorkItem(
  client: PoolClient,
  workItemId: string,
  targetThreadCommentId?: number,
): Promise<boolean> {
  if (targetThreadCommentId == null) {
    const result = await client.query(
      `UPDATE agent_work_items
          SET payload = payload - 'targetThreadCommentIds',
              updated_at = now()
        WHERE id = $1 AND type = 'verification' AND status = 'queued'`,
      [workItemId],
    );
    return (result.rowCount ?? 0) > 0;
  }
  const result = await client.query(
    `UPDATE agent_work_items
        SET payload = CASE
              WHEN payload ? 'targetThreadCommentIds'
                AND jsonb_typeof(payload->'targetThreadCommentIds') = 'array'
                AND jsonb_array_length(payload->'targetThreadCommentIds') > 0
              THEN jsonb_set(
                payload,
                '{targetThreadCommentIds}',
                (
                  SELECT jsonb_agg(DISTINCT val)
                    FROM jsonb_array_elements((payload->'targetThreadCommentIds') || to_jsonb($2::bigint)) AS val
                )
              )
              ELSE payload
            END,
            updated_at = now()
      WHERE id = $1 AND type = 'verification' AND status = 'queued'`,
    [workItemId, targetThreadCommentId],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function countRecentAutoReplyVerifications(
  client: PoolClient,
  resourceKey: string,
  windowMinutes: number,
): Promise<number> {
  const { rows } = await client.query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt
       FROM agent_work_items
      WHERE resource_key = $1
        AND type = 'verification'
        AND source = 'auto'
        AND payload->>'triggerKind' IN ('thread_reply', 'thread_resolved', 'thread_unresolved')
        AND created_at >= now() - ($2 * interval '1 minute')`,
    [resourceKey, windowMinutes],
  );
  return Number(rows[0]?.cnt ?? 0);
}

export async function fetchActiveTriageWorkItem(
  client: PoolClient,
  resourceKey: string,
  winnerId: string,
): Promise<{ id: string; payload: TriageWorkPayload } | null> {
  const { rows } = await client.query<{ id: string; payload: unknown }>(
    `SELECT id, payload FROM agent_work_items
      WHERE resource_key = $1 AND id = $2 AND type = 'triage' AND ${SLASH_ACTIVE_PREDICATE} LIMIT 1`,
    [resourceKey, winnerId],
  );
  return rows[0]
    ? { id: rows[0].id, payload: parseWorkItemPayload("triage", rows[0].payload) }
    : null;
}

function sortDesc<T extends { id: string; created_at: Date | string }>(rows: readonly T[]): T[] {
  return [...rows].toSorted((a, b) => {
    const diff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    return diff !== 0 ? diff : b.id.localeCompare(a.id);
  });
}

async function cancelActiveWork(
  client: PoolClient,
  workType: "review" | "triage",
  resourceKey: string,
  attribution: ReviewCancelAttribution,
) {
  const cancel = {
    selector: { resourceKey, type: workType },
    to: "cancelled",
    lastError: reviewCancelLastError(attribution),
    payloadPatch: JSON.stringify({ cancelAttribution: attribution }),
    returning: ["id", "source", "head_sha", "created_at", "payload", "execution_epoch"],
  } as const;
  const queued = await transition(client, { ...cancel, from: ["queued"], fence: unleasedFence() });
  const running = await transition(client, {
    ...cancel,
    from: ["running"],
    requestCancel: true,
    fence: unleasedFence(),
  });
  const holders = [...running.rows, ...queued.rows]
    .map((r) => ({ workItemId: r.id, leaseEpoch: Number(r.execution_epoch ?? 0) }))
    .filter((h) => h.leaseEpoch > 0);
  await releasePrActorLeaseHeldByWorkItems(client, { resourceKey, workType, holders });
  return [...sortDesc(running.rows), ...sortDesc(queued.rows)];
}

export async function cancelActiveReviews(
  client: PoolClient,
  resourceKey: string,
  attribution: ReviewCancelAttribution,
): Promise<readonly CancelledActiveReview[]> {
  const rows = await cancelActiveWork(client, "review", resourceKey, attribution);
  return rows.map((r) => ({ id: r.id, source: r.source, headSha: r.head_sha }));
}

export async function cancelActiveTriage(
  client: PoolClient,
  resourceKey: string,
  attribution: ReviewCancelAttribution,
  prNumber?: number,
): Promise<readonly CancelledActiveTriage[]> {
  const rows = await cancelActiveWork(client, "triage", resourceKey, attribution);
  return rows.map((r) => {
    const payload = parseWorkItemPayload("triage", r.payload);
    const ackTargets: readonly AckTarget[] = payload.ackTargets?.length
      ? payload.ackTargets
      : prNumber == null
        ? []
        : [
            { kind: "pr", prNumber },
            payload.replyTarget.kind === "inlineReviewThread"
              ? { kind: "reviewComment", commentId: payload.commentId }
              : { kind: "issueComment", commentId: payload.commentId },
          ];
    return {
      id: r.id,
      source: r.source,
      headSha: r.head_sha,
      ackTargets,
      replyTarget: payload.replyTarget,
    };
  });
}
