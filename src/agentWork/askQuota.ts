import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { AgentRunnerUsageMetadata } from "../agent/providers.ts";
import { parsePgNonNegBigint } from "../db/decode.ts";
import { withTransaction } from "../db/postgres.ts";
import { AppError } from "../errors/appError.ts";
import {
  DEFAULT_ASK_ACTOR_BURST,
  DEFAULT_ASK_ACTOR_MAX_OUTSTANDING,
  DEFAULT_ASK_ACTOR_REFILL_SECONDS,
  DEFAULT_ASK_INSTALLATION_BURST,
  DEFAULT_ASK_INSTALLATION_MAX_OUTSTANDING,
  DEFAULT_ASK_INSTALLATION_REFILL_SECONDS,
  DEFAULT_ASK_PROVIDER_BUDGET_TOKENS,
  DEFAULT_ASK_PROVIDER_BUDGET_WINDOW_SECONDS,
  DEFAULT_ASK_PROVIDER_RESERVATION_TOKENS,
  DEFAULT_ASK_REPOSITORY_BURST,
  DEFAULT_ASK_REPOSITORY_MAX_OUTSTANDING,
  DEFAULT_ASK_REPOSITORY_REFILL_SECONDS,
  type Config,
} from "../settings/index.ts";
import { createAskWorkItem } from "./intake/workItemRepository.ts";
import { refillTokenBalance } from "./tokenBucket.ts";
import { prResourceKey } from "./types.ts";

export type AskQuotaConfig = Config["ask"];

export type AskQuotaRejectionReason =
  | "actor_outstanding"
  | "actor_rate"
  | "repository_outstanding"
  | "repository_rate"
  | "installation_outstanding"
  | "installation_rate"
  | "provider_budget";

export type AskQuotaAdmission =
  | { readonly kind: "admitted"; readonly providerReservationTokens: number }
  | { readonly kind: "throttled"; readonly reason: AskQuotaRejectionReason };

export type AskAdmission =
  | { readonly kind: "retained"; readonly id: string; readonly webhookEventId: string | null }
  | {
      readonly kind: "admitted";
      readonly id: string;
      readonly created: boolean;
      readonly providerReservationTokens: number;
    }
  | { readonly kind: "throttled"; readonly reason: AskQuotaRejectionReason };

type AskQuotaScope = "actor" | "repository" | "installation";
type ScopeDescriptor = {
  readonly scope: AskQuotaScope;
  readonly key: string;
  readonly maxOutstanding: number;
  readonly burst: number;
  readonly refillSeconds: number;
};
type LoadedBucket = {
  readonly scope: AskQuotaScope;
  readonly key: string;
  readonly tokenBalance: number;
  readonly outstandingCount: number;
  readonly providerTokensUsed: number;
  readonly providerTokensReserved: number;
};

export function defaultAskQuotaConfig(): AskQuotaConfig {
  return {
    actorMaxOutstanding: DEFAULT_ASK_ACTOR_MAX_OUTSTANDING,
    repositoryMaxOutstanding: DEFAULT_ASK_REPOSITORY_MAX_OUTSTANDING,
    installationMaxOutstanding: DEFAULT_ASK_INSTALLATION_MAX_OUTSTANDING,
    actorBurst: DEFAULT_ASK_ACTOR_BURST,
    repositoryBurst: DEFAULT_ASK_REPOSITORY_BURST,
    installationBurst: DEFAULT_ASK_INSTALLATION_BURST,
    actorRefillSeconds: DEFAULT_ASK_ACTOR_REFILL_SECONDS,
    repositoryRefillSeconds: DEFAULT_ASK_REPOSITORY_REFILL_SECONDS,
    installationRefillSeconds: DEFAULT_ASK_INSTALLATION_REFILL_SECONDS,
    providerBudgetTokens: DEFAULT_ASK_PROVIDER_BUDGET_TOKENS,
    providerBudgetWindowSeconds: DEFAULT_ASK_PROVIDER_BUDGET_WINDOW_SECONDS,
    providerReservationTokens: DEFAULT_ASK_PROVIDER_RESERVATION_TOKENS,
  };
}

