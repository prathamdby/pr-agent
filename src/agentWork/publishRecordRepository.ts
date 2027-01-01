import { fencedWrite } from "./writeFence.ts";
import crypto from "node:crypto";
import type { Pool, PoolClient } from "pg";
import * as v from "valibot";
import { withEpochLeaseFence } from "../db/leaseFence.ts";
import { queryOne } from "../db/postgres.ts";
import { withSessionLock } from "../db/sessionLock.ts";
import { AppError } from "../errors/appError.ts";
import { logWarn } from "../evlog.ts";
import {
  isFindingSource,
  type AcceptedPlacement,
  type FindingSource,
} from "../review/orchestrator/orchestratorTypes.ts";
import { reviewFindingSchema, type ReviewFinding } from "../review/reviewSchema.ts";
import { reviewFindingPlacementKey } from "../review/placement.ts";
import { derivedFindingId, isFindingId, type FindingId } from "../review/findingMarker.ts";
import { DEFERRED_HEAD_SHA, type AnyReviewLens } from "../settings/index.ts";
import { isRecord } from "../util/typeGuards.ts";
import type { OperationIntentRow } from "./operationIntentRepository.ts";

function finiteGithubId(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const id = Number(raw);
  return Number.isFinite(id) ? id : null;
}

export async function claimSummaryCommentCreation(
  pool: Pool | PoolClient,
  workItemId: string,
  resourceKey: string,
  reviewLens: AnyReviewLens,
  leaseEpoch?: number | null,
): Promise<boolean> {
  const result = await withEpochLeaseFence(pool, workItemId, leaseEpoch, (tx) =>
    fencedWrite(
      tx,
      workItemId,
      leaseEpoch,
      { before: false, rejected: (written) => (written.rowCount ?? 0) === 0 },
      () =>
        tx.query(
          `INSERT INTO publish_records (
             id, work_item_id, resource_key, review_lens, step, status,
             lease_epoch, detail, installation_id, repo_id
           )
     SELECT $1, $2, $3, $4, 'summary_comment_claim', 'completed', $5, '{}'::jsonb,
            awi.installation_id, awi.repo_id
       FROM (SELECT 1) AS _seed
       LEFT JOIN agent_work_items AS awi ON awi.id = $2
      WHERE $5::bigint IS NULL OR EXISTS (
        SELECT 1 FROM pr_actor_leases
         WHERE work_item_id = $2 AND lease_epoch = $5 AND expires_at > now()
      )
	     ON CONFLICT (resource_key, review_lens, step) WHERE review_lens <> 'ask' AND step <> 'check_run'
     DO NOTHING`,
          [crypto.randomUUID(), workItemId, resourceKey, reviewLens, leaseEpoch ?? null],
        ),
    ),
  );
  return (result.rowCount ?? 0) > 0;
}

export async function getSummaryCommentGithubId(
  pool: Pool | PoolClient,
  resourceKey: string,
  reviewLens: AnyReviewLens,
) {
  const row = await queryOne<{ github_id: string }>(
    pool,
    `SELECT github_id
		   FROM publish_records
		  WHERE resource_key = $1
		    AND review_lens = $2
		    AND step IN ('summary_comment', 'progress_comment')
		    AND status = 'completed'
		    AND github_id IS NOT NULL
		  ORDER BY updated_at DESC
		  LIMIT 1`,
    [resourceKey, reviewLens],
  );
  return finiteGithubId(row?.github_id);
}

export async function getProgressCommentOwner(
  pool: Pool | PoolClient,
  resourceKey: string,
  reviewLens: AnyReviewLens,
): Promise<{ readonly workItemId: string; readonly generation: number } | null> {
  const row = await queryOne<{ work_item_id: string; generation: number | null }>(
    pool,
    `SELECT work_item_id, (detail->>'progressGeneration')::integer AS generation
       FROM publish_records
      WHERE resource_key = $1
        AND review_lens = $2
        AND step = 'progress_comment'
      LIMIT 1`,
    [resourceKey, reviewLens],
  );
  if (row == null) return null;
  return {
    workItemId: row.work_item_id,
    generation: row.generation == null || !Number.isFinite(row.generation) ? 0 : row.generation,
  };
}

export async function getProgressCommentRevision(
  pool: Pool | PoolClient,
  resourceKey: string,
  reviewLens: AnyReviewLens,
): Promise<{ readonly workItemId: string; readonly revision: number } | null> {
  const row = await queryOne<{ work_item_id: string; revision: number | null }>(
    pool,
    `SELECT work_item_id, (detail->>'progressRevision')::integer AS revision
       FROM publish_records
      WHERE resource_key = $1
        AND review_lens = $2
        AND step = 'progress_comment'
        AND status = 'completed'
        AND jsonb_typeof(detail->'progressRevision') = 'number'
      LIMIT 1`,
    [resourceKey, reviewLens],
  );
  return row?.revision == null ? null : { workItemId: row.work_item_id, revision: row.revision };
}

export async function getProgressStubPostedAtMs(
  pool: Pool | PoolClient,
  resourceKey: string,
  reviewLens: AnyReviewLens,
): Promise<number | null> {
  const row = await queryOne<{ stub_posted_at_ms: string | number | null }>(
    pool,
    `SELECT detail->>'stubPostedAtMs' AS stub_posted_at_ms
       FROM publish_records
      WHERE resource_key = $1
        AND review_lens = $2
        AND step = 'progress_comment'
        AND status = 'completed'
        AND jsonb_typeof(detail->'stubPostedAtMs') = 'number'
      LIMIT 1`,
    [resourceKey, reviewLens],
  );
  if (row?.stub_posted_at_ms == null) return null;
  const value = Number(row.stub_posted_at_ms);
  return Number.isFinite(value) ? value : null;
}

export async function getReviewCheckRunGithubId(
  pool: Pool | PoolClient,
  workItemId: string,
  reviewLens: AnyReviewLens,
) {
  const row = await queryOne<{ github_id: string | null }>(
    pool,
    `SELECT github_id
		   FROM publish_records
		  WHERE work_item_id = $1
		    AND review_lens = $2
		    AND step = 'check_run'
		    AND github_id IS NOT NULL
		  LIMIT 1`,
    [workItemId, reviewLens],
  );
  return finiteGithubId(row?.github_id);
}

export async function getLatestReviewCheckRunGithubIdForHead(
  pool: Pool | PoolClient,
  resourceKey: string,
  headSha: string,
) {
  const row = await queryOne<{ github_id: string | null }>(
    pool,
    `SELECT github_id
		   FROM publish_records
		  WHERE resource_key = $1
		    AND step = 'check_run'
		    AND github_id IS NOT NULL
		    AND detail->>'headSha' = $2
		  ORDER BY updated_at DESC, id DESC
		  LIMIT 1`,
    [resourceKey, headSha],
  );
  return finiteGithubId(row?.github_id);
}

