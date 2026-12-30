import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../db/postgres.ts";
import { AppError } from "../errors/appError.ts";
import type {
  QuotaAdmissionRequest,
  QuotaAdmissionResult,
  QuotaFeature,
  TenantScope,
  UniversalQuotaEngine,
} from "../security/contracts.ts";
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
} from "../settings/index.ts";

export type QuotaScope = "actor" | "repository" | "installation";

export type UniversalQuotaScopeLimits = {
  readonly maxOutstanding: number;
  readonly burst: number;
  readonly refillSeconds: number;
};

export type UniversalQuotaFeatureLimits = {
  readonly actor: UniversalQuotaScopeLimits;
  readonly repository: UniversalQuotaScopeLimits;
  readonly installation: UniversalQuotaScopeLimits;
  readonly providerBudgetTokens?: number;
  readonly providerBudgetWindowSeconds?: number;
  readonly providerReservationTokens?: number;
};

export type UniversalQuotaConfig = Readonly<Record<QuotaFeature, UniversalQuotaFeatureLimits>>;

export const UNIVERSAL_QUOTA_FEATURES: readonly QuotaFeature[] = [
  "review",
  "ask",
  "description",
  "verification",
  "ci_projection",
  "ack",
];

const DEFAULT_PROVIDER_WINDOW_SECONDS = 86_400;
const DEFAULT_PROVIDER_RESERVATION_TOKENS = 16_384;

const BASE_FEATURE_LIMITS: Record<Exclude<QuotaFeature, "ask">, UniversalQuotaFeatureLimits> = {
  review: {
    actor: { maxOutstanding: 1, burst: 2, refillSeconds: 60 },
    repository: { maxOutstanding: 4, burst: 10, refillSeconds: 10 },
    installation: { maxOutstanding: 16, burst: 48, refillSeconds: 1 },
  },
  description: {
    actor: { maxOutstanding: 1, burst: 2, refillSeconds: 60 },
    repository: { maxOutstanding: 4, burst: 10, refillSeconds: 10 },
    installation: { maxOutstanding: 16, burst: 48, refillSeconds: 1 },
  },
  verification: {
    actor: { maxOutstanding: 2, burst: 4, refillSeconds: 60 },
    repository: { maxOutstanding: 8, burst: 16, refillSeconds: 10 },
    installation: { maxOutstanding: 32, burst: 64, refillSeconds: 1 },
  },
  ci_projection: {
    actor: { maxOutstanding: 4, burst: 8, refillSeconds: 30 },
    repository: { maxOutstanding: 16, burst: 32, refillSeconds: 10 },
    installation: { maxOutstanding: 64, burst: 128, refillSeconds: 1 },
  },
  ack: {
    actor: { maxOutstanding: 8, burst: 16, refillSeconds: 30 },
    repository: { maxOutstanding: 32, burst: 64, refillSeconds: 10 },
    installation: { maxOutstanding: 128, burst: 256, refillSeconds: 1 },
  },
};

export type AskQuotaLimitConfig = {
  readonly actorMaxOutstanding: number;
  readonly repositoryMaxOutstanding: number;
  readonly installationMaxOutstanding: number;
  readonly actorBurst: number;
  readonly repositoryBurst: number;
  readonly installationBurst: number;
  readonly actorRefillSeconds: number;
  readonly repositoryRefillSeconds: number;
  readonly installationRefillSeconds: number;
  readonly providerBudgetTokens: number;
  readonly providerBudgetWindowSeconds: number;
  readonly providerReservationTokens: number;
};

