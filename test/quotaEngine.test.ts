import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import {
  DEFAULT_UNIVERSAL_QUOTA_CONFIG,
  UNIVERSAL_QUOTA_FEATURES,
  admitUniversalQuota,
  createUniversalQuotaEngine,
  releaseUniversalQuotaLease,
  resolveUniversalQuotaConfig,
  settleUniversalQuotaLease,
  universalQuotaLimitsForAsk,
  type UniversalQuotaConfig,
  type UniversalQuotaConfigOverrides,
  type UniversalQuotaFeatureLimits,
} from "../src/agentWork/quotaEngine.ts";
import type { QuotaFeature, TenantScope } from "../src/security/contracts.ts";

type FakeBucket = {
  feature: QuotaFeature;
  scope: string;
  scope_key: string;
  token_balance: number;
  last_refill_at: Date;
  outstanding_count: number;
  provider_tokens_used: number;
  provider_tokens_reserved: number;
  provider_window_started_at: Date;
};

type FakeLease = {
  id: string;
  feature: QuotaFeature;
  actor_scope_key: string | null;
  repository_scope_key: string;
  installation_scope_key: string;
  work_item_id: string | null;
  cost: number;
  reserved_provider_tokens: number;
  released_at: Date | null;
};

function normalized(sql: string): string {
  return sql.replaceAll(/\s+/g, " ").trim();
}