export type LatestReviewVerdictState = {
  readonly checkRunIdForHead: number | null;
  readonly outcome: "none" | "incomplete" | "complete_published";
};

type ReviewCheckRecordRow = {
  readonly work_item_id: string;
  readonly detail: Record<string, unknown>;
  readonly head_sha: string | null;
};

type ReviewSummaryRecordRow = {
  readonly work_item_id: string;
  readonly status: string;
  readonly detail: Record<string, unknown>;
  readonly head_sha: string | null;
};

function evaluateReviewVerdictRows(
  latestCheck: ReviewCheckRecordRow | null,
  latestSummary: ReviewSummaryRecordRow | null,
): "none" | "incomplete" | "complete_published" {
  const summaryIncomplete =
    latestSummary != null &&
    (latestSummary.detail.ownVerdictKind === "partial" ||
      latestSummary.detail.ownCheckIncomplete === true ||
      latestSummary.detail.partialCoverage === true);
  if (latestCheck != null) {
    const selected = isRecord(latestCheck.detail.selectedOwnVerdict)
      ? latestCheck.detail.selectedOwnVerdict
      : null;
    const conclusion =
      typeof selected?.conclusion === "string"
        ? selected.conclusion
        : latestCheck.detail.status === "completed" &&
            typeof latestCheck.detail.conclusion === "string"
          ? latestCheck.detail.conclusion
          : null;
    const publishedCheck = conclusion === "success" || conclusion === "failure";
    const matchingSummaryIncomplete =
      latestSummary != null &&
      latestSummary.work_item_id === latestCheck.work_item_id &&
      summaryIncomplete;
    return publishedCheck && !matchingSummaryIncomplete ? "complete_published" : "incomplete";
  }
  if (latestSummary != null) {
    return latestSummary.status === "completed" && !summaryIncomplete
      ? "complete_published"
      : "incomplete";
  }
  return "none";
}

export async function getLatestReviewVerdictState(
  pool: Pool | PoolClient,
  resourceKey: string,
  headSha: string,
): Promise<LatestReviewVerdictState> {
  if (typeof pool.query !== "function") {
    return { checkRunIdForHead: null, outcome: "none" };
  }
  const row = await queryOne<{
    check_github_id: string | null;
    check_work_item_id: string | null;
    check_detail: Record<string, unknown> | null;
    check_head_sha: string | null;
    summary_work_item_id: string | null;
    summary_status: string | null;
    summary_detail: Record<string, unknown> | null;
    summary_head_sha: string | null;
  }>(
    pool,
    `WITH latest_check_id AS (
       SELECT github_id
         FROM publish_records
        WHERE resource_key = $1
          AND step = 'check_run'
          AND github_id IS NOT NULL
          AND detail->>'headSha' = $2
        ORDER BY updated_at DESC, id DESC
        LIMIT 1
     ),
     latest_check AS (
       SELECT work_item_id, detail, detail->>'headSha' AS head_sha
         FROM publish_records
        WHERE resource_key = $1
          AND step = 'check_run'
          AND detail->>'headSha' = $2
        ORDER BY updated_at DESC, id DESC
        LIMIT 1
     ),
     latest_summary AS (
       SELECT pr.work_item_id, pr.status, pr.detail, COALESCE(pr.detail->>'headSha', awi.head_sha) AS head_sha
         FROM publish_records pr
         LEFT JOIN agent_work_items awi ON awi.id = pr.work_item_id
        WHERE pr.resource_key = $1
          AND pr.step = 'summary_comment'
          AND pr.review_lens <> 'verification'
          AND COALESCE(pr.detail->>'headSha', awi.head_sha) = $2
        ORDER BY pr.updated_at DESC, pr.id DESC
        LIMIT 1
     )
     SELECT (SELECT github_id FROM latest_check_id) AS check_github_id,
            lc.work_item_id AS check_work_item_id,
            lc.detail AS check_detail,
            lc.head_sha AS check_head_sha,
            ls.work_item_id AS summary_work_item_id,
            ls.status AS summary_status,
            ls.detail AS summary_detail,
            ls.head_sha AS summary_head_sha
       FROM (SELECT 1) AS _seed
       LEFT JOIN latest_check lc ON true
       LEFT JOIN latest_summary ls ON true`,
    [resourceKey, headSha],
  );
  const checkForHead = finiteGithubId(row?.check_github_id);
  const headCheck: ReviewCheckRecordRow | null =
    row?.check_work_item_id != null && row.check_detail != null
      ? {
          work_item_id: row.check_work_item_id,
          detail: row.check_detail,
          head_sha: row.check_head_sha,
        }
      : null;
  const headSummary: ReviewSummaryRecordRow | null =
    row?.summary_work_item_id != null && row.summary_status != null && row.summary_detail != null
      ? {
          work_item_id: row.summary_work_item_id,
          status: row.summary_status,
          detail: row.summary_detail,
          head_sha: row.summary_head_sha,
        }
      : null;
  if (headCheck != null || headSummary != null) {
    return {
      checkRunIdForHead: checkForHead,
      outcome: evaluateReviewVerdictRows(headCheck, headSummary),
    };
  }
  return { checkRunIdForHead: checkForHead, outcome: "none" };
}

const selectedOwnVerdictSchema = v.object({
  conclusion: v.picklist(["success", "failure", "neutral", "cancelled", "action_required"]),
  summary: v.string(),
  detailsUrl: v.optional(v.string()),
  status: v.optional(
    v.object({
      headSha: v.string(),
      enabled: v.boolean(),
      state: v.picklist(["success", "failure", "error"]),
    }),
  ),
});

export type SelectedOwnVerdict = v.InferOutput<typeof selectedOwnVerdictSchema>;
export type OwnVerdictSurfaceState = "applied" | "skipped-for-this-run" | "blocked" | "unresolved";
const ownVerdictMutationKinds = {
  check: [
    "github.review_check_run",
    "github.pr_surface.startReviewCheck",
    "github.review_check_run_close",
    "github.pr_surface.finishReviewCheck",
  ],
  status: ["github.review_commit_status", "github.pr_surface.setReviewCommitStatus"],
};

function ownVerdictSurfaceState(value: unknown, applied: boolean): OwnVerdictSurfaceState {
  if (applied) return "applied";
  return value === "skipped-for-this-run" || value === "blocked" ? value : "unresolved";
}
type OwnVerdictIdentity = {
  readonly workItemId: string;
  readonly resourceKey: string;
  readonly reviewLens: AnyReviewLens;
  readonly leaseEpoch?: number | null;
};

