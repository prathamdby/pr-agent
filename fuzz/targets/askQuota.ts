import assert from "node:assert/strict";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import {
  admitAsk,
  recordAskProviderUsage,
  type AskQuotaConfig,
} from "../../src/agentWork/askQuota.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/ask_quota.spock");

type AskId = "A1" | "A2" | "A3";
type AskState = "Idle" | "Reserved" | "Recorded" | "Released";

type Step =
  | { readonly op: "refill" }
  | { readonly op: "reset_window" }
  | { readonly op: "admit"; readonly ask: AskId }
  | { readonly op: "record_usage"; readonly ask: AskId; readonly tokens: number }
  | { readonly op: "release"; readonly ask: AskId };

const stepGen = gen.oneOf(
  gen.constant({ op: "refill" as const }),
  gen.constant({ op: "reset_window" as const }),
  gen.record({
    op: gen.constant("admit" as const),
    ask: gen.constantFrom("A1" as const, "A2" as const, "A3" as const),
  }),
  gen.record({
    op: gen.constant("record_usage" as const),
    ask: gen.constantFrom("A1" as const, "A2" as const, "A3" as const),
    tokens: gen.int(1, 3),
  }),
  gen.record({
    op: gen.constant("release" as const),
    ask: gen.constantFrom("A1" as const, "A2" as const, "A3" as const),
  }),
);

type BucketRow = {
  tokenBalance: number;
  lastRefillAt: Date;
  outstandingCount: number;
  providerTokensUsed: number;
  providerTokensReserved: number;
  providerWindowStartedAt: Date;
};

type ReservationRow = {
  workItemId: string;
  actorScopeKey: string;
  repositoryScopeKey: string;
  installationScopeKey: string;
  reservedProviderTokens: number;
  providerUsageKnown: boolean;
  providerTokensUsed: number;
  releasedAt: Date | null;
  unknownUsageCharged: number;
  unknownUsageWindowStartedAt: Date | null;
};

function bKey(scope: string, key: string): string {
  return `${scope}\0${key}`;
}