export function resolveAskQuotaConfig(config: Partial<AskQuotaConfig> | undefined): AskQuotaConfig {
  return { ...defaultAskQuotaConfig(), ...config };
}

export function createAskExecutionId(): string {
  return randomUUID();
}

function nonNegNum(value: string | number): number {
  return parsePgNonNegBigint(value, "ask_quota_counter");
}

const instKey = (id: number) => `installation:${id}`;
const repoKey = (id: number, owner: string, repo: string) =>
  `repository:${id}:${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}`;
const actorKey = (id: number, commenterId: number) => `actor:${id}:${commenterId}`;

async function lockAndRefillBucket(
  client: PoolClient,
  desc: ScopeDescriptor,
  config: AskQuotaConfig,
): Promise<LoadedBucket> {
  const { rows } = await client.query<{
    token_balance: number;
    outstanding_count: number;
    provider_tokens_used: string | number;
    provider_tokens_reserved: string | number;
    db_now_ms: string | number;
    last_refill_ms: string | number;
    window_expired: boolean;
  }>(
    `INSERT INTO ask_quota_buckets (
       scope, scope_key, token_balance, last_refill_at,
       outstanding_count, provider_tokens_used, provider_tokens_reserved,
       provider_window_started_at, updated_at
     ) VALUES ($1, $2, $3, clock_timestamp(), 0, 0, 0, clock_timestamp(), clock_timestamp())
     ON CONFLICT (scope, scope_key) DO UPDATE
       SET updated_at = ask_quota_buckets.updated_at
     RETURNING token_balance,
               outstanding_count,
               provider_tokens_used,
               provider_tokens_reserved,
               EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS db_now_ms,
               EXTRACT(EPOCH FROM last_refill_at) * 1000 AS last_refill_ms,
               (clock_timestamp() - provider_window_started_at >= ($4::bigint * interval '1 second')) AS window_expired`,
    [desc.scope, desc.key, desc.burst, config.providerBudgetWindowSeconds],
  );
  const row = rows[0];
  if (!row) {
    throw new AppError({
      domain: "agent_work",
      kind: "ask_quota_bucket_missing",
      message: `Ask quota bucket ${desc.scope}/${desc.key} was not created`,
      context: { scope: desc.scope },
    });
  }
  const dbNowMs = Number(row.db_now_ms);
  const lastRefillMs = Number(row.last_refill_ms);
  const tokenBalance = refillTokenBalance({
    tokenBalance: row.token_balance,
    lastRefillAt: Number.isFinite(lastRefillMs) ? lastRefillMs : dbNowMs,
    now: Number.isFinite(dbNowMs) ? dbNowMs : Date.now(),
    burst: desc.burst,
    refillSeconds: desc.refillSeconds,
  });
  const resetProviderWindow =
    desc.scope === "installation" && config.providerBudgetTokens > 0 && row.window_expired;
  const providerTokensUsed = resetProviderWindow ? 0 : nonNegNum(row.provider_tokens_used);
  await client.query(
    `UPDATE ask_quota_buckets
        SET token_balance = $3,
            last_refill_at = clock_timestamp(),
            provider_tokens_used = CASE WHEN $4::boolean THEN 0 ELSE provider_tokens_used END,
            provider_window_started_at = CASE
              WHEN $4::boolean THEN clock_timestamp()
              ELSE provider_window_started_at
            END,
            updated_at = clock_timestamp()
      WHERE scope = $1 AND scope_key = $2`,
    [desc.scope, desc.key, tokenBalance, resetProviderWindow],
  );
  return {
    scope: desc.scope,
    key: desc.key,
    tokenBalance,
    outstandingCount: row.outstanding_count,
    providerTokensUsed,
    providerTokensReserved: nonNegNum(row.provider_tokens_reserved),
  };
}