export function ownVerdictStatusApplicable(selected: SelectedOwnVerdict): boolean {
  return (
    selected.status != null &&
    selected.status.enabled &&
    selected.status.headSha.length > 0 &&
    selected.status.headSha !== DEFERRED_HEAD_SHA
  );
}

export async function getOwnVerdictCloseRecord(
  client: Pool | PoolClient,
  params: OwnVerdictIdentity,
) {
  const row = await queryOne<{ github_id: string | null; detail: Record<string, unknown> }>(
    client,
    `SELECT github_id, detail FROM publish_records
      WHERE work_item_id = $1 AND resource_key = $2 AND review_lens = $3 AND step = 'check_run'`,
    [params.workItemId, params.resourceKey, params.reviewLens],
  );
  if (row == null) return null;
  const parsed =
    row.detail.selectedOwnVerdict == null
      ? null
      : v.safeParse(selectedOwnVerdictSchema, row.detail.selectedOwnVerdict);
  if (parsed != null && !parsed.success)
    throw new AppError({
      domain: "agent_work",
      kind: "own_verdict_invalid",
      message: "Stored own verdict selection is invalid",
      context: { workItemId: params.workItemId, reviewLens: params.reviewLens },
    });
  return {
    selected: parsed?.success ? parsed.output : null,
    githubId: row.github_id == null ? null : Number(row.github_id),
    checkApplied: row.detail.ownCheckApplied === true,
    statusApplied: row.detail.ownStatusApplied === true,
    checkState: ownVerdictSurfaceState(
      row.detail.ownCheckState,
      row.detail.ownCheckApplied === true,
    ),
    statusState: ownVerdictSurfaceState(
      row.detail.ownStatusState,
      row.detail.ownStatusApplied === true,
    ),
    legacyClosed:
      parsed == null &&
      row.detail.status === "completed" &&
      typeof row.detail.conclusion === "string" &&
      row.detail.conclusion.length > 0,
  };
}

export async function hasOwnVerdictSurfaceAcceptance(
  client: Pool | PoolClient,
  params: OwnVerdictIdentity,
  surface: "check" | "status",
): Promise<boolean> {
  const row = await queryOne<{ applicable: boolean }>(
    client,
    `SELECT EXISTS (
       SELECT 1 FROM operation_intents WHERE work_item_id = $1
         AND mutation_kind = ANY($2::text[])
         AND (status IN ('reconciled', 'outcome_unknown') OR detail ? '__result'
           OR (status <> 'failed' AND detail->'__mutating' = 'true'::jsonb))
     ) AS applicable`,
    [params.workItemId, ownVerdictMutationKinds[surface]],
  );
  return row?.applicable === true;
}

export async function hasUnresolvedDelegatedOwnStatus(
  client: Pool | PoolClient,
  workItemId: string,
  operationKey: string,
): Promise<boolean> {
  const row = await queryOne<{ unresolved: boolean }>(
    client,
    `SELECT EXISTS (
       SELECT 1 FROM operation_intents WHERE work_item_id = $1
         AND mutation_kind = 'github.pr_surface.setReviewCommitStatus'
         AND (status = 'outcome_unknown'
           OR (status = 'pending' AND detail->'__mutating' = 'true'::jsonb))
         AND NOT (detail ? '__result')
         AND detail->>'parentOperationKey' IS DISTINCT FROM $2
         AND NOT EXISTS (
           SELECT 1 FROM operation_intents parent
             WHERE parent.work_item_id = operation_intents.work_item_id
               AND parent.operation_key = operation_intents.detail->>'parentOperationKey'
               AND parent.mutation_kind = 'github.review_commit_status'
               AND (parent.detail->>'state' = 'pending'
                    OR parent.operation_key LIKE 'review:commit_status:%:pending')
         )
     ) AS unresolved`,
    [workItemId, operationKey],
  );
  return row?.unresolved === true;
}

export async function recordOwnVerdictSurfaceState(
  client: Pool | PoolClient,
  params: OwnVerdictIdentity & { readonly selected: SelectedOwnVerdict },
  surface: "check" | "status",
  state: Exclude<OwnVerdictSurfaceState, "applied">,
) {
  const key = surface === "check" ? "ownCheckState" : "ownStatusState";
  await withEpochLeaseFence(client, params.workItemId, params.leaseEpoch, (tx) =>
    tx.query(
      `UPDATE publish_records SET detail = detail || $4::jsonb, updated_at = now()
        WHERE work_item_id = $1 AND resource_key = $2 AND review_lens = $3 AND step = 'check_run'
          AND detail->'selectedOwnVerdict' = $5::jsonb
          AND COALESCE(detail->>$6, '') NOT IN ('applied', 'skipped-for-this-run')
          AND ($8 <> 'skipped-for-this-run' OR (
            ($6 <> 'ownCheckState' OR (github_id IS NULL AND detail->>'status' IS DISTINCT FROM 'starting'))
            AND NOT EXISTS (SELECT 1 FROM operation_intents i WHERE i.work_item_id = $1
              AND i.mutation_kind = ANY($9::text[])
              AND (i.status IN ('reconciled', 'outcome_unknown') OR i.detail ? '__result'
                OR (i.status <> 'failed' AND i.detail->'__mutating' = 'true'::jsonb)))
          ))
          AND ($7::bigint IS NULL OR EXISTS (
            SELECT 1 FROM pr_actor_leases WHERE work_item_id = $1 AND lease_epoch = $7 AND expires_at > now()
          ))`,
      [
        params.workItemId,
        params.resourceKey,
        params.reviewLens,
        JSON.stringify({ [key]: state }),
        JSON.stringify(params.selected),
        key,
        params.leaseEpoch ?? null,
        state,
        ownVerdictMutationKinds[surface],
      ],
    ),
  );
}

export function ownVerdictCloseOperationKey(params: OwnVerdictIdentity): string {
  return `review:check_run_close:${params.workItemId}:${params.reviewLens}`;
}

export async function getDelegatedOwnVerdictFinish(
  client: Pool | PoolClient,
  params: OwnVerdictIdentity,
): Promise<Pick<OperationIntentRow, "status" | "detail"> | null> {
  return queryOne<Pick<OperationIntentRow, "status" | "detail">>(
    client,
    `SELECT status, detail FROM operation_intents
      WHERE work_item_id = $1
        AND mutation_kind = 'github.pr_surface.finishReviewCheck'
        AND detail->>'parentOperationKey' = $2
      ORDER BY created_at DESC
      LIMIT 1`,
    [params.workItemId, ownVerdictCloseOperationKey(params)],
  );
}