function createAskQuotaDb(burst: number) {
  const buckets = new Map<string, BucketRow>();
  const reservations = new Map<string, ReservationRow>();
  const receipts = new Map<string, number>();
  const workItems = new Set<string>();

  const client = {
    async query(sql: string, values?: readonly unknown[]) {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
      if (sql.includes("FROM agent_work_items") && sql.includes("type = 'ask'")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO ask_quota_buckets")) {
        const k = bKey(String(values?.[0]), String(values?.[1]));
        if (!buckets.has(k)) {
          const now = new Date();
          buckets.set(k, {
            tokenBalance: Number(values?.[2] ?? burst),
            lastRefillAt: now,
            outstandingCount: 0,
            providerTokensUsed: 0,
            providerTokensReserved: 0,
            providerWindowStartedAt: now,
          });
        }
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM ask_quota_buckets") && sql.includes("last_refill_at")) {
        const row = buckets.get(bKey(String(values?.[0]), String(values?.[1])));
        return {
          rows: row
            ? [
                {
                  token_balance: row.tokenBalance,
                  last_refill_at: row.lastRefillAt,
                  outstanding_count: row.outstandingCount,
                  provider_tokens_used: row.providerTokensUsed,
                  provider_tokens_reserved: row.providerTokensReserved,
                  provider_window_started_at: row.providerWindowStartedAt,
                },
              ]
            : [],
          rowCount: row ? 1 : 0,
        };
      }
      if (sql.includes("UPDATE ask_quota_buckets") && sql.includes("last_refill_at =")) {
        const row = buckets.get(bKey(String(values?.[0]), String(values?.[1])));
        if (row) {
          row.tokenBalance = Math.floor(Number(values?.[2]));
          row.lastRefillAt = new Date();
          row.providerTokensUsed = Number(values?.[3]);
          row.providerWindowStartedAt = new Date(values?.[4] as Date);
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes("UPDATE ask_quota_buckets") && sql.includes("outstanding_count + 1")) {
        const row = buckets.get(bKey(String(values?.[0]), String(values?.[1])));
        if (row) {
          row.tokenBalance = Math.floor(Number(values?.[2]));
          row.outstandingCount += 1;
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes("UPDATE ask_quota_buckets") && sql.includes("provider_tokens_reserved +")) {
        const row = buckets.get(bKey("installation", String(values?.[0])));
        if (row) row.providerTokensReserved += Number(values?.[1]);
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes("INSERT INTO ask_quota_reservations")) {
        const workItemId = String(values?.[0]);
        reservations.set(workItemId, {
          workItemId,
          actorScopeKey: String(values?.[1]),
          repositoryScopeKey: String(values?.[2]),
          installationScopeKey: String(values?.[3]),
          reservedProviderTokens: Number(values?.[4]),
          providerUsageKnown: false,
          providerTokensUsed: 0,
          releasedAt: null,
          unknownUsageCharged: 0,
          unknownUsageWindowStartedAt: null,
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO agent_work_items")) {
        const id = String(values?.[0]);
        const created = !workItems.has(id);
        workItems.add(id);
        return { rows: created ? [{ id }] : [], rowCount: created ? 1 : 0 };
      }
      if (sql.includes("FROM ask_quota_reservations WHERE work_item_id = $1")) {
        const res = reservations.get(String(values?.[0]));
        return {
          rows: res
            ? [
                {
                  actor_scope_key: res.actorScopeKey,
                  repository_scope_key: res.repositoryScopeKey,
                  installation_scope_key: res.installationScopeKey,
                  reserved_provider_tokens: res.reservedProviderTokens,
                  provider_usage_known: res.providerUsageKnown,
                  released_at: res.releasedAt,
                  unknown_usage_charged: res.unknownUsageCharged,
                  unknown_usage_window_started_at: res.unknownUsageWindowStartedAt,
                },
              ]
            : [],
          rowCount: res ? 1 : 0,
        };
      }
      if (sql.includes("FROM ask_quota_execution_receipts")) {
        const k = `${String(values?.[0])}\0${String(values?.[1])}`;
        const existing = receipts.get(k);
        return {
          rows: existing !== undefined ? [{ provider_tokens_used: existing }] : [],
          rowCount: existing !== undefined ? 1 : 0,
        };
      }
      if (sql.includes("SELECT provider_window_started_at FROM ask_quota_buckets")) {
        const row = buckets.get(bKey("installation", String(values?.[0])));
        return {
          rows: row ? [{ provider_window_started_at: row.providerWindowStartedAt }] : [],
          rowCount: row ? 1 : 0,
        };
      }
      if (sql.includes("INSERT INTO ask_quota_execution_receipts")) {
        receipts.set(`${String(values?.[0])}\0${String(values?.[1])}`, Number(values?.[2]));
        return { rows: [], rowCount: 1 };
      }
      if (
        sql.includes("UPDATE ask_quota_reservations") &&
        sql.includes("provider_usage_known = true")
      ) {
        const res = reservations.get(String(values?.[0]));
        if (res) {
          res.providerUsageKnown = true;
          res.providerTokensUsed += Number(values?.[1]);
          res.reservedProviderTokens = 0;
          res.unknownUsageCharged = 0;
        }
        return { rows: [], rowCount: res ? 1 : 0 };
      }
      if (
        sql.includes("UPDATE ask_quota_buckets") &&
        sql.includes("provider_tokens_used = GREATEST")
      ) {
        const row = buckets.get(bKey("installation", String(values?.[0])));
        if (row) {
          row.providerTokensReserved = Math.max(
            0,
            row.providerTokensReserved - Number(values?.[1]),
          );
          row.providerTokensUsed = Math.max(0, row.providerTokensUsed + Number(values?.[2]));
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  } as unknown as PoolClient;

  const pool = {
    async connect() {
      return client;
    },
    query: (sql: string, values?: readonly unknown[]) =>
      (
        client as unknown as { query: (s: string, v?: readonly unknown[]) => Promise<unknown> }
      ).query(sql, values),
  } as unknown as Pool;

  return {
    client,
    pool,
    getInstallationBucket: () => buckets.get(bKey("installation", "installation:1")),
    refillAll() {
      let changed = false;
      for (const row of buckets.values()) {
        if (row.tokenBalance < burst) {
          row.tokenBalance += 1;
          row.lastRefillAt = new Date();
          changed = true;
        }
      }
      return changed;
    },
    resetWindow() {
      const inst = buckets.get(bKey("installation", "installation:1"));
      if (!inst || inst.providerTokensUsed <= 0) return false;
      inst.providerTokensUsed = 0;
      inst.providerWindowStartedAt = new Date();
      return true;
    },
    releaseReservation(workItemId: string) {
      const res = reservations.get(workItemId);
      if (!res || res.releasedAt !== null) return false;
      const inst = buckets.get(bKey("installation", res.installationScopeKey));
      const reservedBefore = res.reservedProviderTokens;
      const providerCharge = res.providerUsageKnown ? 0 : reservedBefore;
      res.releasedAt = new Date();
      res.reservedProviderTokens = 0;
      res.unknownUsageCharged = providerCharge;
      res.unknownUsageWindowStartedAt =
        providerCharge > 0 && inst ? inst.providerWindowStartedAt : null;
      for (const [scope, key, reserved, charge] of [
        ["installation", res.installationScopeKey, reservedBefore, providerCharge],
        ["repository", res.repositoryScopeKey, 0, 0],
        ["actor", res.actorScopeKey, 0, 0],
      ] as const) {
        const row = buckets.get(bKey(scope, key));
        if (row) {
          row.outstandingCount = Math.max(0, row.outstandingCount - 1);
          row.providerTokensReserved = Math.max(0, row.providerTokensReserved - reserved);
          row.providerTokensUsed += charge;
        }
      }
      return true;
    },
  };
}

export const askQuotaTarget: FuzzTarget = {
  name: "ask-quota",
  spec: "spec/ask_quota.spock",
  description:
    "Fuzzes admitAsk and recordAskProviderUsage idempotency and bounds against ask_quota.spock",
  async run(options: PropertyOptions) {
    await property(gen.array(stepGen, { minLength: 1, maxLength: 16 }), async (steps: Step[]) => {
      const quotaConfig: AskQuotaConfig = {
        actorMaxOutstanding: 2,
        repositoryMaxOutstanding: 2,
        installationMaxOutstanding: 2,
        actorBurst: 2,
        repositoryBurst: 2,
        installationBurst: 2,
        actorRefillSeconds: 3600,
        repositoryRefillSeconds: 3600,
        installationRefillSeconds: 3600,
        providerBudgetTokens: 6,
        providerBudgetWindowSeconds: 86_400,
        providerReservationTokens: 2,
      };
      const db = createAskQuotaDb(2);
      const askState: Record<AskId, AskState> = { A1: "Idle", A2: "Idle", A3: "Idle" };
      const askReserved: Record<AskId, number> = { A1: 0, A2: 0, A3: 0 };
      const askRecorded: Record<AskId, number> = { A1: 0, A2: 0, A3: 0 };
      const workIds: Record<AskId, string> = {
        A1: "00000000-0000-0000-0000-000000000001",
        A2: "00000000-0000-0000-0000-000000000002",
        A3: "00000000-0000-0000-0000-000000000003",
      };
      const execIds: Record<AskId, string> = { A1: "exec-1", A2: "exec-2", A3: "exec-3" };

      const observe = () => {
        const inst = db.getInstallationBucket();
        return {
          ask_state: { ...askState },
          ask_reserved: { ...askReserved },
          ask_recorded_tokens: { ...askRecorded },
          token_balance: inst ? Math.floor(inst.tokenBalance) : 2,
          outstanding: inst ? inst.outstandingCount : 0,
          provider_reserved: inst ? inst.providerTokensReserved : 0,
          provider_used: inst ? inst.providerTokensUsed : 0,
          double_charged: false,
        };
      };

      const trace = createSpockTrace().init(observe());

      for (const step of steps) {
        if (step.op === "refill") {
          if (db.refillAll()) trace.step(observe(), "refill_token", []);
          continue;
        }
        if (step.op === "reset_window") {
          if (db.resetWindow()) trace.step(observe(), "reset_budget_window", []);
          continue;
        }
        if (step.op === "admit") {
          if (askState[step.ask] !== "Idle") continue;
          const res = await admitAsk(
            db.client,
            {
              workItemId: workIds[step.ask],
              webhookEventId: workIds[step.ask],
              ref: {
                installationId: 1,
                owner: "acme",
                repo: "app",
                prNumber: 1,
                headSha: "sha-1",
              },
              replyTarget: { kind: "prConversation", prNumber: 1 },
              commentId: Number(step.ask.slice(1)),
              commenterId: 100,
              question: "Explain this diff",
            },
            quotaConfig,
          );
          if (res.kind === "admitted") {
            askState[step.ask] = "Reserved";
            askReserved[step.ask] = res.providerReservationTokens;
            trace.step(observe(), "admit", [step.ask]);
          }
          continue;
        }
        if (step.op === "record_usage") {
          if (askState[step.ask] !== "Reserved" && askState[step.ask] !== "Recorded") continue;
          const tokens = askState[step.ask] === "Recorded" ? askRecorded[step.ask] : step.tokens;
          const usedBefore = db.getInstallationBucket()?.providerTokensUsed ?? 0;
          if (askState[step.ask] === "Reserved" && usedBefore + tokens > 12) continue;
          await recordAskProviderUsage(db.pool, {
            workItemId: workIds[step.ask],
            executionId: execIds[step.ask],
            usage: { totalTokens: tokens, estimated: false },
          });
          if (askState[step.ask] === "Reserved") {
            askState[step.ask] = "Recorded";
            askReserved[step.ask] = 0;
            askRecorded[step.ask] = tokens;
          } else {
            assert.equal(db.getInstallationBucket()?.providerTokensUsed, usedBefore);
          }
          trace.step(observe(), "record_usage", [step.ask, tokens]);
          continue;
        }
        if (step.op === "release") {
          if (askState[step.ask] === "Reserved" || askState[step.ask] === "Recorded") {
            assert.equal(db.releaseReservation(workIds[step.ask]), true);
            askState[step.ask] = "Released";
            askReserved[step.ask] = 0;
            trace.step(observe(), "release", [step.ask]);
          } else if (askState[step.ask] === "Released") {
            assert.equal(db.releaseReservation(workIds[step.ask]), false);
            trace.step(observe(), "duplicate_release", [step.ask]);
          }
        }
      }

      await assertConforms(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "ask-quota-conformance",
      testCommand: "npm run fuzz -- ask-quota",
    });
  },
};
