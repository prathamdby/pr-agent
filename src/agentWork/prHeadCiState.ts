import type { Pool, PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import * as v from "valibot";
import type { CiWorkTelemetry } from "../analytics/workCompleted.ts";
import { parsePgNonNegBigint, parsePgOptionalPositiveBigint } from "../db/decode.ts";
import { inTransaction, pgBossDb } from "../db/postgres.ts";
import { AppError, errorCode, errorMessage } from "../errors/appError.ts";
import { logDebug, logWarn } from "../evlog.ts";

import {
  applyCiCheckFact,
  canonicalizeCiCheckFacts,
  ciCheckFactSchema,
  ciSummaryFromFacts,
  deriveRollupAfterFactWrite,
  headCiFactsAreComplete,
  isCheckFactFailing,
  isCheckFactPending,
  mergeGithubSnapshotIntoChecks,
  parseCiAuthoredCache,
  waitingCiSummary,
  type CiAuthoredCache,
  type CiCheckFact,
  type CiCheckRunSnapshot,
  type CiLegacyStatus,
  type CiRollup,
  type VerificationFailureReason,
  type CiSourceAvailability,
  type RenderableHeadCi,
} from "../review/ci.ts";
import {
  AUTOMATED_PR_ACTIONS,
  CI_PROJECTION_DEBOUNCE_SECONDS,
  CI_PROJECTION_MAX_RETRIES,
  CI_PROJECTION_QUEUE,
  CI_PROJECTION_REPAIR_BATCH_SIZE,
  CI_STATE_MAX_CHECKS,
  DEFERRED_HEAD_SHA,
  RETENTION_DELETE_BATCH_SIZE,
} from "../settings/index.ts";
import { isRecord } from "../util/typeGuards.ts";
import { loadGithubCiSourceAvailability } from "./installationSurface.ts";
import { installationGroupId, type CiProjectionJobData, type JobCorrelation } from "./types.ts";

export type PrHeadCiStateRow = {
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly checks: Record<string, CiCheckFact>;
  readonly rollup: CiRollup;
  readonly version: number;
  readonly authored: unknown;
  readonly prNumbers: unknown;
  readonly truncated: boolean;
  readonly seededAt: Date | null;
  readonly projectionRepairPending: boolean;
  readonly firstSeenAt: Date;
  readonly updatedAt: Date;
  readonly sourceAvailability?: CiSourceAvailability;
};

export type HeadCiListingPhase = "seed" | "pending-refresh" | "none";
export type ApplyPrHeadCiFactInput = {
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly fact: CiCheckFact;
};
export type ApplyPrHeadCiFactResult = {
  readonly accepted: boolean;
  readonly version: number;
  readonly previousRollup: CiRollup;
  readonly rollup: CiRollup;
};
export type SeedPrHeadCiStateResult = {
  readonly row: PrHeadCiStateRow;
  readonly previousRollup: CiRollup;
};
export type RefreshPrHeadCiStateResult = SeedPrHeadCiStateResult;
export type TerminalReviewForHead = {
  readonly id: string;
  readonly status: "completed" | "failed" | "cancelled" | "superseded";
  readonly resourceKey: string;
  readonly reviewLens: string;
  readonly prNumber: number;
  readonly headSha: string;
};
export type VerificationSignalPrior = {
  readonly active: boolean;
  readonly headSha: string | null;
  readonly reason?: VerificationFailureReason;
};
export type ProjectionRepairCandidate = {
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly version: number;
  readonly installationId: number | null;
};
export type ProjectionRepairScanReport = {
  readonly pendingScanned: number;
  readonly enqueued: number;
  readonly unreachable: number;
  readonly skippedNoInstallation: number;
};
export type HeadCiProjectionSchedule =
  | { readonly kind: "intake"; readonly client: PoolClient }
  | { readonly kind: "debounced" }
  | { readonly kind: "after"; readonly seconds: number; readonly dedupeSuffix?: string }
  | { readonly kind: "when_due"; readonly pool: Pool; readonly renderedVersion: number };
export type HeadCiProjectionResult = "enqueued" | "already_present" | "skipped";

type LoadedCiStateRow = {
  readonly owner: string;
  readonly repo: string;
  readonly head_sha: string;
  readonly checks: unknown;
  readonly rollup: CiRollup;
  readonly version: string | number;
  readonly authored: unknown;
  readonly pr_numbers: unknown;
  readonly truncated: boolean;
  readonly seeded_at: Date | null;
  readonly projection_repair_pending: boolean;
  readonly first_seen_at: Date;
  readonly updated_at: Date;
};

type GithubSnapshotWriteInput = {
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly checkRuns: readonly CiCheckRunSnapshot[];
  readonly legacyStatuses: readonly CiLegacyStatus[];
  readonly githubAppId: string;
  readonly checkRunsComplete?: boolean;
};

const UNKNOWN_CI_READ_LIMIT = 3;
const checkMapSchema = v.record(v.string(), ciCheckFactSchema);

function asRollup(value: unknown): CiRollup {
  return value === "pending" || value === "passing" || value === "failing" || value === "none"
    ? value
    : "unknown";
}

function asCheckMap(value: unknown): Record<string, CiCheckFact> {
  if (!isRecord(value)) return {};
  v.assert(checkMapSchema, value);
  return canonicalizeCiCheckFacts(value);
}

function mapLoadedRow(row: LoadedCiStateRow): PrHeadCiStateRow {
  return {
    owner: row.owner,
    repo: row.repo,
    headSha: row.head_sha,
    checks: asCheckMap(row.checks),
    rollup: row.rollup,
    version: Number(row.version),
    authored: row.authored,
    prNumbers: row.pr_numbers,
    truncated: row.truncated,
    seededAt: row.seeded_at,
    projectionRepairPending: row.projection_repair_pending,
    firstSeenAt: row.first_seen_at,
    updatedAt: row.updated_at,
  };
}

export function headCiNeedsSeed(row: Pick<PrHeadCiStateRow, "seededAt"> | null): boolean {
  return row?.seededAt == null;
}

export function headCiListingPhase(
  row: Pick<PrHeadCiStateRow, "seededAt" | "checks" | "rollup" | "sourceAvailability"> | null,
): HeadCiListingPhase {
  if (row?.sourceAvailability != null) {
    const availability = row.sourceAvailability;
    const needsListing = (["checks", "statuses"] as const).some((source) => {
      const state = availability[source];
      if (state.access === "denied") return false;
      if (state.access === "unknown" && (state.unknownReadCount ?? 0) >= UNKNOWN_CI_READ_LIMIT) {
        return false;
      }
      return (
        state.access === "unknown" ||
        state.listingRequired ||
        Object.values(row.checks).some(
          (fact) =>
            fact.source === (source === "checks" ? "check_run" : "status") &&
            isCheckFactPending(fact),
        )
      );
    });
    return needsListing ? (row.seededAt == null ? "seed" : "pending-refresh") : "none";
  }
  if (row?.seededAt == null) return "seed";
  if (row.rollup === "unknown" || Object.values(row.checks).some(isCheckFactPending)) {
    return "pending-refresh";
  }
  return "none";
}

export function asPrNumbers(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<number>();
  for (const entry of value) {
    const n = typeof entry === "number" ? entry : Number(entry);
    if (Number.isInteger(n) && n > 0) seen.add(n);
  }
  return [...seen];
}

export async function applyPrHeadCiFact(
  client: PoolClient,
  input: ApplyPrHeadCiFactInput,
): Promise<ApplyPrHeadCiFactResult> {
  await client.query(
    `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version)
     VALUES ($1, $2, $3, '{}'::jsonb, 'none', 0)
     ON CONFLICT (owner, repo, head_sha) DO NOTHING`,
    [input.owner, input.repo, input.headSha],
  );
  const { rows } = await client.query<{
    checks: Record<string, CiCheckFact>;
    truncated: boolean;
    version: string | number;
    rollup: string;
  }>(
    `SELECT checks, truncated, version, rollup
       FROM pr_head_ci_state
      WHERE owner = $1 AND repo = $2 AND head_sha = $3
      FOR UPDATE`,
    [input.owner, input.repo, input.headSha],
  );
  const row = rows[0];
  if (!row) {
    throw new AppError({
      domain: "ci",
      kind: "head_state_lock_missed",
      message: "pr_head_ci_state lock missed after insert",
    });
  }
  const previousRollup = asRollup(row.rollup);
  const currentVersion = Number(row.version);
  const merged = applyCiCheckFact(asCheckMap(row.checks), input.fact, CI_STATE_MAX_CHECKS);
  if (!merged.accepted) {
    return { accepted: false, version: currentVersion, previousRollup, rollup: previousRollup };
  }
  const rollup = deriveRollupAfterFactWrite(Object.values(merged.checks), previousRollup);
  const nextVersion = currentVersion + 1;
  await client.query(
    `UPDATE pr_head_ci_state
        SET checks = $4::jsonb, rollup = $5, version = $6, truncated = $7, updated_at = now()
      WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
    [
      input.owner,
      input.repo,
      input.headSha,
      JSON.stringify(merged.checks),
      rollup,
      nextVersion,
      row.truncated || merged.truncated,
    ],
  );
  return { accepted: true, version: nextVersion, previousRollup, rollup };
}

export async function loadPrHeadCiState(
  db: Pool | PoolClient,
  owner: string,
  repo: string,
  headSha: string,
): Promise<PrHeadCiStateRow | null> {
  const { rows } = await db.query<LoadedCiStateRow>(
    `SELECT owner, repo, head_sha, checks, rollup, version, authored, pr_numbers,
            truncated, seeded_at, projection_repair_pending, first_seen_at, updated_at
       FROM pr_head_ci_state
      WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
    [owner, repo, headSha],
  );
  return rows[0] ? mapLoadedRow(rows[0]) : null;
}

export async function listPrNumbersForHeadFromWorkItems(
  pool: Pool,
  owner: string,
  repo: string,
  headSha: string,
): Promise<number[]> {
  const { rows } = await pool.query<{ pr_number: number }>(
    `SELECT DISTINCT pr_number FROM agent_work_items
      WHERE owner = $1 AND repo = $2 AND head_sha = $3 AND head_sha <> $4
      ORDER BY pr_number`,
    [owner, repo, headSha, DEFERRED_HEAD_SHA],
  );
  return rows.map((r) => r.pr_number);
}

export async function newestHeadShaForResource(
  pool: Pool,
  resourceKey: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ head_sha: string }>(
    `SELECT head_sha FROM agent_work_items
      WHERE resource_key = $1 AND head_sha IS NOT NULL AND head_sha <> $2
      ORDER BY created_at DESC LIMIT 1`,
    [resourceKey, DEFERRED_HEAD_SHA],
  );
  return rows[0]?.head_sha ?? null;
}