async function hasLegacyOwnVerdictCompletion(
  client: Pool | PoolClient,
  params: OwnVerdictIdentity,
): Promise<boolean> {
  const row = await queryOne<{ blocked: boolean }>(
    client,
    `SELECT EXISTS (
       SELECT 1 FROM operation_intents
        WHERE work_item_id = $1
          AND (mutation_kind IN ('github.pr_surface.finishReviewCheck', 'github.review_check_run_close')
               OR detail->>'surfaceMethod' = 'finishReviewCheck'
               OR (mutation_kind = 'github.review_commit_status'
                   AND detail->>'state' IS DISTINCT FROM 'pending'
                   AND operation_key NOT LIKE 'review:commit_status:%:pending')
               OR (mutation_kind = 'github.pr_surface.setReviewCommitStatus'
                   AND NOT EXISTS (
                     SELECT 1 FROM operation_intents parent
                       WHERE parent.work_item_id = operation_intents.work_item_id
                         AND parent.operation_key = operation_intents.detail->>'parentOperationKey'
                         AND parent.mutation_kind = 'github.review_commit_status'
                         AND (parent.detail->>'state' = 'pending'
                              OR parent.operation_key LIKE 'review:commit_status:%:pending')
                   )))
          AND detail->>'parentOperationKey' IS DISTINCT FROM $2
          AND (status = 'reconciled'
               OR (status = 'outcome_unknown'
                   AND detail->>'unknownResolution' IS DISTINCT FROM 'terminal')
               OR detail ? '__result'
               OR (status <> 'failed' AND detail->'__mutating' = 'true'::jsonb))
     ) AS blocked`,
    [params.workItemId, ownVerdictCloseOperationKey(params)],
  );
  return row?.blocked === true;
}

async function reconcileSavedOwnVerdictAcceptance(
  client: Pool | PoolClient,
  params: OwnVerdictIdentity,
) {
  await withEpochLeaseFence(client, params.workItemId, params.leaseEpoch, (tx) =>
    tx.query(
      `UPDATE operation_intents SET status = 'reconciled', updated_at = now()
        WHERE work_item_id = $1
          AND mutation_kind = ANY($2::text[])
          AND detail ? '__result' AND status <> 'reconciled'
          AND ($3::bigint IS NULL OR EXISTS (
            SELECT 1 FROM pr_actor_leases WHERE work_item_id = $1 AND lease_epoch = $3 AND expires_at > now()
          ))`,
      [
        params.workItemId,
        [...ownVerdictMutationKinds.check, ...ownVerdictMutationKinds.status],
        params.leaseEpoch ?? null,
      ],
    ),
  );
  const start = await queryOne<{ detail: Record<string, unknown> }>(
    client,
    `SELECT detail FROM operation_intents
      WHERE work_item_id = $1 AND mutation_kind IN ('github.review_check_run', 'github.pr_surface.startReviewCheck')
        AND detail ? '__result'
      ORDER BY created_at DESC LIMIT 1`,
    [params.workItemId],
  );
  const result = start?.detail.__result;
  if (
    !isRecord(result) ||
    typeof result.id !== "number" ||
    !Number.isSafeInteger(result.id) ||
    result.id <= 0
  )
    return;
  if ((await getReviewCheckRunGithubId(client, params.workItemId, params.reviewLens)) != null)
    return;
  await recordReviewCheckRun(client, {
    ...params,
    githubId: result.id,
    detail: { status: "in_progress", htmlUrl: typeof result.url === "string" ? result.url : null },
  });
}

export async function claimOwnVerdict(
  client: Pool | PoolClient,
  params: OwnVerdictIdentity & { readonly selected: SelectedOwnVerdict },
) {
  return withEpochLeaseFence(client, params.workItemId, params.leaseEpoch, async (tx) => {
    const eligible = await queryOne<{ ok: number }>(
      tx,
      `SELECT 1 AS ok FROM agent_work_items
      WHERE id = $1 AND type = 'review' AND resource_key = $2 AND review_lens = $3
        AND ($4::bigint IS NOT NULL OR status IN ('completed', 'failed', 'cancelled', 'superseded'))`,
      [params.workItemId, params.resourceKey, params.reviewLens, params.leaseEpoch ?? null],
    );
    if (eligible == null) return null;
    await reconcileSavedOwnVerdictAcceptance(tx, params);
    const existing = await getOwnVerdictCloseRecord(tx, params);
    if (existing?.selected == null && (await hasLegacyOwnVerdictCompletion(tx, params))) {
      logWarn("review_own_verdict_legacy_unresolved", {
        workItemId: params.workItemId,
        reviewLens: params.reviewLens,
      });
      return null;
    }
    await fencedWrite(
      tx,
      params.workItemId,
      params.leaseEpoch,
      { before: false, rejected: (written) => (written.rowCount ?? 0) === 0 },
      () =>
        tx.query(
          `INSERT INTO publish_records (
             id, work_item_id, resource_key, review_lens, step, status,
             lease_epoch, detail, installation_id, repo_id
           )
       SELECT $1, $2, $3, $4, 'check_run', 'pending', $5,
              jsonb_build_object('selectedOwnVerdict', $6::jsonb),
              awi.installation_id, awi.repo_id
         FROM agent_work_items AS awi
        WHERE awi.id = $2 AND awi.type = 'review'
          AND awi.resource_key = $3 AND awi.review_lens = $4
          AND ($5::bigint IS NOT NULL OR awi.status IN ('completed', 'failed', 'cancelled', 'superseded'))
          AND ($5::bigint IS NULL OR EXISTS (
            SELECT 1 FROM pr_actor_leases WHERE work_item_id = $2 AND lease_epoch = $5 AND expires_at > now()
          ))
       ON CONFLICT (work_item_id, review_lens, step) WHERE step = 'check_run'
       DO UPDATE SET detail = publish_records.detail || EXCLUDED.detail,
                     installation_id = COALESCE(EXCLUDED.installation_id, publish_records.installation_id),
                     repo_id = COALESCE(EXCLUDED.repo_id, publish_records.repo_id),
                     updated_at = now()
       WHERE publish_records.resource_key = EXCLUDED.resource_key
         AND NOT (publish_records.detail ? 'selectedOwnVerdict')
         AND COALESCE(publish_records.detail->>'conclusion', '') = ''
         AND (EXCLUDED.lease_epoch IS NULL OR EXISTS (
           SELECT 1 FROM pr_actor_leases WHERE work_item_id = EXCLUDED.work_item_id
             AND lease_epoch = EXCLUDED.lease_epoch AND expires_at > now()
         ))`,
          [
            crypto.randomUUID(),
            params.workItemId,
            params.resourceKey,
            params.reviewLens,
            params.leaseEpoch ?? null,
            JSON.stringify(params.selected),
          ],
        ),
    );
    let record = await getOwnVerdictCloseRecord(tx, params);
    if (
      record?.selected != null &&
      record.selected.status == null &&
      params.selected.status != null
    ) {
      const { conclusion } = record.selected;
      const state = conclusion === "failure" || conclusion === "success" ? conclusion : "error";
      const selected = {
        ...record.selected,
        status: { ...params.selected.status, state },
      } satisfies SelectedOwnVerdict;
      const selectedBeforeEnrichment = record.selected;
      const statusAlreadyApplied = record.statusApplied;
      await tx.query(
        `UPDATE publish_records SET detail = jsonb_set(detail, '{selectedOwnVerdict}', $4::jsonb)
             || CASE WHEN $7 THEN '{"status":"in_progress"}'::jsonb ELSE '{}'::jsonb END,
             updated_at = now()
        WHERE work_item_id = $1 AND resource_key = $2 AND review_lens = $3 AND step = 'check_run'
          AND detail->'selectedOwnVerdict' = $5::jsonb
          AND ($6::bigint IS NULL OR EXISTS (
            SELECT 1 FROM pr_actor_leases WHERE work_item_id = $1 AND lease_epoch = $6 AND expires_at > now()
          ))`,
        [
          params.workItemId,
          params.resourceKey,
          params.reviewLens,
          JSON.stringify(selected),
          JSON.stringify(selectedBeforeEnrichment),
          params.leaseEpoch ?? null,
          ownVerdictStatusApplicable(selected) && !statusAlreadyApplied,
        ],
      );
      record = await getOwnVerdictCloseRecord(tx, params);
    }
    return record;
  });
}