async function releaseAskQuotaReservation(client: PoolClient, workItemId: string) {
  const { rows } = await client.query<{
    actor_scope_key: string;
    repository_scope_key: string;
    installation_scope_key: string;
    reserved_provider_tokens: string | number;
    released_at: Date | null;
  }>(
    `SELECT actor_scope_key, repository_scope_key, installation_scope_key,
            reserved_provider_tokens, released_at
       FROM ask_quota_reservations WHERE work_item_id = $1 FOR UPDATE`,
    [workItemId],
  );
  const res = rows[0];
  if (!res || res.released_at != null) return;
  await client.query(
    "UPDATE ask_quota_reservations SET released_at = clock_timestamp() WHERE work_item_id = $1 AND released_at IS NULL",
    [workItemId],
  );
  const decrements: readonly [AskQuotaScope, string, number][] = [
    ["installation", res.installation_scope_key, nonNegNum(res.reserved_provider_tokens)],
    ["repository", res.repository_scope_key, 0],
    ["actor", res.actor_scope_key, 0],
  ];
  for (const [scope, key, reserved] of decrements) {
    const upd = await client.query(
      `UPDATE ask_quota_buckets
          SET outstanding_count = GREATEST(0, outstanding_count - 1),
              provider_tokens_reserved = GREATEST(0, provider_tokens_reserved - $3),
              updated_at = clock_timestamp()
        WHERE scope = $1 AND scope_key = $2`,
      [scope, key, reserved],
    );
    if ((upd.rowCount ?? 0) === 0) {
      throw new AppError({
        domain: "agent_work",
        kind: "ask_quota_bucket_missing_on_release",
        message: `Ask quota bucket ${scope}/${key} was missing during release`,
        context: { scope },
      });
    }
  }
  await client.query(
    "DELETE FROM ask_quota_reservations WHERE work_item_id = $1 AND released_at IS NOT NULL",
    [workItemId],
  );
}

export async function recordAskProviderUsage(
  pool: Pool,
  params: {
    readonly workItemId: string;
    readonly executionId: string;
    readonly usage?: AgentRunnerUsageMetadata;
  },
) {
  const totalTokens = params.usage?.totalTokens;
  if (totalTokens == null || !Number.isFinite(totalTokens) || totalTokens < 0) return;
  if (!params.executionId) {
    throw new AppError({
      domain: "agent_work",
      kind: "ask_quota_execution_id_missing",
      message: "Ask quota usage recording requires an execution id",
      context: { workItemId: params.workItemId },
    });
  }
  const actualTokens = Math.floor(totalTokens);
  await withTransaction(pool, { retryable: true }, async (client) => {
    const resRows = await client.query<{
      installation_scope_key: string;
      reserved_provider_tokens: string | number;
      provider_usage_known: boolean;
      released_at: Date | null;
      unknown_usage_charged: string | number;
      unknown_usage_window_text: string | null;
    }>(
      `SELECT installation_scope_key, reserved_provider_tokens, provider_usage_known,
              released_at, unknown_usage_charged,
              unknown_usage_window_started_at::text AS unknown_usage_window_text
         FROM ask_quota_reservations WHERE work_item_id = $1 FOR UPDATE`,
      [params.workItemId],
    );
    const res = resRows.rows[0];
    if (!res) return;

    const existing = await client.query<{ provider_tokens_used: string | number }>(
      `SELECT provider_tokens_used FROM ask_quota_execution_receipts
        WHERE work_item_id = $1 AND execution_id = $2 FOR UPDATE`,
      [params.workItemId, params.executionId],
    );
    if (existing.rows[0]) {
      if (nonNegNum(existing.rows[0].provider_tokens_used) !== actualTokens) {
        throw new AppError({
          domain: "agent_work",
          kind: "ask_quota_execution_conflict",
          message: "Ask quota execution received a conflicting final usage report",
          context: { workItemId: params.workItemId },
        });
      }
      return;
    }

    const bucket = await client.query<{ bucket_window_text: string }>(
      `SELECT provider_window_started_at::text AS bucket_window_text FROM ask_quota_buckets
        WHERE scope = 'installation' AND scope_key = $1 FOR UPDATE`,
      [res.installation_scope_key],
    );
    if (!bucket.rows[0]) {
      throw new AppError({
        domain: "agent_work",
        kind: "ask_quota_provider_bucket_missing",
        message: "Ask provider quota bucket was missing while recording usage",
      });
    }

    await client.query(
      "INSERT INTO ask_quota_execution_receipts (work_item_id, execution_id, provider_tokens_used) VALUES ($1, $2, $3)",
      [params.workItemId, params.executionId, actualTokens],
    );

    const unknownCharged = nonNegNum(res.unknown_usage_charged);
    const sameWindow =
      res.unknown_usage_window_text == null ||
      res.unknown_usage_window_text === bucket.rows[0].bucket_window_text;

    if (res.released_at != null && unknownCharged > 0 && !sameWindow) {
      await client.query(
        `UPDATE ask_quota_reservations
            SET provider_usage_known = true,
                provider_tokens_used = provider_tokens_used + $2,
                updated_at = clock_timestamp()
          WHERE work_item_id = $1`,
        [params.workItemId, actualTokens],
      );
      return;
    }

    const reservedRelease =
      !res.provider_usage_known && res.released_at == null
        ? nonNegNum(res.reserved_provider_tokens)
        : 0;
    const usedDelta =
      res.provider_usage_known || res.released_at == null
        ? actualTokens
        : actualTokens - unknownCharged;
    await client.query(
      `UPDATE ask_quota_reservations
          SET provider_usage_known = true,
              provider_tokens_used = provider_tokens_used + $2,
              reserved_provider_tokens = 0,
              unknown_usage_charged = 0,
              unknown_usage_window_started_at = NULL,
              updated_at = clock_timestamp()
        WHERE work_item_id = $1`,
      [params.workItemId, actualTokens],
    );
    await client.query(
      `UPDATE ask_quota_buckets
          SET provider_tokens_reserved = GREATEST(0, provider_tokens_reserved - $2),
              provider_tokens_used = GREATEST(0, provider_tokens_used + $3),
              updated_at = clock_timestamp()
        WHERE scope = 'installation' AND scope_key = $1`,
      [res.installation_scope_key, reservedRelease, usedDelta],
    );
  });
}