export async function storePrHeadCiAuthored(
  pool: Pool,
  owner: string,
  repo: string,
  headSha: string,
  authored: CiAuthoredCache,
  expectedVersion?: number,
) {
  await pool.query(
    `UPDATE pr_head_ci_state SET authored = $4::jsonb, updated_at = now()
      WHERE owner = $1 AND repo = $2 AND head_sha = $3
        AND ($5::bigint IS NULL OR version = $5)`,
    [owner, repo, headSha, JSON.stringify(authored), expectedVersion ?? null],
  );
}

export async function storePrNumbersForHead(
  pool: Pool,
  owner: string,
  repo: string,
  headSha: string,
  prNumbers: readonly number[],
) {
  const incoming = asPrNumbers(prNumbers);
  if (incoming.length === 0) return;
  await inTransaction(pool, async (client) => {
    const inserted = await client.query<{ head_sha: string }>(
      `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version, pr_numbers)
       VALUES ($1, $2, $3, '{}'::jsonb, 'none', 0, $4::jsonb)
       ON CONFLICT (owner, repo, head_sha) DO NOTHING
       RETURNING head_sha`,
      [owner, repo, headSha, JSON.stringify(incoming)],
    );
    if (inserted.rows.length > 0) return;
    const { rows } = await client.query<{ pr_numbers: unknown }>(
      `SELECT pr_numbers
         FROM pr_head_ci_state
        WHERE owner = $1 AND repo = $2 AND head_sha = $3
        FOR UPDATE`,
      [owner, repo, headSha],
    );
    const row = rows[0];
    if (!row) return;
    const existing = asPrNumbers(row.pr_numbers);
    const merged = [...new Set([...existing, ...incoming])];
    if (merged.length === existing.length) return;
    await client.query(
      `UPDATE pr_head_ci_state
          SET pr_numbers = $4::jsonb, updated_at = now()
        WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
      [owner, repo, headSha, JSON.stringify(merged)],
    );
  });
}

export async function removePrNumbersForHead(
  pool: Pool,
  owner: string,
  repo: string,
  headSha: string,
  prNumbers: readonly number[],
) {
  const toRemove = new Set(asPrNumbers(prNumbers));
  if (toRemove.size === 0) return;
  await inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ pr_numbers: unknown }>(
      `SELECT pr_numbers
         FROM pr_head_ci_state
        WHERE owner = $1 AND repo = $2 AND head_sha = $3
        FOR UPDATE`,
      [owner, repo, headSha],
    );
    const row = rows[0];
    if (!row) return;
    const existing = asPrNumbers(row.pr_numbers);
    const remaining = existing.filter((n) => !toRemove.has(n));
    if (remaining.length === existing.length) return;
    await client.query(
      `UPDATE pr_head_ci_state
          SET pr_numbers = $4::jsonb, updated_at = now()
        WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
      [owner, repo, headSha, JSON.stringify(remaining)],
    );
  });
}