export async function recordOwnVerdictSurfaceApplied(
  client: Pool | PoolClient,
  params: OwnVerdictIdentity & { readonly selected: SelectedOwnVerdict },
  surface: "check" | "status",
) {
  const check = surface === "check";
  const result = await withEpochLeaseFence(client, params.workItemId, params.leaseEpoch, (tx) =>
    fencedWrite(
      tx,
      params.workItemId,
      params.leaseEpoch,
      { before: false, rejected: (written) => (written.rowCount ?? 0) === 0 },
      () =>
        tx.query(
          `UPDATE publish_records
        SET detail = detail || $4::jsonb || jsonb_build_object(
              'status', CASE WHEN ($5 OR detail->'ownCheckApplied' = 'true'::jsonb
                                      OR detail->>'ownCheckState' = 'skipped-for-this-run')
                 AND (NOT $6 OR $7 OR detail->'ownStatusApplied' = 'true'::jsonb
                                      OR detail->>'ownStatusState' = 'skipped-for-this-run')
                THEN 'completed' ELSE 'in_progress' END),
            updated_at = now()
      WHERE work_item_id = $1 AND resource_key = $2 AND review_lens = $3 AND step = 'check_run'
        AND detail->'selectedOwnVerdict' = $8::jsonb
        AND (NOT $5 OR github_id IS NOT NULL)
        AND COALESCE(detail->>CASE WHEN $5 THEN 'ownCheckState' ELSE 'ownStatusState' END, '')
              <> 'skipped-for-this-run'
        AND ($9::bigint IS NULL OR EXISTS (
          SELECT 1 FROM pr_actor_leases WHERE work_item_id = $1 AND lease_epoch = $9 AND expires_at > now()
        ))`,
          [
            params.workItemId,
            params.resourceKey,
            params.reviewLens,
            JSON.stringify(
              check
                ? {
                    ownCheckApplied: true,
                    ownCheckState: "applied",
                    conclusion: params.selected.conclusion,
                    completedAt: new Date().toISOString(),
                    detailsUrl: params.selected.detailsUrl,
                  }
                : { ownStatusApplied: true, ownStatusState: "applied" },
            ),
            check,
            ownVerdictStatusApplicable(params.selected),
            !check,
            JSON.stringify(params.selected),
            params.leaseEpoch ?? null,
          ],
        ),
    ),
  );
  if ((result.rowCount ?? 0) === 0) {
    throw new AppError({
      domain: "agent_work",
      kind: "own_verdict_receipt_rejected",
      message: "Own verdict acceptance receipt did not match its selection",
      context: { workItemId: params.workItemId, surface },
    });
  }
}

export async function withOwnVerdictClose<T>(
  pool: Pool,
  params: OwnVerdictIdentity,
  apply: () => Promise<T>,
): Promise<T | undefined> {
  return withSessionLock(
    pool,
    { kind: "own_verdict", workItemId: params.workItemId, reviewLens: params.reviewLens },
    {
      mode: "try",
      unleased: params.leaseEpoch == null,
      capacityError: () =>
        new AppError({
          domain: "agent_work",
          kind: "own_verdict_capacity",
          message: "Leased own verdict close requires nested database capacity",
          context: { workItemId: params.workItemId },
        }),
      onContended: () => getOwnVerdictCloseRecord(pool, params),
    },
    apply,
  );
}

export async function reserveReviewCheckRun(
  pool: Pool,
  params: {
    workItemId: string;
    resourceKey: string;
    reviewLens: AnyReviewLens;
    leaseEpoch?: number | null;
    detail?: Record<string, unknown>;
  },
): Promise<boolean> {
  const result = await withEpochLeaseFence(pool, params.workItemId, params.leaseEpoch, (tx) =>
    fencedWrite(
      tx,
      params.workItemId,
      params.leaseEpoch,
      { before: false, rejected: (written) => (written.rowCount ?? 0) === 0 },
      () =>
        tx.query(
          `INSERT INTO publish_records (
             id, work_item_id, resource_key, review_lens, step, status,
             lease_epoch, detail, installation_id, repo_id
           )
			 SELECT $1, $2, $3, $4, 'check_run', 'pending', $5, $6::jsonb,
			        awi.installation_id, awi.repo_id
			   FROM (SELECT 1) AS _seed
			   LEFT JOIN agent_work_items AS awi ON awi.id = $2
			  WHERE $5::bigint IS NULL OR EXISTS (
			    SELECT 1 FROM pr_actor_leases
			     WHERE work_item_id = $2 AND lease_epoch = $5 AND expires_at > now()
			  )
			 ON CONFLICT (work_item_id, review_lens, step) WHERE step = 'check_run'
			 DO UPDATE SET detail = publish_records.detail || EXCLUDED.detail,
                           lease_epoch = COALESCE(EXCLUDED.lease_epoch, publish_records.lease_epoch),
                           installation_id = COALESCE(EXCLUDED.installation_id, publish_records.installation_id),
                           repo_id = COALESCE(EXCLUDED.repo_id, publish_records.repo_id),
                           updated_at = now()
         WHERE publish_records.resource_key = EXCLUDED.resource_key
           AND publish_records.status = 'pending' AND publish_records.github_id IS NULL
           AND publish_records.detail ? 'selectedOwnVerdict'
           AND publish_records.detail->>'ownCheckState' IS DISTINCT FROM 'skipped-for-this-run'
           AND publish_records.detail->>'status' IS DISTINCT FROM 'starting'
           AND (EXCLUDED.lease_epoch IS NULL OR EXISTS (
             SELECT 1 FROM pr_actor_leases WHERE work_item_id = EXCLUDED.work_item_id
               AND lease_epoch = EXCLUDED.lease_epoch AND expires_at > now()
           ))`,
          [
            crypto.randomUUID(),
            params.workItemId,
            params.resourceKey,
            params.reviewLens,
            params.leaseEpoch ?? null,
            JSON.stringify(params.detail ?? {}),
          ],
        ),
    ),
  );
  return (result.rowCount ?? 0) > 0;
}