export function universalQuotaLimitsForAsk(
  config: AskQuotaLimitConfig,
): UniversalQuotaFeatureLimits {
  return {
    actor: {
      maxOutstanding: config.actorMaxOutstanding,
      burst: config.actorBurst,
      refillSeconds: config.actorRefillSeconds,
    },
    repository: {
      maxOutstanding: config.repositoryMaxOutstanding,
      burst: config.repositoryBurst,
      refillSeconds: config.repositoryRefillSeconds,
    },
    installation: {
      maxOutstanding: config.installationMaxOutstanding,
      burst: config.installationBurst,
      refillSeconds: config.installationRefillSeconds,
    },
    providerBudgetTokens: config.providerBudgetTokens,
    providerBudgetWindowSeconds: config.providerBudgetWindowSeconds,
    providerReservationTokens: config.providerReservationTokens,
  };
}

export const DEFAULT_UNIVERSAL_QUOTA_CONFIG: UniversalQuotaConfig = {
  ...BASE_FEATURE_LIMITS,
  ask: universalQuotaLimitsForAsk({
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
  }),
};

export type UniversalQuotaConfigOverrides = {
  readonly [Feature in QuotaFeature]?: Partial<UniversalQuotaFeatureLimits>;
};

export type UniversalQuotaEngineOptions = {
  readonly config?: UniversalQuotaConfigOverrides;
  readonly now?: () => number;
};

function resolveFeatureLimits(
  base: UniversalQuotaFeatureLimits,
  override: Partial<UniversalQuotaFeatureLimits> | undefined,
): UniversalQuotaFeatureLimits {
  if (override === undefined) return base;
  return {
    ...base,
    ...override,
    actor: override.actor ?? base.actor,
    repository: override.repository ?? base.repository,
    installation: override.installation ?? base.installation,
  };
}

export function resolveUniversalQuotaConfig(
  overrides: UniversalQuotaConfigOverrides | undefined,
): UniversalQuotaConfig {
  if (overrides === undefined) return DEFAULT_UNIVERSAL_QUOTA_CONFIG;
  return {
    review: resolveFeatureLimits(DEFAULT_UNIVERSAL_QUOTA_CONFIG.review, overrides.review),
    ask: resolveFeatureLimits(DEFAULT_UNIVERSAL_QUOTA_CONFIG.ask, overrides.ask),
    description: resolveFeatureLimits(
      DEFAULT_UNIVERSAL_QUOTA_CONFIG.description,
      overrides.description,
    ),
    verification: resolveFeatureLimits(
      DEFAULT_UNIVERSAL_QUOTA_CONFIG.verification,
      overrides.verification,
    ),
    ci_projection: resolveFeatureLimits(
      DEFAULT_UNIVERSAL_QUOTA_CONFIG.ci_projection,
      overrides.ci_projection,
    ),
    ack: resolveFeatureLimits(DEFAULT_UNIVERSAL_QUOTA_CONFIG.ack, overrides.ack),
  };
}