export async function listTerminalReviewsForHead(
  pool: Pool,
  owner: string,
  repo: string,
  prNumber: number,
  headSha: string,
): Promise<readonly TerminalReviewForHead[]> {
  const { rows } = await pool.query<{
    id: string;
    status: TerminalReviewForHead["status"];
    resource_key: string;
    review_lens: string | null;
    pr_number: number;
    head_sha: string;
  }>(
    `SELECT DISTINCT ON (review_lens)
            id, status, resource_key, review_lens, pr_number, head_sha
       FROM agent_work_items
      WHERE owner = $1 AND repo = $2 AND pr_number = $3 AND head_sha = $4
        AND type = 'review'
        AND review_lens IS NOT NULL
        AND status IN ('completed', 'failed', 'cancelled', 'superseded')
      ORDER BY review_lens, COALESCE(completed_at, updated_at) DESC, id DESC
      LIMIT 20`,
    [owner, repo, prNumber, headSha],
  );
  return rows.flatMap((row) =>
    row.review_lens == null
      ? []
      : [
          {
            id: row.id,
            status: row.status,
            resourceKey: row.resource_key,
            reviewLens: row.review_lens,
            prNumber: row.pr_number,
            headSha: row.head_sha,
          },
        ],
  );
}

async function applyGithubSnapshot(
  pool: Pool,
  input: GithubSnapshotWriteInput,
  mode: "initial-seed" | "pending-refresh",
): Promise<SeedPrHeadCiStateResult> {
  return inTransaction(pool, async (client) => {
    if (mode === "initial-seed") {
      await client.query(
        `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version)
         VALUES ($1, $2, $3, '{}'::jsonb, 'none', 0)
         ON CONFLICT (owner, repo, head_sha) DO NOTHING`,
        [input.owner, input.repo, input.headSha],
      );
    }
    const { rows } = await client.query<LoadedCiStateRow>(
      `SELECT owner, repo, head_sha, checks, rollup, version, authored, pr_numbers,
              truncated, seeded_at, projection_repair_pending, first_seen_at, updated_at
         FROM pr_head_ci_state
        WHERE owner = $1 AND repo = $2 AND head_sha = $3
        FOR UPDATE`,
      [input.owner, input.repo, input.headSha],
    );
    const row = rows[0];
    if (!row) {
      throw new AppError({
        domain: "ci",
        kind: mode === "initial-seed" ? "head_state_lock_missed" : "head_state_missing",
        message:
          mode === "initial-seed"
            ? "pr_head_ci_state lock missed after seed insert"
            : "pr_head_ci_state missing for pending refresh",
      });
    }
    if (mode === "initial-seed" && row.seeded_at != null) {
      const mapped = mapLoadedRow(row);
      return { row: mapped, previousRollup: mapped.rollup };
    }
    if (mode === "pending-refresh" && row.seeded_at == null) {
      throw new AppError({
        domain: "ci",
        kind: "head_state_unseeded",
        message: "pr_head_ci_state is unseeded for pending refresh",
      });
    }
    const previousRollup = asRollup(row.rollup);
    const merged = mergeGithubSnapshotIntoChecks({
      stored: asCheckMap(row.checks),
      storedTruncated: row.truncated,
      checkRuns: input.checkRuns,
      legacyStatuses: input.legacyStatuses,
      identity: { githubAppId: input.githubAppId },
      checkRunsComplete: input.checkRunsComplete,
      maxChecks: CI_STATE_MAX_CHECKS,
      mode,
    });
    const rollupChanged = merged.rollup !== previousRollup;
    const truncatedChanged = merged.truncated !== row.truncated;
    if (
      mode === "pending-refresh" &&
      !merged.materialChange &&
      !rollupChanged &&
      !truncatedChanged
    ) {
      return { row: mapLoadedRow(row), previousRollup };
    }
    const nextVersion =
      mode === "initial-seed" || merged.materialChange || rollupChanged
        ? Number(row.version) + 1
        : Number(row.version);
    const updated = await client.query<LoadedCiStateRow>(
      `UPDATE pr_head_ci_state
          SET checks = $4::jsonb,
              rollup = $5,
              version = $6,
              truncated = $7,
              seeded_at = COALESCE(seeded_at, now()),
              updated_at = now()
        WHERE owner = $1 AND repo = $2 AND head_sha = $3
        RETURNING owner, repo, head_sha, checks, rollup, version, authored, pr_numbers,
                  truncated, seeded_at, projection_repair_pending, first_seen_at, updated_at`,
      [
        input.owner,
        input.repo,
        input.headSha,
        JSON.stringify(merged.checks),
        merged.rollup,
        nextVersion,
        merged.truncated,
      ],
    );
    const saved = updated.rows[0];
    if (!saved) {
      throw new AppError({
        domain: "ci",
        kind: "head_state_missing",
        message: "pr_head_ci_state missing after snapshot update",
      });
    }
    return { row: mapLoadedRow(saved), previousRollup };
  });
}