export async function recordReviewCheckRun(
  pool: Pool | PoolClient,
  params: {
    workItemId: string;
    resourceKey: string;
    reviewLens: AnyReviewLens;
    githubId: string | number;
    leaseEpoch?: number | null;
    detail?: Record<string, unknown>;
  },
) {
  await withEpochLeaseFence(pool, params.workItemId, params.leaseEpoch, (tx) =>
    fencedWrite(
      tx,
      params.workItemId,
      params.leaseEpoch,
      { before: false, rejected: (written) => (written.rowCount ?? 0) === 0 },
      () =>
        tx.query(
          `INSERT INTO publish_records (
             id, work_item_id, resource_key, review_lens, step, github_id,
             status, lease_epoch, detail, installation_id, repo_id
           )
         SELECT $1, $2, $3, $4, 'check_run', $5, 'completed', $6, $7::jsonb,
                awi.installation_id, awi.repo_id
           FROM (SELECT 1) AS _seed
           LEFT JOIN agent_work_items AS awi ON awi.id = $2
          WHERE $6::bigint IS NULL OR EXISTS (
            SELECT 1 FROM pr_actor_leases
             WHERE work_item_id = $2 AND lease_epoch = $6 AND expires_at > now()
          )
			 ON CONFLICT (work_item_id, review_lens, step) WHERE step = 'check_run'
			 DO UPDATE SET resource_key = EXCLUDED.resource_key,
			               github_id = EXCLUDED.github_id,
			               status = 'completed',
			               lease_epoch = COALESCE(EXCLUDED.lease_epoch, publish_records.lease_epoch),
			               installation_id = COALESCE(EXCLUDED.installation_id, publish_records.installation_id),
			               repo_id = COALESCE(EXCLUDED.repo_id, publish_records.repo_id),
               detail = publish_records.detail || EXCLUDED.detail,
               updated_at = now()
         WHERE EXCLUDED.lease_epoch IS NULL OR EXISTS (
           SELECT 1 FROM pr_actor_leases
            WHERE work_item_id = EXCLUDED.work_item_id
              AND lease_epoch = EXCLUDED.lease_epoch AND expires_at > now()
         )`,
          [
            crypto.randomUUID(),
            params.workItemId,
            params.resourceKey,
            params.reviewLens,
            String(params.githubId),
            params.leaseEpoch ?? null,
            JSON.stringify(params.detail ?? {}),
          ],
        ),
    ),
  );
}

export async function releaseUnstartedReviewCheckRunReservation(
  pool: Pool,
  params: {
    workItemId: string;
    resourceKey: string;
    reviewLens: AnyReviewLens;
    leaseEpoch?: number | null;
    staleBefore?: Date;
  },
): Promise<boolean> {
  const values: unknown[] = [params.workItemId, params.resourceKey, params.reviewLens];
  const leaseParam =
    params.leaseEpoch == null ? null : (values.push(params.leaseEpoch), values.length);
  const staleParam =
    params.staleBefore == null ? null : (values.push(params.staleBefore), values.length);
  const stalePredicate = staleParam == null ? null : `updated_at < $${staleParam}`;
  const staleClause = stalePredicate == null ? "" : `AND ${stalePredicate}`;
  const staleAlternative = stalePredicate == null ? "" : `OR ${stalePredicate}`;
  const leaseClause =
    leaseParam == null
      ? ""
      : `AND EXISTS (
           SELECT 1 FROM pr_actor_leases
            WHERE work_item_id = $1 AND lease_epoch = $${leaseParam} AND expires_at > now()
         )
         AND (
           lease_epoch = $${leaseParam}
           ${staleAlternative}
         )`;
  const eligibilityClause = leaseParam == null ? staleClause : leaseClause;
  const result = await withEpochLeaseFence(pool, params.workItemId, params.leaseEpoch, (tx) =>
    fencedWrite(
      tx,
      params.workItemId,
      params.leaseEpoch,
      { before: false, rejected: (written) => (written.rowCount ?? 0) === 0 },
      () =>
        tx.query(
          `WITH protected AS (
       UPDATE publish_records
          SET detail = detail - 'status' - 'headSha' - 'name' - 'externalId' - 'recoveredStaleReservation',
              updated_at = now()
        WHERE work_item_id = $1 AND resource_key = $2 AND review_lens = $3 AND step = 'check_run'
          AND status = 'pending' AND github_id IS NULL
          AND detail ? 'selectedOwnVerdict' AND detail->>'status' = 'starting'
          ${eligibilityClause}
        RETURNING id
     ), ordinary AS (
       DELETE FROM publish_records
		  WHERE work_item_id = $1
		    AND resource_key = $2
		    AND review_lens = $3
		    AND step = 'check_run'
		    AND status = 'pending'
		    AND github_id IS NULL
        AND NOT (detail ? 'selectedOwnVerdict')
    ${eligibilityClause}
       RETURNING id
     ) SELECT id FROM protected UNION ALL SELECT id FROM ordinary`,
          values,
        ),
    ),
  );
  return (result.rowCount ?? 0) > 0;
}