function nonNegativeNumber(value: string | number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function refillTokenBalance(params: {
  readonly tokenBalance: number;
  readonly lastRefillAt: number;
  readonly now: number;
  readonly burst: number;
  readonly refillSeconds: number;
}): number {
  const elapsedSeconds = Math.max(0, (params.now - params.lastRefillAt) / 1000);
  const refillSeconds = Math.max(0.001, params.refillSeconds);
  return Math.min(params.burst, Math.max(0, params.tokenBalance) + elapsedSeconds / refillSeconds);
}

function installationScopeKey(installationId: number): string {
  return `installation:${installationId}`;
}

function repositoryScopeKey(scope: TenantScope): string {
  return `repository:${scope.installationId}:${scope.repoId}:${scope.owner.trim().toLowerCase()}/${scope.repo.trim().toLowerCase()}`;
}

function actorScopeKey(installationId: number, actorLogin?: string): string | null {
  const login = actorLogin?.trim().toLowerCase() ?? "";
  return login.length > 0 ? `actor:${installationId}:${login}` : null;
}

type BucketDescriptor = {
  readonly scope: QuotaScope;
  readonly key: string;
  readonly limits: UniversalQuotaScopeLimits;
};

type BucketRow = {
  readonly token_balance: number | string;
  readonly last_refill_at: Date | string;
  readonly outstanding_count: number | string;
  readonly provider_tokens_used: string | number;
  readonly provider_tokens_reserved: string | number;
  readonly provider_window_started_at: Date | string;
};

type LoadedBucket = {
  readonly descriptor: BucketDescriptor;
  readonly tokenBalance: number;
  readonly outstandingCount: number;
  readonly providerTokensUsed: number;
  readonly providerTokensReserved: number;
  readonly providerWindowStartedAt: number;
};

async function lockAndRefillUniversalBucket(
  client: PoolClient,
  feature: QuotaFeature,
  descriptor: BucketDescriptor,
  featureLimits: UniversalQuotaFeatureLimits,
  nowMs: number,
): Promise<LoadedBucket> {
  await client.query(
    `INSERT INTO universal_quota_buckets (
       feature, scope, scope_key, token_balance, last_refill_at,
       outstanding_count, provider_tokens_used, provider_tokens_reserved,
       provider_window_started_at, updated_at
     ) VALUES ($1, $2, $3, $4, now(), 0, 0, 0, now(), now())
     ON CONFLICT (feature, scope, scope_key) DO NOTHING`,
    [feature, descriptor.scope, descriptor.key, descriptor.limits.burst],
  );
  const { rows } = await client.query<BucketRow>(
    `SELECT token_balance, last_refill_at, outstanding_count,
            provider_tokens_used, provider_tokens_reserved, provider_window_started_at
       FROM universal_quota_buckets
      WHERE feature = $1 AND scope = $2 AND scope_key = $3
      FOR UPDATE`,
    [feature, descriptor.scope, descriptor.key],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new AppError({
      domain: "agent_work",
      kind: "admission_unavailable",
      message: `Universal quota bucket ${feature}/${descriptor.scope}/${descriptor.key} was not created`,
      context: { feature, scope: descriptor.scope },
    });
  }
  const tokenBalance = refillTokenBalance({
    tokenBalance: nonNegativeNumber(row.token_balance),
    lastRefillAt: new Date(row.last_refill_at).getTime(),
    now: nowMs,
    burst: descriptor.limits.burst,
    refillSeconds: descriptor.limits.refillSeconds,
  });
  const providerBudgetTokens = featureLimits.providerBudgetTokens ?? 0;
  const providerWindowSeconds =
    featureLimits.providerBudgetWindowSeconds ?? DEFAULT_PROVIDER_WINDOW_SECONDS;
  let providerTokensUsed = nonNegativeNumber(row.provider_tokens_used);
  let providerWindowStartedAt = new Date(row.provider_window_started_at).getTime();
  if (
    descriptor.scope === "installation" &&
    providerBudgetTokens > 0 &&
    nowMs - providerWindowStartedAt >= providerWindowSeconds * 1000
  ) {
    providerTokensUsed = 0;
    providerWindowStartedAt = nowMs;
  }
  await client.query(
    `UPDATE universal_quota_buckets
        SET token_balance = $4, last_refill_at = clock_timestamp(),
            provider_tokens_used = $5, provider_window_started_at = $6,
            updated_at = clock_timestamp()
      WHERE feature = $1 AND scope = $2 AND scope_key = $3`,
    [
      feature,
      descriptor.scope,
      descriptor.key,
      tokenBalance,
      providerTokensUsed,
      new Date(providerWindowStartedAt),
    ],
  );
  return {
    descriptor,
    tokenBalance,
    outstandingCount: Math.max(0, Math.floor(nonNegativeNumber(row.outstanding_count))),
    providerTokensUsed,
    providerTokensReserved: nonNegativeNumber(row.provider_tokens_reserved),
    providerWindowStartedAt,
  };
}

function normalizeQuotaCost(cost: number | undefined): number {
  if (cost === undefined || !Number.isFinite(cost)) return 1;
  return Math.max(1, Math.ceil(cost));
}

function deniedAdmission(
  feature: QuotaFeature,
  reason: string,
  limit: number,
  options: { readonly retryAfterSeconds?: number; readonly resetAt?: string } = {},
): QuotaAdmissionResult {
  return {
    allowed: false,
    feature,
    remaining: 0,
    limit,
    reason,
    ...(options.retryAfterSeconds !== undefined
      ? { retryAfterSeconds: options.retryAfterSeconds }
      : {}),
    ...(options.resetAt !== undefined ? { resetAt: options.resetAt } : {}),
  };
}

function quotaScopes(
  request: QuotaAdmissionRequest,
  limits: UniversalQuotaFeatureLimits,
): BucketDescriptor[] {
  const descriptors: BucketDescriptor[] = [
    {
      scope: "installation",
      key: installationScopeKey(request.scope.installationId),
      limits: limits.installation,
    },
    {
      scope: "repository",
      key: repositoryScopeKey(request.scope),
      limits: limits.repository,
    },
  ];
  const actorKey = actorScopeKey(request.scope.installationId, request.actorLogin);
  if (actorKey !== null) {
    descriptors.push({ scope: "actor", key: actorKey, limits: limits.actor });
  }
  return descriptors;
}

export async function admitUniversalQuota(
  client: PoolClient,
  request: QuotaAdmissionRequest,
  options: {
    readonly config?: UniversalQuotaConfig;
    readonly now?: () => number;
  } = {},
): Promise<QuotaAdmissionResult> {
  const config = options.config ?? DEFAULT_UNIVERSAL_QUOTA_CONFIG;
  const now = options.now ?? Date.now;
  const nowMs = now();
  const featureLimits = config[request.feature];
  const cost = normalizeQuotaCost(request.cost);
  const descriptors = quotaScopes(request, featureLimits);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify([
      "universal_quota_admit",
      request.feature,
      request.scope.installationId,
      request.scope.repoId,
      request.actorLogin?.trim().toLowerCase() ?? "",
    ]),
  ]);

  const loaded: LoadedBucket[] = [];
  for (const descriptor of descriptors) {
    loaded.push(
      await lockAndRefillUniversalBucket(client, request.feature, descriptor, featureLimits, nowMs),
    );
  }
  const byScope = new Map<QuotaScope, LoadedBucket>();
  for (const bucket of loaded) byScope.set(bucket.descriptor.scope, bucket);

  for (const scope of ["actor", "repository", "installation"] as const) {
    const bucket = byScope.get(scope);
    if (bucket === undefined) continue;
    if (bucket.outstandingCount + 1 > bucket.descriptor.limits.maxOutstanding) {
      return deniedAdmission(
        request.feature,
        `${scope}_outstanding`,
        bucket.descriptor.limits.maxOutstanding,
      );
    }
    if (bucket.tokenBalance < cost) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((cost - bucket.tokenBalance) * bucket.descriptor.limits.refillSeconds),
      );
      return deniedAdmission(request.feature, `${scope}_rate`, bucket.descriptor.limits.burst, {
        retryAfterSeconds,
        resetAt: new Date(nowMs + retryAfterSeconds * 1000).toISOString(),
      });
    }
  }

  const installationBucket = byScope.get("installation");
  if (installationBucket === undefined) {
    throw new AppError({
      domain: "agent_work",
      kind: "admission_unavailable",
      message: "Universal quota installation bucket is missing",
      context: { feature: request.feature },
    });
  }
  const providerBudgetTokens = featureLimits.providerBudgetTokens ?? 0;
  const providerWindowSeconds =
    featureLimits.providerBudgetWindowSeconds ?? DEFAULT_PROVIDER_WINDOW_SECONDS;
  const providerReservationTokens =
    providerBudgetTokens > 0
      ? Math.max(0, featureLimits.providerReservationTokens ?? DEFAULT_PROVIDER_RESERVATION_TOKENS)
      : 0;
  if (
    providerReservationTokens > 0 &&
    installationBucket.providerTokensUsed +
      installationBucket.providerTokensReserved +
      providerReservationTokens >
      providerBudgetTokens
  ) {
    const windowEndMs = installationBucket.providerWindowStartedAt + providerWindowSeconds * 1000;
    const retryAfterSeconds = Math.max(1, Math.ceil((windowEndMs - nowMs) / 1000));
    return deniedAdmission(request.feature, "provider_budget", providerBudgetTokens, {
      retryAfterSeconds,
      resetAt: new Date(windowEndMs).toISOString(),
    });
  }

  let remaining = Number.POSITIVE_INFINITY;
  let limit = Number.POSITIVE_INFINITY;
  let nextTokenSeconds = 0;
  for (const bucket of loaded) {
    const after = Math.max(0, bucket.tokenBalance - cost);
    remaining = Math.min(remaining, Math.floor(after));
    limit = Math.min(limit, bucket.descriptor.limits.burst);
    if (after < 1) {
      nextTokenSeconds = Math.max(
        nextTokenSeconds,
        (1 - after) * bucket.descriptor.limits.refillSeconds,
      );
    }
  }
  for (const bucket of loaded) {
    const reservation = bucket.descriptor.scope === "installation" ? providerReservationTokens : 0;
    await client.query(
      `UPDATE universal_quota_buckets
          SET token_balance = $4, outstanding_count = outstanding_count + 1,
              provider_tokens_reserved = provider_tokens_reserved + $5,
              updated_at = clock_timestamp()
        WHERE feature = $1 AND scope = $2 AND scope_key = $3`,
      [
        request.feature,
        bucket.descriptor.scope,
        bucket.descriptor.key,
        bucket.tokenBalance - cost,
        reservation,
      ],
    );
  }
  const leaseId = randomUUID();
  await client.query(
    `INSERT INTO universal_quota_leases (
       id, feature, actor_scope_key, repository_scope_key, installation_scope_key,
       work_item_id, cost, reserved_provider_tokens
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      leaseId,
      request.feature,
      actorScopeKey(request.scope.installationId, request.actorLogin),
      repositoryScopeKey(request.scope),
      installationScopeKey(request.scope.installationId),
      request.workItemId ?? null,
      cost,
      providerReservationTokens,
    ],
  );
  const resetAt =
    nextTokenSeconds > 0 ? new Date(nowMs + nextTokenSeconds * 1000).toISOString() : undefined;
  return {
    allowed: true,
    feature: request.feature,
    remaining: Math.max(0, remaining),
    limit: Math.max(1, limit),
    ...(resetAt !== undefined ? { resetAt } : {}),
    leaseId,
  };
}

type LeaseRow = {
  readonly feature: QuotaFeature;
  readonly actor_scope_key: string | null;
  readonly repository_scope_key: string;
  readonly installation_scope_key: string;
  readonly reserved_provider_tokens: string | number;
  readonly released_at: Date | string | null;
};

export type UniversalQuotaLeaseSettlement = {
  readonly providerTokensUsed?: number;
  readonly executionId?: string;
};

export async function settleUniversalQuotaLease(
  client: PoolClient,
  leaseId: string,
  options: UniversalQuotaLeaseSettlement | number = {},
): Promise<void> {
  const { rows } = await client.query<LeaseRow>(
    `SELECT feature, actor_scope_key, repository_scope_key, installation_scope_key,
            reserved_provider_tokens, released_at
       FROM universal_quota_leases
      WHERE id = $1
      FOR UPDATE`,
    [leaseId],
  );
  const lease = rows[0];
  if (lease === undefined || lease.released_at != null) return;
  await client.query(
    `UPDATE universal_quota_leases
        SET released_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE id = $1 AND released_at IS NULL`,
    [leaseId],
  );
  const reservedProviderTokens = nonNegativeNumber(lease.reserved_provider_tokens);
  const requestedProviderTokens =
    typeof options === "number" ? options : options.providerTokensUsed;
  const chargedProviderTokens =
    requestedProviderTokens === undefined || !Number.isFinite(requestedProviderTokens)
      ? reservedProviderTokens
      : Math.max(0, Math.floor(requestedProviderTokens));
  const decrements: Array<[QuotaScope, string, number]> = [
    ["installation", lease.installation_scope_key, reservedProviderTokens],
    ["repository", lease.repository_scope_key, 0],
  ];
  if (lease.actor_scope_key !== null) {
    decrements.push(["actor", lease.actor_scope_key, 0]);
  }
  for (const [scope, key, reserved] of decrements) {
    await client.query(
      `UPDATE universal_quota_buckets
          SET outstanding_count = GREATEST(0, outstanding_count - 1),
              provider_tokens_reserved = GREATEST(0, provider_tokens_reserved - $4),
              updated_at = clock_timestamp()
        WHERE feature = $1 AND scope = $2 AND scope_key = $3`,
      [lease.feature, scope, key, reserved],
    );
  }
  if (chargedProviderTokens > 0) {
    await client.query(
      `UPDATE universal_quota_buckets
          SET provider_tokens_used = provider_tokens_used + $4,
              updated_at = clock_timestamp()
        WHERE feature = $1 AND scope = $2 AND scope_key = $3`,
      [lease.feature, "installation", lease.installation_scope_key, chargedProviderTokens],
    );
  }
}

export async function releaseUniversalQuotaLease(
  client: PoolClient,
  leaseId: string,
): Promise<void> {
  await settleUniversalQuotaLease(client, leaseId);
}

export class PostgresUniversalQuotaEngine implements UniversalQuotaEngine {
  private readonly pool: Pool;
  private readonly config: UniversalQuotaConfig;
  private readonly now: () => number;

  constructor(pool: Pool, options: UniversalQuotaEngineOptions = {}) {
    this.pool = pool;
    this.config = resolveUniversalQuotaConfig(options.config);
    this.now = options.now ?? Date.now;
  }

  admit(request: QuotaAdmissionRequest): Promise<QuotaAdmissionResult> {
    return inTransaction(this.pool, (client) =>
      admitUniversalQuota(client, request, { config: this.config, now: this.now }),
    );
  }

  release(leaseId: string): Promise<void> {
    return inTransaction(this.pool, (client) => releaseUniversalQuotaLease(client, leaseId));
  }

  settle(leaseId: string, options: UniversalQuotaLeaseSettlement | number = {}): Promise<void> {
    return inTransaction(this.pool, (client) =>
      settleUniversalQuotaLease(client, leaseId, options),
    );
  }
}

export class ClientUniversalQuotaEngine implements UniversalQuotaEngine {
  private readonly client: PoolClient;
  private readonly config: UniversalQuotaConfig;
  private readonly now: () => number;

  constructor(client: PoolClient, options: UniversalQuotaEngineOptions = {}) {
    this.client = client;
    this.config = resolveUniversalQuotaConfig(options.config);
    this.now = options.now ?? Date.now;
  }

  admit(request: QuotaAdmissionRequest): Promise<QuotaAdmissionResult> {
    return admitUniversalQuota(this.client, request, { config: this.config, now: this.now });
  }

  release(leaseId: string): Promise<void> {
    return releaseUniversalQuotaLease(this.client, leaseId);
  }

  settle(leaseId: string, options: UniversalQuotaLeaseSettlement | number = {}): Promise<void> {
    return settleUniversalQuotaLease(this.client, leaseId, options);
  }
}

export function createUniversalQuotaEngine(
  pool: Pool,
  options: UniversalQuotaEngineOptions = {},
): PostgresUniversalQuotaEngine {
  return new PostgresUniversalQuotaEngine(pool, options);
}

export function createClientUniversalQuotaEngine(
  client: PoolClient,
  options: UniversalQuotaEngineOptions = {},
): ClientUniversalQuotaEngine {
  return new ClientUniversalQuotaEngine(client, options);
}