export function seedPrHeadCiStateFromSnapshot(pool: Pool, input: GithubSnapshotWriteInput) {
  return applyGithubSnapshot(pool, input, "initial-seed");
}

export function refreshPrHeadCiFromGithubSnapshot(pool: Pool, input: GithubSnapshotWriteInput) {
  return applyGithubSnapshot(pool, input, "pending-refresh");
}

export function isEffectiveVerificationSignalTransition(
  prior: VerificationSignalPrior | null,
  next: {
    readonly active: boolean;
    readonly headSha: string;
    readonly reason?: VerificationFailureReason;
  },
): boolean {
  if (prior == null || !prior.active) return next.active;
  if (!next.active) return prior.headSha === next.headSha;
  if (prior.headSha !== next.headSha) return true;
  return (prior.reason ?? "generic") !== (next.reason ?? "generic");
}

export async function advancePrHeadCiRevisionForVerificationSignal(
  client: PoolClient,
  input: {
    readonly owner: string;
    readonly repo: string;
    readonly headSha: string;
    readonly effective: boolean;
  },
): Promise<{ readonly version: number; readonly bumped: boolean }> {
  await client.query(
    `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version)
     VALUES ($1, $2, $3, '{}'::jsonb, 'none', 0)
     ON CONFLICT (owner, repo, head_sha) DO NOTHING`,
    [input.owner, input.repo, input.headSha],
  );
  const { rows } = await client.query<{ version: string | number }>(
    `SELECT version FROM pr_head_ci_state
      WHERE owner = $1 AND repo = $2 AND head_sha = $3
      FOR UPDATE`,
    [input.owner, input.repo, input.headSha],
  );
  const row = rows[0];
  if (!row) {
    throw new AppError({
      domain: "ci",
      kind: "head_state_lock_missed",
      message: "pr_head_ci_state lock missed after verification revision insert",
    });
  }
  const currentVersion = Number(row.version);
  if (!input.effective) return { version: currentVersion, bumped: false };
  const nextVersion = currentVersion + 1;
  await client.query(
    `UPDATE pr_head_ci_state SET version = $4, updated_at = now()
      WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
    [input.owner, input.repo, input.headSha, nextVersion],
  );
  return { version: nextVersion, bumped: true };
}

function headCiSingletonKey(owner: string, repo: string, headSha: string): string {
  return `${owner}/${repo}:${headSha}`;
}

export function ciProjectionRetryDedupeSuffix(version: number, attempt: number): string {
  return `retry:v${version}:a${attempt}`;
}

export async function hasLiveCiProjectionRetry(
  pool: Pool,
  params: {
    readonly owner: string;
    readonly repo: string;
    readonly headSha: string;
    readonly version: number;
    readonly minAttempt?: number;
  },
): Promise<boolean> {
  const minAttempt = Math.max(1, params.minAttempt ?? 1);
  if (minAttempt > CI_PROJECTION_MAX_RETRIES) return false;
  const singletonKey = headCiSingletonKey(params.owner, params.repo, params.headSha);
  const keys: string[] = [];
  for (let attempt = minAttempt; attempt <= CI_PROJECTION_MAX_RETRIES; attempt += 1) {
    keys.push(`${singletonKey}:${ciProjectionRetryDedupeSuffix(params.version, attempt)}`);
  }
  const { rows } = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pgboss.job
        WHERE name = $1
          AND singleton_key = ANY($2::text[])
          AND state IN ('created', 'active', 'retry')
     ) AS exists`,
    [CI_PROJECTION_QUEUE, keys],
  );
  return rows[0]?.exists === true;
}