export async function listVerificationEligibleInlineReviews(
  pool: Pool,
  resourceKey: string,
): Promise<Map<number, AnyReviewLens>> {
  const result = await pool.query<{ github_id: string; review_lens: AnyReviewLens }>(
    `SELECT github_id, review_lens
       FROM publish_records
      WHERE resource_key = $1
        AND step = 'inline_review'
        AND status = 'completed'
        AND review_lens IN ('review', 'review-security', 'review-quality', 'review-tests')`,
    [resourceKey],
  );
  const reviewLenses = new Map<number, AnyReviewLens>();
  for (const row of result.rows) {
    if (!row.github_id) continue;
    const reviewId = Number(row.github_id);
    if (Number.isFinite(reviewId) && reviewId > 0) {
      reviewLenses.set(reviewId, row.review_lens);
    }
  }
  return reviewLenses;
}

type StoredInlineBatchRef = {
  readonly workItemId: string;
  readonly reviewId: number | null;
  readonly source: FindingSource | null;
  readonly placements: readonly {
    readonly finding: ReviewFinding;
    readonly resolvedLine: number;
    readonly findingId: FindingId | null;
  }[];
};

function parseStoredPlacement(value: unknown): StoredInlineBatchRef["placements"][number] | null {
  if (!isRecord(value)) return null;
  const finding = v.safeParse(reviewFindingSchema, value.finding);
  const resolvedLine = Number(value.resolvedLine);
  const findingId = value.findingId;
  if (
    !finding.success ||
    !Number.isInteger(resolvedLine) ||
    resolvedLine <= 0 ||
    (findingId !== undefined && (typeof findingId !== "string" || !isFindingId(findingId)))
  ) {
    return null;
  }
  return {
    finding: finding.output,
    resolvedLine,
    findingId: findingId ?? null,
  };
}

export function parseStoredInlineBatches(detail: Record<string, unknown>): StoredInlineBatchRef[] {
  if (!Array.isArray(detail.batches)) return [];
  const batches: StoredInlineBatchRef[] = [];
  for (const value of detail.batches) {
    if (!isRecord(value)) continue;
    const batch = value;
    if (typeof batch.workItemId !== "string") continue;
    const reviewId = Number(batch.reviewId);
    batches.push({
      workItemId: batch.workItemId,
      reviewId: Number.isFinite(reviewId) && reviewId > 0 ? reviewId : null,
      source: isFindingSource(batch.specialist) ? batch.specialist : null,
      placements: Array.isArray(batch.placements)
        ? batch.placements.flatMap((placement) => {
            const parsed = parseStoredPlacement(placement);
            return parsed == null ? [] : [parsed];
          })
        : [],
    });
  }
  return batches;
}

function parseResumedPlacements(
  rows: readonly { step: string; detail?: Record<string, unknown> | null }[],
  workItemId: string,
): AcceptedPlacement[] {
  const inlineRow = rows.find((row) => row.step === "inline_review");
  const accepted: AcceptedPlacement[] = [];
  const seen = new Set<string>();
  for (const batch of parseStoredInlineBatches(inlineRow?.detail ?? {})) {
    if (batch.workItemId !== workItemId || batch.reviewId == null || batch.source == null) continue;
    for (const placement of batch.placements) {
      const findingId =
        placement.findingId ??
        derivedFindingId([
          batch.workItemId,
          reviewFindingPlacementKey(placement.finding),
          placement.finding.detail,
        ]);
      if (seen.has(findingId)) continue;
      seen.add(findingId);
      accepted.push({
        kind: "resumed",
        source: batch.source,
        placement: {
          finding: placement.finding,
          inlineLine: placement.resolvedLine,
          inlinePosted: true,
        },
        findingId,
        reviewId: batch.reviewId,
      });
    }
  }
  return accepted;
}

function parseReviewPublishStateRows(
  rows: readonly {
    step: string;
    github_id: string | null;
    detail?: Record<string, unknown> | null;
  }[],
  workItemId: string,
): {
  summaryPublished: boolean;
  inlineReviewIds: number[];
  threadCallCount: number;
} {
  const steps = new Set(rows.map((row) => row.step));
  const inlineRow = rows.find((row) => row.step === "inline_review");
  const inlineReviewIds = new Set<number>();
  const batches = parseStoredInlineBatches(inlineRow?.detail ?? {});
  for (const batch of batches) {
    if (batch.workItemId === workItemId && batch.reviewId != null) {
      inlineReviewIds.add(batch.reviewId);
    }
  }
  if (batches.length === 0 && inlineRow?.github_id != null) {
    const legacyReviewId = Number(inlineRow.github_id);
    if (Number.isFinite(legacyReviewId) && legacyReviewId > 0) {
      inlineReviewIds.add(legacyReviewId);
    }
  }
  return {
    summaryPublished: steps.has("summary_comment"),
    inlineReviewIds: [...inlineReviewIds],
    threadCallCount:
      batches.filter((batch) => batch.workItemId === workItemId).length ||
      (batches.length === 0 && inlineReviewIds.size > 0 ? 1 : 0),
  };
}

export type ReviewExecutorPublishContext = {
  publishState: {
    summaryPublished: boolean;
    inlineReviewIds: number[];
    threadCallCount: number;
  };
  shouldLinkToSummary: boolean;
  resumedPlacements: AcceptedPlacement[];
  progressCommentGithubId: number | null;
};

export async function loadReviewExecutorPublishContext(
  pool: Pool,
  workItemId: string,
  resourceKey: string,
  reviewLens: AnyReviewLens,
): Promise<ReviewExecutorPublishContext> {
  const row = await queryOne<{
    current_publish:
      | { step: string; github_id: string | null; detail: Record<string, unknown> | null }[]
      | null;
    prior_summary_exists: boolean;
    latest_progress_comment_github_id: string | null;
  }>(
    pool,
    `SELECT
       COALESCE(
         (
           SELECT json_agg(json_build_object('step', step, 'github_id', github_id, 'detail', detail))
             FROM publish_records
            WHERE resource_key = $1
              AND review_lens = $2
              AND work_item_id = $3
              AND status = 'completed'
              AND step IN ('inline_review', 'summary_comment')
         ),
         '[]'::json
       ) AS current_publish,
       EXISTS (
         SELECT 1
           FROM publish_records
          WHERE resource_key = $1
            AND review_lens = $2
            AND step = 'summary_comment'
            AND status = 'completed'
            AND work_item_id <> $3
       ) AS prior_summary_exists,
       (
         SELECT github_id
           FROM publish_records
          WHERE resource_key = $1
            AND review_lens = $2
            AND step IN ('summary_comment', 'progress_comment')
            AND status = 'completed'
            AND github_id IS NOT NULL
          ORDER BY updated_at DESC
          LIMIT 1
       ) AS latest_progress_comment_github_id`,
    [resourceKey, reviewLens, workItemId],
  );
  const currentPublish = row?.current_publish ?? [];
  const shouldLinkToSummary = row?.prior_summary_exists ?? false;
  const progressCommentGithubId =
    row?.latest_progress_comment_github_id != null
      ? Number(row.latest_progress_comment_github_id)
      : null;
  return {
    publishState: parseReviewPublishStateRows(currentPublish, workItemId),
    shouldLinkToSummary,
    resumedPlacements: parseResumedPlacements(currentPublish, workItemId),
    progressCommentGithubId:
      progressCommentGithubId != null && Number.isFinite(progressCommentGithubId)
        ? progressCommentGithubId
        : null,
  };
}