export async function deleteExpiredAskQuotaState(
  pool: Pool,
  retentionSeconds: number,
  batchSize: number,
): Promise<number> {
  let deleted = 0;
  for (;;) {
    const result = await pool.query(
      `DELETE FROM ask_quota_buckets
        WHERE (scope, scope_key) IN (
          SELECT b.scope, b.scope_key FROM ask_quota_buckets b
           WHERE b.updated_at < now() - ($1::bigint * interval '1 second')
             AND b.outstanding_count = 0 AND b.provider_tokens_reserved = 0
             AND NOT (
               b.scope = 'actor'
               AND EXISTS (
                 SELECT 1 FROM ask_quota_reservations r
                  WHERE r.released_at IS NULL AND r.actor_scope_key = b.scope_key
               )
             )
             AND NOT (
               b.scope = 'repository'
               AND EXISTS (
                 SELECT 1 FROM ask_quota_reservations r
                  WHERE r.released_at IS NULL AND r.repository_scope_key = b.scope_key
               )
             )
             AND NOT (
               b.scope = 'installation'
               AND EXISTS (
                 SELECT 1 FROM ask_quota_reservations r
                  WHERE r.released_at IS NULL AND r.installation_scope_key = b.scope_key
               )
             )
           LIMIT $2::int
        )`,
      [retentionSeconds, batchSize],
    );
    const batch = result.rowCount ?? 0;
    deleted += batch;
    if (batch < batchSize) return deleted;
  }
}