export async function listProjectionRepairPendingHeads(
  pool: Pool,
  limit: number,
): Promise<readonly ProjectionRepairCandidate[]> {
  const { rows } = await pool.query<{
    owner: string;
    repo: string;
    head_sha: string;
    version: string | number;
    installation_id: string | number | null;
  }>(
    `WITH repair_candidates AS (
       SELECT s.owner, s.repo, s.head_sha, s.version, s.updated_at
         FROM pr_head_ci_state s
        WHERE s.projection_repair_pending = true
       UNION
       SELECT s.owner, s.repo, s.head_sha, s.version, s.updated_at
         FROM pr_head_ci_state s
         JOIN github_head_ci_sources c
           ON c.owner = s.owner AND c.repo = s.repo AND c.head_sha = s.head_sha
         JOIN github_repository_capabilities o
           ON o.installation_id = c.installation_id AND o.owner = c.owner AND o.repo = c.repo
        WHERE c.generation < o.generation
           OR (
             c.generation = o.generation AND c.access <> 'denied'
             AND o.capabilities->>(CASE c.source WHEN 'checks' THEN 'checksRead' ELSE 'statusesRead' END) = 'denied'
           )
     )
     SELECT s.owner, s.repo, s.head_sha, s.version,
            COALESCE((
              SELECT c.installation_id
                FROM github_head_ci_sources c
                JOIN github_repository_capabilities o
                  ON o.installation_id = c.installation_id AND o.owner = c.owner AND o.repo = c.repo
               WHERE c.owner = s.owner AND c.repo = s.repo AND c.head_sha = s.head_sha
                 AND (c.generation < o.generation OR (
                   c.generation = o.generation AND c.access <> 'denied'
                   AND o.capabilities->>(CASE c.source WHEN 'checks' THEN 'checksRead' ELSE 'statusesRead' END) = 'denied'
                 ))
               ORDER BY c.installation_id LIMIT 1
            ), (
              SELECT w.installation_id FROM agent_work_items w
               WHERE w.owner = s.owner AND w.repo = s.repo AND w.head_sha = s.head_sha
               ORDER BY w.created_at DESC LIMIT 1
            )) AS installation_id
       FROM repair_candidates s
      WHERE NOT EXISTS (
          SELECT 1
            FROM generate_series(1, $3::int) AS attempt
            JOIN pgboss.job j
              ON j.name = $2
             AND j.singleton_key = s.owner || '/' || s.repo || ':' || s.head_sha
                                   || ':retry:v' || s.version::text || ':a' || attempt::text
             AND j.state IN ('created', 'active', 'retry')
        )
      ORDER BY s.updated_at ASC LIMIT $1::int`,
    [limit, CI_PROJECTION_QUEUE, CI_PROJECTION_MAX_RETRIES],
  );
  return rows.map((row) => ({
    owner: row.owner,
    repo: row.repo,
    headSha: row.head_sha,
    version: parsePgNonNegBigint(row.version, "version"),
    installationId:
      row.installation_id == null || Number(row.installation_id) <= 0
        ? null
        : parsePgOptionalPositiveBigint(row.installation_id, "installation_id"),
  }));
}