export type VerificationThreadVerdict = "skipped" | "dismissed" | "fixed" | "already-resolved";

export type VerificationThreadCompletion = {
  readonly workItemId: string;
  readonly operationKey: string;
  readonly headSha: string;
  readonly verdict: VerificationThreadVerdict;
  readonly stubOutcome: "written" | "missing" | "not_required";
  readonly stubCommentId?: number;
  readonly resolutionOutcome: "resolved" | "not_required";
};

const isPosInt = (val: unknown): val is number =>
  typeof val === "number" && Number.isSafeInteger(val) && val > 0;
const isVerdict = (val: unknown): val is VerificationThreadVerdict =>
  val === "skipped" || val === "dismissed" || val === "fixed" || val === "already-resolved";

export function parseVerificationThreadCompletion(
  c: unknown,
): VerificationThreadCompletion | undefined {
  if (
    !isRecord(c) ||
    typeof c.workItemId !== "string" ||
    c.workItemId.length === 0 ||
    typeof c.operationKey !== "string" ||
    !/^verification:thread:\d+$/.test(c.operationKey) ||
    typeof c.headSha !== "string" ||
    c.headSha.length === 0 ||
    !isVerdict(c.verdict) ||
    (c.stubOutcome !== "written" &&
      c.stubOutcome !== "missing" &&
      c.stubOutcome !== "not_required") ||
    (c.resolutionOutcome !== "resolved" && c.resolutionOutcome !== "not_required") ||
    (c.stubOutcome === "written" && !isPosInt(c.stubCommentId))
  ) {
    return undefined;
  }
  return {
    workItemId: c.workItemId,
    operationKey: c.operationKey,
    headSha: c.headSha,
    verdict: c.verdict,
    stubOutcome: c.stubOutcome,
    ...(c.stubOutcome === "written" && isPosInt(c.stubCommentId)
      ? { stubCommentId: c.stubCommentId }
      : {}),
    resolutionOutcome: c.resolutionOutcome,
  };
}

export function matchesVerificationThreadCompletion(
  receipt: VerificationThreadCompletion | undefined,
  expected: {
    readonly workItemId: string;
    readonly operationKey: string;
    readonly headSha: unknown;
    readonly verdict: unknown;
    readonly requiresStub: unknown;
  },
): boolean {
  if (!receipt || typeof expected.requiresStub !== "boolean") return false;
  return (
    receipt.workItemId === expected.workItemId &&
    receipt.operationKey === expected.operationKey &&
    receipt.headSha === expected.headSha &&
    receipt.verdict === expected.verdict &&
    receipt.resolutionOutcome === (expected.verdict === "skipped" ? "not_required" : "resolved") &&
    (expected.requiresStub
      ? receipt.stubOutcome === "written" ||
        ((expected.verdict === "fixed" || expected.verdict === "already-resolved") &&
          receipt.stubOutcome === "missing")
      : receipt.stubOutcome === "not_required")
  );
}

const VERIFICATION_THREAD_KEY = /^verification:thread:(\d+)$/;

function verificationThreadRootFromOperationKey(operationKey: string): number | null {
  const match = VERIFICATION_THREAD_KEY.exec(operationKey);
  return match ? Number(match[1]) : null;
}

export async function findCompletedPublishRecordId(
  client: Pool | PoolClient,
  workItemId: string,
  intent: OperationIntentRow,
): Promise<string | null> {
  const detail = intent.detail;
  const step = detail.step;
  if (typeof step !== "string") return null;

  const verificationRoot = verificationThreadRootFromOperationKey(intent.operationKey);
  if (
    verificationRoot != null &&
    (typeof detail.headSha !== "string" ||
      typeof detail.verdict !== "string" ||
      typeof detail.requiresStub !== "boolean")
  ) {
    return null;
  }

  const values: unknown[] = [workItemId, step];
  let query = `
    SELECT id, detail
    FROM publish_records
    WHERE work_item_id = $1
      AND step = $2
      AND status = 'completed'`;

  if (typeof detail.reviewLens === "string") {
    values.push(detail.reviewLens);
    query += ` AND review_lens = $${values.length}`;
  }
  if (typeof detail.resourceKey === "string") {
    values.push(detail.resourceKey);
    query += ` AND resource_key = $${values.length}`;
  }
  if (typeof detail.batchId === "string") {
    values.push(detail.batchId);
    query += ` AND detail @> jsonb_build_object('batches', jsonb_build_array(jsonb_build_object('batchId', $${values.length}::text)))`;
  }

  if (verificationRoot != null) {
    values.push(String(verificationRoot));
    const rootIndex = values.length;
    values.push(
      JSON.stringify({
        workItemId,
        operationKey: intent.operationKey,
        headSha: detail.headSha,
        verdict: detail.verdict,
      }),
    );
    query += ` AND detail -> 'threads' -> $${rootIndex}::text -> 'completion' @> $${values.length}::jsonb`;
  } else if (typeof detail.threadRootCommentId === "number") {
    values.push(String(detail.threadRootCommentId));
    query += ` AND detail @> jsonb_build_object('threadRootCommentId', ($${values.length}::text)::bigint)`;
  }

  query += " ORDER BY updated_at DESC LIMIT 1";
  const row = await queryOne<{ id: string; detail: unknown }>(client, query, values);
  if (row != null && verificationRoot != null) {
    const rawThreads =
      isRecord(row.detail) && isRecord(row.detail.threads) ? row.detail.threads : null;
    const rawEntry = rawThreads?.[String(verificationRoot)];
    const receipt =
      isRecord(rawEntry) && isVerdict(rawEntry.lastVerdict)
        ? parseVerificationThreadCompletion(rawEntry.completion)
        : undefined;
    if (
      !matchesVerificationThreadCompletion(receipt, {
        workItemId,
        operationKey: intent.operationKey,
        headSha: detail.headSha,
        verdict: detail.verdict,
        requiresStub: detail.requiresStub,
      })
    ) {
      return null;
    }
  }
  return row?.id ?? null;
}