export async function admitAsk(
  client: PoolClient,
  input: Parameters<typeof createAskWorkItem>[1] & { readonly commenterId: number },
  config: AskQuotaConfig,
): Promise<AskAdmission> {
  const resourceKey = prResourceKey(input.ref.owner, input.ref.repo, input.ref.prNumber);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify([
      "ask_mention_intake",
      input.ref.installationId,
      resourceKey,
      input.replyTarget.kind,
      input.commentId,
    ]),
  ]);
  const existing = await client.query<{ id: string; webhook_event_id: string | null }>(
    `SELECT id, webhook_event_id FROM agent_work_items
      WHERE type = 'ask' AND installation_id = $1 AND resource_key = $2
        AND payload->'replyTarget'->>'kind' = $3 AND payload->>'commentId' = $4
      ORDER BY CASE WHEN webhook_event_id = $5::uuid THEN 0 ELSE 1 END, created_at, id
      LIMIT 1`,
    [
      input.ref.installationId,
      resourceKey,
      input.replyTarget.kind,
      String(input.commentId),
      input.webhookEventId,
    ],
  );
  if (existing.rows[0]) {
    return {
      kind: "retained",
      id: existing.rows[0].id,
      webhookEventId: existing.rows[0].webhook_event_id,
    };
  }

  const workItemId = input.workItemId ?? randomUUID();
  const descriptors: readonly ScopeDescriptor[] = [
    {
      scope: "installation",
      key: instKey(input.ref.installationId),
      maxOutstanding: config.installationMaxOutstanding,
      burst: config.installationBurst,
      refillSeconds: config.installationRefillSeconds,
    },
    {
      scope: "repository",
      key: repoKey(input.ref.installationId, input.ref.owner, input.ref.repo),
      maxOutstanding: config.repositoryMaxOutstanding,
      burst: config.repositoryBurst,
      refillSeconds: config.repositoryRefillSeconds,
    },
    {
      scope: "actor",
      key: actorKey(input.ref.installationId, input.commenterId),
      maxOutstanding: config.actorMaxOutstanding,
      burst: config.actorBurst,
      refillSeconds: config.actorRefillSeconds,
    },
  ];
  const buckets = new Map<AskQuotaScope, LoadedBucket>();
  for (const desc of descriptors) {
    buckets.set(desc.scope, await lockAndRefillBucket(client, desc, config));
  }
  for (const scope of ["actor", "repository", "installation"] as const) {
    const desc = descriptors.find((d) => d.scope === scope);
    const bucket = buckets.get(scope);
    if (!desc || !bucket) throw new Error(`missing ask quota scope ${scope}`);
    if (bucket.outstandingCount >= desc.maxOutstanding) {
      return { kind: "throttled", reason: `${scope}_outstanding` };
    }
    if (bucket.tokenBalance < 1) return { kind: "throttled", reason: `${scope}_rate` };
  }
  const instBucket = buckets.get("installation");
  if (!instBucket) throw new Error("missing installation bucket");
  const providerReservationTokens =
    config.providerBudgetTokens > 0 ? config.providerReservationTokens : 0;
  if (
    providerReservationTokens > 0 &&
    instBucket.providerTokensUsed + instBucket.providerTokensReserved + providerReservationTokens >
      config.providerBudgetTokens
  ) {
    return { kind: "throttled", reason: "provider_budget" };
  }
  for (const desc of descriptors) {
    const bucket = buckets.get(desc.scope);
    if (!bucket) continue;
    await client.query(
      `UPDATE ask_quota_buckets
          SET token_balance = $3, outstanding_count = outstanding_count + 1, updated_at = clock_timestamp()
        WHERE scope = $1 AND scope_key = $2`,
      [desc.scope, desc.key, bucket.tokenBalance - 1],
    );
  }
  if (providerReservationTokens > 0) {
    await client.query(
      `UPDATE ask_quota_buckets
          SET provider_tokens_reserved = provider_tokens_reserved + $2, updated_at = clock_timestamp()
        WHERE scope = 'installation' AND scope_key = $1`,
      [instKey(input.ref.installationId), providerReservationTokens],
    );
  }
  await client.query(
    `INSERT INTO ask_quota_reservations (
       work_item_id, actor_scope_key, repository_scope_key, installation_scope_key, reserved_provider_tokens
     ) VALUES ($1, $2, $3, $4, $5)`,
    [
      workItemId,
      actorKey(input.ref.installationId, input.commenterId),
      repoKey(input.ref.installationId, input.ref.owner, input.ref.repo),
      instKey(input.ref.installationId),
      providerReservationTokens,
    ],
  );

  const inserted = await createAskWorkItem(client, { ...input, workItemId });
  if (!inserted.created) await releaseAskQuotaReservation(client, workItemId);
  return { kind: "admitted", ...inserted, providerReservationTokens };
}