export async function clearProjectionRepairPending(
  pool: Pool | PoolClient,
  owner: string,
  repo: string,
  headSha: string,
  expectedVersion?: number,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE pr_head_ci_state SET projection_repair_pending = false, updated_at = now()
      WHERE owner = $1 AND repo = $2 AND head_sha = $3
        AND projection_repair_pending = true
        AND ($4::bigint IS NULL OR version = $4)`,
    [owner, repo, headSha, expectedVersion ?? null],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function deleteExpiredPrHeadCiState(
  pool: Pool,
  agentWorkRetentionSeconds: number,
): Promise<number> {
  let deleted = 0;
  for (;;) {
    const result = await pool.query(
      `DELETE FROM pr_head_ci_state AS target
        WHERE (target.owner, target.repo, target.head_sha) IN (
          SELECT s.owner, s.repo, s.head_sha FROM pr_head_ci_state s
           WHERE s.updated_at < now() - ($1::bigint * interval '1 second')
             AND NOT EXISTS (
               SELECT 1 FROM agent_work_items w
                WHERE w.owner = s.owner AND w.repo = s.repo AND w.head_sha = s.head_sha
             )
           ORDER BY s.updated_at ASC
           LIMIT $2::int
        )
          AND target.updated_at < now() - ($1::bigint * interval '1 second')
          AND NOT EXISTS (
            SELECT 1 FROM agent_work_items w
             WHERE w.owner = target.owner AND w.repo = target.repo AND w.head_sha = target.head_sha
          )`,
      [agentWorkRetentionSeconds, RETENTION_DELETE_BATCH_SIZE],
    );
    const batch = result.rowCount ?? 0;
    deleted += batch;
    if (batch < RETENTION_DELETE_BATCH_SIZE) return deleted;
  }
}

export async function loadRenderableHeadCi(
  pool: Pool,
  owner: string,
  repo: string,
  headSha: string,
  installationId?: number,
): Promise<RenderableHeadCi> {
  const sourceAvailability =
    installationId == null
      ? undefined
      : await loadGithubCiSourceAvailability(pool, { installationId, owner, repo, headSha });
  const row = await loadPrHeadCiState(pool, owner, repo, headSha);
  if (!row) return waitingCiSummary(0);
  if (
    headCiNeedsSeed(row) &&
    sourceAvailability?.checks.access !== "denied" &&
    sourceAvailability?.statuses.access !== "denied"
  ) {
    return waitingCiSummary(row.version);
  }
  return ciSummaryFromFacts(row.checks, row.version, row.authored, {
    checkRunsComplete: headCiFactsAreComplete(row.rollup),
    sourceAvailability,
  });
}

export function isHeadCiSeedPullRequest(action: string, headSha: string): boolean {
  return action !== "closed" && AUTOMATED_PR_ACTIONS.has(action) && headSha !== DEFERRED_HEAD_SHA;
}

export function shouldSeedHeadCiFromPullRequest(
  action: string,
  headSha: string,
  row: Pick<PrHeadCiStateRow, "seededAt"> | null,
): boolean {
  return isHeadCiSeedPullRequest(action, headSha) && headCiNeedsSeed(row);
}

function ciProjectionCorrelations(data: CiProjectionJobData): JobCorrelation[] {
  const correlations = new Map<string, JobCorrelation>();
  for (const identity of [...(data.correlations ?? []), data]) {
    const correlation: JobCorrelation = {
      ...(identity.webhookEventId ? { webhookEventId: identity.webhookEventId } : {}),
      ...(identity.delivery ? { delivery: identity.delivery } : {}),
    };
    if (Object.keys(correlation).length > 0) {
      correlations.set(JSON.stringify(correlation), correlation);
    }
  }
  return [...correlations.values()];
}

export function ciProjectionDue(
  row: Pick<PrHeadCiStateRow, "seededAt" | "version"> | null,
  renderedVersion: number,
): boolean {
  return headCiNeedsSeed(row) || (row != null && row.version > renderedVersion);
}

export async function requestHeadCiProjection(
  boss: PgBoss | undefined,
  head: Omit<CiProjectionJobData, "kind">,
  schedule: HeadCiProjectionSchedule,
): Promise<HeadCiProjectionResult> {
  if (!boss) return "skipped";
  if (schedule.kind === "when_due") {
    if (head.installationId <= 0) return "skipped";
    const row = await loadPrHeadCiState(schedule.pool, head.owner, head.repo, head.headSha);
    if (!ciProjectionDue(row, schedule.renderedVersion)) return "skipped";
  }
  const data: CiProjectionJobData = { kind: "ci_projection", ...head };
  const singletonKey = headCiSingletonKey(data.owner, data.repo, data.headSha);
  const group = { id: installationGroupId(data.installationId) };

  if (schedule.kind === "after") {
    const startAfter = Math.max(1, schedule.seconds);
    const jobId = await boss.send(CI_PROJECTION_QUEUE, data, {
      startAfter,
      singletonKey: `${singletonKey}:${schedule.dedupeSuffix ?? "deferred"}`,
      singletonSeconds: startAfter,
      priority: 40,
      group,
    });
    return jobId == null ? "already_present" : "enqueued";
  }

  if (schedule.kind === "intake") {
    const correlations = ciProjectionCorrelations(data);
    const payload = correlations.length > 0 ? { ...data, correlations } : data;
    const jobId = await boss.sendDebounced(
      CI_PROJECTION_QUEUE,
      payload,
      { db: pgBossDb(schedule.client), priority: 40, group },
      CI_PROJECTION_DEBOUNCE_SECONDS,
      singletonKey,
    );
    if (jobId != null) return "enqueued";
    if (correlations.length > 0) {
      const { rows } = await schedule.client.query<{ id: string }>(
        `UPDATE pgboss.job
            SET data = jsonb_set(data, '{correlations}', (
              SELECT jsonb_agg(DISTINCT correlation)
                FROM jsonb_array_elements(
                  COALESCE(data->'correlations', '[]'::jsonb)
                  || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
                    'webhookEventId', NULLIF(data->>'webhookEventId', ''),
                    'delivery', NULLIF(data->>'delivery', '')
                  )))
                  || $8::jsonb
                ) AS identities(correlation)
               WHERE correlation <> '{}'::jsonb
            ))
          WHERE name = $1
            AND COALESCE(singleton_key, '') = $2
            AND singleton_on = 'epoch'::timestamp + '1s'::interval
              * ($3::float8 * floor((date_part('epoch', now()) + $3::float8) / $3::float8))
            AND state <> 'cancelled'
            AND data->>'owner' = $4 AND data->>'repo' = $5
            AND data->>'headSha' = $6 AND data->>'installationId' = $7::text
          RETURNING id`,
        [
          CI_PROJECTION_QUEUE,
          singletonKey,
          CI_PROJECTION_DEBOUNCE_SECONDS,
          data.owner,
          data.repo,
          data.headSha,
          data.installationId,
          JSON.stringify(correlations),
        ],
      );
      if (rows.length !== 1) {
        throw new AppError({
          domain: "agent_work",
          kind: "ci_projection_correlation_missing",
          message: "CI projection correlation target is missing",
          context: {
            queue: CI_PROJECTION_QUEUE,
            owner: data.owner,
            repo: data.repo,
            headSha: data.headSha,
          },
        });
      }
    }
    return "already_present";
  }

  const jobId = await boss.sendDebounced(
    CI_PROJECTION_QUEUE,
    data,
    { priority: 40, group },
    CI_PROJECTION_DEBOUNCE_SECONDS,
    singletonKey,
  );
  return jobId == null ? "already_present" : "enqueued";
}

export function ciWorkTelemetryFromRow(row: PrHeadCiStateRow | null): CiWorkTelemetry {
  if (!row) return { rollup: "none", failingCount: 0, authored: false };
  return {
    rollup: row.rollup,
    failingCount: Object.values(row.checks).filter(isCheckFactFailing).length,
    authored: parseCiAuthoredCache(row.authored) != null,
    ...(row.rollup === "unknown" ? { unavailableReason: "incomplete" } : {}),
  };
}

export async function loadCiWorkTelemetry(
  pool: Pool,
  owner: string,
  repo: string,
  headSha: string,
): Promise<CiWorkTelemetry> {
  try {
    return ciWorkTelemetryFromRow(await loadPrHeadCiState(pool, owner, repo, headSha));
  } catch (error) {
    const code = errorCode(error);
    logWarn("ci_work_telemetry_load_failed", {
      owner,
      repo,
      headSha,
      message: errorMessage(error),
      ...(code != null ? { errorCode: code } : {}),
    });
    return { rollup: "none", failingCount: 0, authored: false };
  }
}

export async function scanProjectionRepairPending(params: {
  readonly pool: Pool;
  readonly boss: PgBoss;
  readonly limit?: number;
}): Promise<ProjectionRepairScanReport> {
  const pending = await listProjectionRepairPendingHeads(
    params.pool,
    params.limit ?? CI_PROJECTION_REPAIR_BATCH_SIZE,
  );
  let enqueued = 0;
  let unreachable = 0;
  let skippedNoInstallation = 0;
  for (const candidate of pending) {
    if (candidate.installationId == null) {
      skippedNoInstallation += 1;
      unreachable += 1;
      logWarn("ci_projection_repair_unreachable", {
        owner: candidate.owner,
        repo: candidate.repo,
        headSha: candidate.headSha,
        reason: "no_associated_work",
      });
      await clearProjectionRepairPending(
        params.pool,
        candidate.owner,
        candidate.repo,
        candidate.headSha,
      );
      continue;
    }
    const result = await requestHeadCiProjection(
      params.boss,
      {
        installationId: candidate.installationId,
        owner: candidate.owner,
        repo: candidate.repo,
        headSha: candidate.headSha,
      },
      { kind: "debounced" },
    );
    if (result === "enqueued") enqueued += 1;
    logDebug("ci_projection_repair_enqueued", {
      owner: candidate.owner,
      repo: candidate.repo,
      headSha: candidate.headSha,
      result,
    });
  }
  return { pendingScanned: pending.length, enqueued, unreachable, skippedNoInstallation };
}