class FakeQuotaClient {
  readonly buckets = new Map<string, FakeBucket>();
  readonly leases = new Map<string, FakeLease>();
  readonly advisoryLocks: string[] = [];
  readonly statements: string[] = [];
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async query(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> {
    const text = normalized(sql);
    this.statements.push(text);
    if (text.startsWith("BEGIN") || text.startsWith("COMMIT") || text.startsWith("ROLLBACK")) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("pg_advisory_xact_lock")) {
      this.advisoryLocks.push(String(values[0]));
      return { rows: [], rowCount: 0 };
    }
    if (text.includes("INSERT INTO universal_quota_buckets")) {
      const feature = String(values[0]) as QuotaFeature;
      const scope = String(values[1]);
      const scopeKey = String(values[2]);
      const key = `${feature}:${scope}:${scopeKey}`;
      if (!this.buckets.has(key)) {
        this.buckets.set(key, {
          feature,
          scope,
          scope_key: scopeKey,
          token_balance: Number(values[3]),
          last_refill_at: new Date(this.now()),
          outstanding_count: 0,
          provider_tokens_used: 0,
          provider_tokens_reserved: 0,
          provider_window_started_at: new Date(this.now()),
        });
      }
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("FROM universal_quota_buckets") && text.includes("FOR UPDATE")) {
      const key = `${String(values[0])}:${String(values[1])}:${String(values[2])}`;
      const bucket = this.buckets.get(key);
      return { rows: bucket ? [{ ...bucket }] : [], rowCount: bucket ? 1 : 0 };
    }
    if (text.includes("UPDATE universal_quota_buckets")) {
      const key = `${String(values[0])}:${String(values[1])}:${String(values[2])}`;
      const bucket = this.buckets.get(key);
      if (!bucket) return { rows: [], rowCount: 0 };
      if (text.includes("last_refill_at = clock_timestamp()")) {
        bucket.token_balance = Number(values[3]);
        bucket.last_refill_at = new Date(this.now());
        bucket.provider_tokens_used = Number(values[4]);
        bucket.provider_window_started_at = values[5] instanceof Date ? values[5] : new Date();
      } else if (text.includes("outstanding_count = outstanding_count + 1")) {
        bucket.token_balance = Number(values[3]);
        bucket.outstanding_count += 1;
        bucket.provider_tokens_reserved += Number(values[4]);
      } else if (text.includes("outstanding_count = GREATEST")) {
        bucket.outstanding_count = Math.max(0, bucket.outstanding_count - 1);
        bucket.provider_tokens_reserved = Math.max(
          0,
          bucket.provider_tokens_reserved - Number(values[3]),
        );
      } else if (text.includes("provider_tokens_used = provider_tokens_used +")) {
        bucket.provider_tokens_used += Number(values[3]);
      }
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("INSERT INTO universal_quota_leases")) {
      const id = String(values[0]);
      this.leases.set(id, {
        id,
        feature: String(values[1]) as QuotaFeature,
        actor_scope_key: typeof values[2] === "string" ? values[2] : null,
        repository_scope_key: String(values[3]),
        installation_scope_key: String(values[4]),
        work_item_id: typeof values[5] === "string" ? values[5] : null,
        cost: Number(values[6]),
        reserved_provider_tokens: Number(values[7]),
        released_at: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (text.includes("FROM universal_quota_leases") && text.includes("FOR UPDATE")) {
      const lease = this.leases.get(String(values[0]));
      return { rows: lease ? [{ ...lease }] : [], rowCount: lease ? 1 : 0 };
    }
    if (text.includes("UPDATE universal_quota_leases")) {
      const lease = this.leases.get(String(values[0]));
      if (!lease || lease.released_at !== null) return { rows: [], rowCount: 0 };
      lease.released_at = new Date(this.now());
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unexpected quota query: ${text}`);
  }

  pool(): Pool {
    return {
      connect: async () => ({
        query: (sql: string, values?: readonly unknown[]) => this.query(sql, values),
        release: () => undefined,
      }),
    } as unknown as Pool;
  }
}

function scope(overrides: Partial<TenantScope> = {}): TenantScope {
  return {
    installationId: 9,
    repoId: 42,
    owner: "Acme",
    repo: "app",
    prNumber: 7,
    ...overrides,
  };
}

function config(overrides: UniversalQuotaConfigOverrides = {}): UniversalQuotaConfig {
  return resolveUniversalQuotaConfig(overrides);
}

function limits(overrides: Partial<UniversalQuotaFeatureLimits>): UniversalQuotaFeatureLimits {
  return {
    actor: { maxOutstanding: 100, burst: 100, refillSeconds: 1_000 },
    repository: { maxOutstanding: 100, burst: 100, refillSeconds: 1_000 },
    installation: { maxOutstanding: 100, burst: 100, refillSeconds: 1_000 },
    ...overrides,
  };
}

async function admit(
  client: FakeQuotaClient,
  feature: QuotaFeature,
  options: {
    readonly now?: () => number;
    readonly config?: UniversalQuotaConfig;
    readonly actor?: string;
    readonly workItemId?: string;
    readonly cost?: number;
    readonly scope?: TenantScope;
  } = {},
) {
  return admitUniversalQuota(
    client as never,
    {
      scope: options.scope ?? scope(),
      feature,
      ...(options.actor !== undefined ? { actorLogin: options.actor } : {}),
      ...(options.workItemId !== undefined ? { workItemId: options.workItemId } : {}),
      ...(options.cost !== undefined ? { cost: options.cost } : {}),
    },
    {
      config: options.config ?? config(),
      ...(options.now !== undefined ? { now: options.now } : {}),
    },
  );
}

describe("universal quota engine", () => {
  it("covers every quota feature with isolated buckets and leases", async () => {
    const client = new FakeQuotaClient();
    const base = Date.now();
    for (const feature of UNIVERSAL_QUOTA_FEATURES) {
      const result = await admit(client, feature, {
        actor: "alice",
        workItemId: `work-${feature}`,
        now: () => base,
      });
      expect(result).toMatchObject({ allowed: true, feature });
      if (!result.allowed) throw new Error("expected admission");
      expect(result.leaseId).toBeTruthy();
      expect(client.leases.get(result.leaseId ?? "")).toMatchObject({
        feature,
        work_item_id: `work-${feature}`,
      });
    }
    expect(client.buckets.size).toBe(UNIVERSAL_QUOTA_FEATURES.length * 3);
    expect(client.advisoryLocks).toHaveLength(UNIVERSAL_QUOTA_FEATURES.length);
  });

  it("enforces actor, repository, and installation outstanding limits in order", async () => {
    const now = () => 1_000;
    const client = new FakeQuotaClient(now);
    const limited = config({
      review: limits({
        actor: { maxOutstanding: 1, burst: 100, refillSeconds: 1_000 },
        repository: { maxOutstanding: 2, burst: 100, refillSeconds: 1_000 },
        installation: { maxOutstanding: 3, burst: 100, refillSeconds: 1_000 },
      }),
    });
    const firstRepo = scope({ repoId: 42, repo: "app" });
    const secondRepo = scope({ repoId: 43, repo: "other" });
    const thirdRepo = scope({ repoId: 44, repo: "third" });

    await expect(
      admit(client, "review", { actor: "alice", scope: firstRepo, config: limited, now }),
    ).resolves.toMatchObject({ allowed: true });
    await expect(
      admit(client, "review", { actor: "alice", scope: secondRepo, config: limited, now }),
    ).resolves.toMatchObject({ allowed: false, reason: "actor_outstanding", limit: 1 });
    await expect(
      admit(client, "review", { actor: "bob", scope: firstRepo, config: limited, now }),
    ).resolves.toMatchObject({ allowed: true });
    await expect(
      admit(client, "review", { actor: "carol", scope: firstRepo, config: limited, now }),
    ).resolves.toMatchObject({ allowed: false, reason: "repository_outstanding", limit: 2 });
    await expect(
      admit(client, "review", { actor: "erin", scope: secondRepo, config: limited, now }),
    ).resolves.toMatchObject({ allowed: true });
    await expect(
      admit(client, "review", { actor: "dave", scope: thirdRepo, config: limited, now }),
    ).resolves.toMatchObject({ allowed: false, reason: "installation_outstanding", limit: 3 });
  });

  it("refills burst buckets and accounts for request cost", async () => {
    let nowMs = 1_000_000;
    const now = () => nowMs;
    const client = new FakeQuotaClient(now);
    const limited = config({
      review: limits({
        actor: { maxOutstanding: 10, burst: 2, refillSeconds: 60 },
        repository: { maxOutstanding: 10, burst: 100, refillSeconds: 60 },
        installation: { maxOutstanding: 10, burst: 100, refillSeconds: 60 },
      }),
    });
    await expect(
      admit(client, "review", { actor: "alice", cost: 2, config: limited, now }),
    ).resolves.toMatchObject({ allowed: true, remaining: 0, limit: 2 });
    await expect(
      admit(client, "review", { actor: "alice", cost: 1, config: limited, now }),
    ).resolves.toMatchObject({
      allowed: false,
      reason: "actor_rate",
      remaining: 0,
      limit: 2,
      retryAfterSeconds: 60,
      resetAt: new Date(nowMs + 60_000).toISOString(),
    });
    nowMs += 30_000;
    await expect(
      admit(client, "review", { actor: "alice", cost: 1, config: limited, now }),
    ).resolves.toMatchObject({ allowed: false, reason: "actor_rate", retryAfterSeconds: 30 });
    nowMs += 30_000;
    await expect(
      admit(client, "review", { actor: "alice", config: limited, now }),
    ).resolves.toMatchObject({ allowed: true, remaining: 0, limit: 2 });
  });

  it("reserves and rolls provider token budgets over the installation window", async () => {
    let nowMs = 2_000_000;
    const now = () => nowMs;
    const client = new FakeQuotaClient(now);
    const limited = config({
      ask: limits({
        providerBudgetTokens: 10,
        providerReservationTokens: 4,
        providerBudgetWindowSeconds: 100,
      }),
    });
    const first = await admit(client, "ask", { actor: "alice", config: limited, now });
    const second = await admit(client, "ask", { actor: "bob", config: limited, now });
    expect(first).toMatchObject({ allowed: true });
    expect(second).toMatchObject({ allowed: true });
    if (!first.allowed) throw new Error("expected first ask admission");
    const installBucket = client.buckets.get("ask:installation:installation:9");
    expect(installBucket).toMatchObject({
      provider_tokens_reserved: 8,
      provider_tokens_used: 0,
    });
    await expect(
      admit(client, "ask", { actor: "carol", config: limited, now }),
    ).resolves.toMatchObject({
      allowed: false,
      reason: "provider_budget",
      limit: 10,
      retryAfterSeconds: 100,
      resetAt: new Date(nowMs + 100_000).toISOString(),
    });

    if (installBucket) installBucket.provider_tokens_used = 6;
    nowMs += 100_000;
    await releaseUniversalQuotaLease(client as never, first.leaseId ?? "");
    await expect(
      admit(client, "ask", { actor: "carol", config: limited, now }),
    ).resolves.toMatchObject({ allowed: true });
    expect(installBucket).toMatchObject({
      provider_tokens_used: 0,
      provider_tokens_reserved: 8,
    });
    expect(installBucket?.provider_window_started_at).toEqual(new Date(nowMs));
    expect(client.leases.get(first.leaseId ?? "")?.released_at).toEqual(new Date(nowMs));
  });

  it("releases leases idempotently and ignores unknown leases", async () => {
    const client = new FakeQuotaClient();
    const admitted = await admit(client, "review", { actor: "alice", now: () => 5_000 });
    if (!admitted.allowed) throw new Error("expected admission");
    const leaseId = admitted.leaseId ?? "";
    expect(client.buckets.get("review:actor:actor:9:alice")?.outstanding_count).toBe(1);
    await releaseUniversalQuotaLease(client as never, leaseId);
    await releaseUniversalQuotaLease(client as never, leaseId);
    await releaseUniversalQuotaLease(client as never, "missing-lease");
    expect(client.buckets.get("review:actor:actor:9:alice")?.outstanding_count).toBe(0);
    expect(client.buckets.get("review:actor:actor:9:alice")?.token_balance).toBe(
      DEFAULT_UNIVERSAL_QUOTA_CONFIG.review.actor.burst - 1,
    );
    expect(
      client.buckets.get("review:repository:repository:9:42:acme/app")?.outstanding_count,
    ).toBe(0);
    expect(client.buckets.get("review:installation:installation:9")?.outstanding_count).toBe(0);
  });

  it("settles actual provider usage idempotently and denies over-budget admissions", async () => {
    const nowMs = 3_000_000;
    const now = () => nowMs;
    const client = new FakeQuotaClient(now);
    const limited = config({
      ask: limits({
        providerBudgetTokens: 10,
        providerReservationTokens: 4,
        providerBudgetWindowSeconds: 100,
      }),
    });
    const first = await admit(client, "ask", { actor: "alice", config: limited, now });
    if (!first.allowed) throw new Error("expected first ask admission");
    const installBucket = client.buckets.get("ask:installation:installation:9");
    expect(installBucket).toMatchObject({
      provider_tokens_reserved: 4,
      provider_tokens_used: 0,
    });
    await settleUniversalQuotaLease(client as never, first.leaseId ?? "", {
      providerTokensUsed: 7,
    });
    await settleUniversalQuotaLease(client as never, first.leaseId ?? "", {
      providerTokensUsed: 7,
    });
    expect(installBucket).toMatchObject({
      outstanding_count: 0,
      provider_tokens_reserved: 0,
      provider_tokens_used: 7,
    });
    await expect(
      admit(client, "ask", { actor: "bob", config: limited, now }),
    ).resolves.toMatchObject({
      allowed: false,
      reason: "provider_budget",
      limit: 10,
    });
  });

  it("charges the provider reservation when settlement usage is unknown", async () => {
    const nowMs = 4_000_000;
    const now = () => nowMs;
    const client = new FakeQuotaClient(now);
    const limited = config({
      ask: limits({ providerBudgetTokens: 10, providerReservationTokens: 4 }),
    });
    const admitted = await admit(client, "ask", { actor: "alice", config: limited, now });
    if (!admitted.allowed) throw new Error("expected ask admission");
    await releaseUniversalQuotaLease(client as never, admitted.leaseId ?? "");
    expect(client.buckets.get("ask:installation:installation:9")).toMatchObject({
      provider_tokens_reserved: 0,
      provider_tokens_used: 4,
    });
  });

  it("serializes admissions with an advisory transaction lock", async () => {
    const client = new FakeQuotaClient();
    await admit(client, "verification", { actor: "Alice", now: () => 10_000 });
    expect(client.advisoryLocks).toHaveLength(1);
    expect(JSON.parse(client.advisoryLocks[0] ?? "[]")).toEqual([
      "universal_quota_admit",
      "verification",
      9,
      42,
      "alice",
    ]);
    expect(client.statements.some((sql) => sql.includes("pg_advisory_xact_lock"))).toBe(true);
  });

  it("resolves partial configuration overrides and ask limit adapters", () => {
    const resolved = resolveUniversalQuotaConfig({
      review: {
        actor: { maxOutstanding: 9, burst: 5, refillSeconds: 30 },
        providerBudgetTokens: 500,
      },
    });
    expect(resolved.review).toEqual({
      actor: { maxOutstanding: 9, burst: 5, refillSeconds: 30 },
      repository: DEFAULT_UNIVERSAL_QUOTA_CONFIG.review.repository,
      installation: DEFAULT_UNIVERSAL_QUOTA_CONFIG.review.installation,
      providerBudgetTokens: 500,
    });
    expect(resolved.ask).toEqual(DEFAULT_UNIVERSAL_QUOTA_CONFIG.ask);
    expect(
      universalQuotaLimitsForAsk({
        actorMaxOutstanding: 1,
        repositoryMaxOutstanding: 2,
        installationMaxOutstanding: 3,
        actorBurst: 4,
        repositoryBurst: 5,
        installationBurst: 6,
        actorRefillSeconds: 7,
        repositoryRefillSeconds: 8,
        installationRefillSeconds: 9,
        providerBudgetTokens: 10,
        providerBudgetWindowSeconds: 11,
        providerReservationTokens: 12,
      }),
    ).toEqual({
      actor: { maxOutstanding: 1, burst: 4, refillSeconds: 7 },
      repository: { maxOutstanding: 2, burst: 5, refillSeconds: 8 },
      installation: { maxOutstanding: 3, burst: 6, refillSeconds: 9 },
      providerBudgetTokens: 10,
      providerBudgetWindowSeconds: 11,
      providerReservationTokens: 12,
    });
  });

  it("runs through the pool-backed engine interface in a transaction", async () => {
    const client = new FakeQuotaClient(() => 20_000);
    const engine = createUniversalQuotaEngine(client.pool(), { now: () => 20_000 });
    const result = await engine.admit({
      scope: scope(),
      feature: "ack",
      actorLogin: "alice",
    });
    expect(result).toMatchObject({ allowed: true, feature: "ack" });
    if (!result.allowed) throw new Error("expected admission");
    await engine.release(result.leaseId ?? "");
    expect(client.statements).toContain("BEGIN");
    expect(client.statements).toContain("COMMIT");
    expect(client.buckets.get("ack:actor:actor:9:alice")?.outstanding_count).toBe(0);
  });
});
