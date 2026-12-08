/**
 * Ask intake reserves one outstanding slot per scope atomically. Usage
 * recording and terminal work transitions cannot charge a receipt twice or
 * reopen a released reservation. This oracle owns that SQL path in `askQuota`.
 *
 * ```ts
 * await admitAsk(client, ask, fullBudget) // → throttled without work or reservation
 * await admitAsk(client, sameWebhookDifferentMention, quota) // → original work, no second reservation
 * await recordAskProviderUsage(pool, sameExecution) // → no additional charge
 * await recordAskProviderUsage(pool, conflictingExecution) // → conflict, state unchanged
 * ```
 *
 * The reservation estimate is neither the final usage nor another receipt.
 * During rollover it can still be reserved, while prior used units reset.
 *
 * For every admission attempt, either all three scopes reserve and the work
 * exists, or none reserve. For every execution, normalized equal receipts
 * replay without charging; conflicts leave the reservation and buckets unchanged.
 * A competing insert retains the webhook's original work, spends no
 * admission-rate token, and retains no second reservation. A migrated
 * known charge stays accounted for even without an execution receipt.
 * For every terminal release, outstanding drops once, even after late evidence.
 * A late receipt settling an estimate in an expired window must not charge
 * that estimate to the new window. Authority: docs/agent-work-ops.md ask
 * quotas; docs/configuration.md; test/integration/askQuota.integration.test.ts.
 *
 * The reference keeps active asks, per-execution charges, and window offsets.
 * Every public result and the durable work, bucket, reservation and receipt
 * rows are compared at each action. One SQL session checks statements and
 * triggers, not concurrent Pg row locks. Burst refill time is held outside
 * the domain; this samples within a window and after expiry, not timestamp jitter.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
  admitAsk,
  recordAskProviderUsage,
  type AskQuotaConfig,
} from "../src/agentWork/askQuota.ts";
import { inTransaction } from "../src/db/postgres.ts";
import { isAppError } from "../src/errors/appError.ts";
import { oracleHead, oracleId } from "./durabilityFixture.ts";
import { inOracleDatabase } from "./oracleDatabase.ts";

const quotaLaw = "ask reservation and receipt accounting is atomic";
const modes = [
  "provider rejection",
  "actor rejection",
  "repository rejection",
  "installation rejection",
  "same window release",
  "window rollover",
  "webhook conflict",
  "legacy known charge",
] as const;
type Mode = (typeof modes)[number];
type Action =
  | { kind: "admit"; id: number; mention: number; webhook?: number }
  | { kind: "receipt"; id: number; execution: number; tokens: number }
  | { kind: "legacy charge"; id: number; tokens: number }
  | { kind: "release"; id: number }
  | { kind: "rollover" };
type History = { readonly mode: Mode; readonly units: number; readonly actual: number };
const history = fc.record({
  mode: fc.constantFrom(...modes),
  units: fc.integer({ min: 6, max: 20 }),
  actual: fc.integer({ min: 1, max: 4 }),
});

const receipt = (id: number, execution: number, tokens: number) =>
  ({
    kind: "receipt",
    id,
    execution,
    tokens,
  }) satisfies Action;
const release = (id: number) => ({ kind: "release", id }) satisfies Action;

// A second mention targets the same work, not a second computation. A receipt
// conflict varies just its final token count, not the execution identity.
function actions({ mode, actual }: History) {
  const first: Action = { kind: "admit", id: 1, mention: 1 };
  const duplicate: Action = { kind: "admit", id: 9, mention: 1 };
  const second: Action = { kind: "admit", id: 2, mention: 2 };
  if (mode === "provider rejection") {
    return [
      first,
      duplicate,
      second,
      receipt(1, 1, actual + 0.2),
      receipt(1, 1, actual + 0.9),
      receipt(1, 1, actual + 1),
      second,
      release(1),
      release(1),
    ];
  }
  if (mode === "same window release") {
    return [
      first,
      second,
      release(1),
      release(1),
      receipt(1, 1, actual),
      receipt(1, 2, actual + 1),
      receipt(1, 3, 0),
      release(2),
    ];
  }
  if (mode === "window rollover") {
    return [
      first,
      second,
      release(1),
      { kind: "rollover" } as const,
      { kind: "admit", id: 3, mention: 3 } satisfies Action,
      receipt(1, 1, actual),
      receipt(1, 1, actual),
      receipt(1, 1, actual + 1),
      release(2),
    ];
  }
  if (mode === "webhook conflict")
    return [first, { ...second, webhook: 1 }, release(1)] satisfies Action[];
  if (mode === "legacy known charge")
    return [
      first,
      { kind: "legacy charge", id: 1, tokens: actual },
      second,
      receipt(1, 1, actual + 1),
      release(1),
    ] satisfies Action[];
  return [first, duplicate, second, release(1), release(1), second];
}

const scopes = ["actor", "installation", "repository"] as const;
const actorKey = "actor:1:7";
const repositoryKey = "repository:1:oracle/repo";
const installationKey = "installation:1";
const usageConflict = "agent_work.ask_quota_execution_conflict";

function quotaModel(plan: History) {
  type Work = {
    mention: number;
    receipts: Map<number, number>;
    webhook: number;
    legacyCharge: number | undefined;
    estimate: number;
    released: boolean;
    chargedWindow?: number;
  };
  const work = new Map<number, Work>();
  const budget = plan.mode === "provider rejection" ? plan.units + plan.actual : plan.units * 3;
  let debit = 0;
  let burstDebits = 0;
  let window = 0;
  let rolled = false;
  return actions(plan).map((action) => {
    let result: object | null = null;
    const active = () => [...work.values()].filter(({ released }) => !released);
    if (action.kind === "admit") {
      const retained = [...work].find(([, item]) => item.mention === action.mention);
      if (retained) {
        result = {
          kind: "retained",
          id: oracleId(retained[0]),
          webhookEventId: oracleId(retained[0] + 100),
        };
      } else {
        if (rolled) {
          window++;
          debit = 0;
          rolled = false;
        }
        const maxedScope = scopes.find(
          (scope) => plan.mode === `${scope} rejection` && active().length === 1,
        );
        const offers = active().reduce((sum, item) => sum + item.estimate, 0);
        if (maxedScope) result = { kind: "throttled", reason: `${maxedScope}_outstanding` };
        else if (debit + offers + plan.units > budget)
          result = { kind: "throttled", reason: "provider_budget" };
        else {
          const webhook = action.webhook ?? action.id;
          const winner = [...work].find(([, item]) => item.webhook === webhook);
          if (winner) {
            result = {
              kind: "admitted",
              id: oracleId(winner[0]),
              created: false,
              providerReservationTokens: 0,
            };
          } else {
            burstDebits++;
            work.set(action.id, {
              mention: action.mention,
              webhook,
              legacyCharge: undefined,
              receipts: new Map(),
              estimate: plan.units,
              released: false,
            });
            result = {
              kind: "admitted",
              id: oracleId(action.id),
              created: true,
              providerReservationTokens: plan.units,
            };
          }
        }
      }
    } else if (action.kind === "rollover") {
      rolled = true;
    } else {
      const item = work.get(action.id);
      if (item && action.kind === "legacy charge") {
        item.estimate = 0;
        item.legacyCharge = action.tokens;
        debit += action.tokens;
      }
      if (item && action.kind === "release" && !item.released) {
        item.released = true;
        if (item.estimate > 0) {
          item.chargedWindow = window;
          debit += item.estimate;
        }
      }
      if (item && action.kind === "receipt") {
        const tokens = Math.floor(action.tokens);
        if (item.receipts.has(action.execution)) {
          if (item.receipts.get(action.execution) !== tokens) result = { error: usageConflict };
        } else {
          item.receipts.set(action.execution, tokens);
          if (item.chargedWindow === undefined) debit += tokens;
          else if (item.chargedWindow === window) debit += tokens - item.estimate;
          if (item.chargedWindow === undefined || item.chargedWindow === window) {
            item.chargedWindow = undefined;
            item.estimate = 0;
          }
        }
      }
    }
    const reserved = active().reduce((sum, item) => sum + item.estimate, 0);
    const ids = [...work.keys()].toSorted((a, b) => a - b);
    return {
      result,
      work: ids.map((id) => ({
        id: oracleId(id),
        status: work.get(id)?.released ? "completed" : "queued",
      })),
      buckets: scopes.map((scope) => ({
        scope,
        outstanding: active().length,
        burst: 20 - burstDebits,
        used: scope === "installation" ? debit : 0,
        reserved: scope === "installation" ? reserved : 0,
      })),
      reservations: ids.map((id) => {
        const item = work.get(id)!;
        const known = item.legacyCharge !== undefined || item.receipts.size > 0;
        return {
          id: oracleId(id),
          released: item.released,
          known,
          used: [...item.receipts.values()].reduce((a, b) => a + b, item.legacyCharge ?? 0),
          reserved: item.released ? 0 : item.estimate,
          unknown: item.released ? item.estimate : 0,
          actor: actorKey,
          repository: repositoryKey,
          installation: installationKey,
        };
      }),
      receipts: ids.flatMap((id) =>
        [...work.get(id)!.receipts]
          .toSorted(([a], [b]) => a - b)
          .map(([execution, tokens]) => ({
            id: oracleId(id),
            execution: oracleId(execution + 200),
            tokens,
          })),
      ),
    };
  });
}

oracleProperty({
  id: "ask-quota-durable-accounting",
  owns: ["src/agentWork/askQuota.ts#admitAsk", "src/agentWork/askQuota.ts#recordAskProviderUsage"],
  law: {
    statement:
      "For every tested admission, receipt, release and rollover history, recorded asks, outstanding counts and used and reserved provider tokens reflect only committed admission and unique usage.",
    authority:
      "docs/agent-work-ops.md: Ask admission, execution receipts and terminal release; test/integration/askQuota.integration.test.ts: usage reconciliation and rollover.",
    limits:
      "One actor, repository and installation, no concurrent transactions, disabled provider-budget mode, or burst refill cadence. Real SQL runs two bases so the oracle gate stays fast; every required state is constructed.",
  },
  histories: {
    arbitrary: history,
    fixedSeeds: [725443],
    runs: 7,
    bases: 2,
    states: [
      ...modes,
      "exact budget",
      "duplicate mention",
      "receipt replay",
      "receipt conflict",
      "release replay",
      "late receipt",
      "zero-token receipt",
      "conflicting webhook restored capacity",
      "known charge without receipts",
    ],
    constructed: modes.map((mode) => ({
      name: mode,
      enters:
        mode === "provider rejection"
          ? [
              mode,
              "exact budget",
              "duplicate mention",
              "receipt replay",
              "receipt conflict",
              "release replay",
            ]
          : mode === "same window release"
            ? [mode, "late receipt", "zero-token receipt"]
            : mode === "window rollover"
              ? [mode, "late receipt"]
              : mode === "webhook conflict"
                ? [mode, "conflicting webhook restored capacity"]
                : mode === "legacy known charge"
                  ? [mode, "known charge without receipts"]
                  : [mode],
      build: (base: History) => ({ ...base, mode }),
    })),
  },
  // Debits are the sum of committed unique usage, with one provisional
  // charge to replace when evidence arrives in the same provider window.
  model: quotaModel,
  driver: async (plan, observe) => {
    await inOracleDatabase(async (db) => {
      const { mode, units, actual } = plan;
      const cfg: AskQuotaConfig = {
        actorMaxOutstanding: mode === "actor rejection" ? 1 : 6,
        repositoryMaxOutstanding: mode === "repository rejection" ? 1 : 6,
        installationMaxOutstanding: mode === "installation rejection" ? 1 : 6,
        actorBurst: 20,
        repositoryBurst: 20,
        installationBurst: 20,
        actorRefillSeconds: 1_000_000,
        repositoryRefillSeconds: 1_000_000,
        installationRefillSeconds: 1_000_000,
        providerBudgetTokens: mode === "provider rejection" ? units + actual : units * 3,
        providerBudgetWindowSeconds: 3600,
        providerReservationTokens: units,
      };
      const released = new Set<number>();
      const seenReceipts = new Map<string, number>();
      for (const action of actions(plan)) {
        let result: unknown = null;
        if (action.kind === "admit") {
          const webhookEventId = oracleId((action.webhook ?? action.id) + 100);
          await db.query(
            `INSERT INTO webhook_events (id,dedupe_key,event_name,body_sha256,processing_decision)
            VALUES ($1::uuid,$1::text,'issue_comment','oracle','accepted') ON CONFLICT (id) DO NOTHING`,
            [webhookEventId],
          );
          result = await inTransaction(db, (client) =>
            admitAsk(
              client,
              {
                workItemId: oracleId(action.id),
                webhookEventId,
                ref: {
                  owner: "oracle",
                  repo: "repo",
                  installationId: 1,
                  prNumber: 1,
                  headSha: oracleHead,
                },
                question: "why?",
                replyTarget: { kind: "prConversation", prNumber: 1 },
                commentId: action.mention,
                commenterId: 7,
              },
              cfg,
            ),
          ).catch((error: unknown) => ({ error: isAppError(error) ? error.code : String(error) }));
          if (action.id === 9) observe("reach", "duplicate mention");
        } else if (action.kind === "legacy charge") {
          await db.query(
            `UPDATE ask_quota_reservations SET provider_usage_known=true,
               provider_tokens_used=$2, reserved_provider_tokens=0 WHERE work_item_id=$1`,
            [oracleId(action.id), action.tokens],
          );
          await db.query(
            `UPDATE ask_quota_buckets SET provider_tokens_used=$1, provider_tokens_reserved=0
              WHERE scope='installation'`,
            [action.tokens],
          );
        } else if (action.kind === "receipt") {
          if (action.tokens === 0) observe("reach", "zero-token receipt");
          const key = `${action.id}/${action.execution}`;
          const previous = seenReceipts.get(key);
          if (previous !== undefined)
            observe(
              "reach",
              previous === Math.floor(action.tokens) ? "receipt replay" : "receipt conflict",
            );
          else seenReceipts.set(key, Math.floor(action.tokens));
          if (released.has(action.id)) observe("reach", "late receipt");
          result = await recordAskProviderUsage(db, {
            workItemId: oracleId(action.id),
            executionId: oracleId(action.execution + 200),
            usage: { totalTokens: action.tokens, estimated: false },
          }).then(
            () => null,
            (error: unknown) => ({ error: isAppError(error) ? error.code : String(error) }),
          );
        } else if (action.kind === "release") {
          if (released.has(action.id)) observe("reach", "release replay");
          released.add(action.id);
          await db.query("UPDATE agent_work_items SET status='completed' WHERE id=$1", [
            oracleId(action.id),
          ]);
        } else {
          // Move the existing window and its provisional charge together.
          await db.query(
            "UPDATE ask_quota_buckets SET provider_window_started_at='2020-01-01' WHERE scope='installation'",
          );
          await db.query(
            "UPDATE ask_quota_reservations SET unknown_usage_window_started_at='2020-01-01' WHERE unknown_usage_charged > 0",
          );
        }
        const work = (await db.query("SELECT id,status FROM agent_work_items ORDER BY id")).rows;
        const buckets = (
          await db.query(`SELECT scope, outstanding_count AS outstanding, round(token_balance)::int AS burst,
          provider_tokens_used::int AS used, provider_tokens_reserved::int AS reserved FROM ask_quota_buckets ORDER BY scope`)
        ).rows;
        const reservations = (
          await db.query(`SELECT work_item_id AS id,released_at IS NOT NULL AS released,provider_usage_known AS known,
          provider_tokens_used::int AS used,reserved_provider_tokens::int AS reserved, unknown_usage_charged::int AS unknown,
          actor_scope_key AS actor, repository_scope_key AS repository, installation_scope_key AS installation
          FROM ask_quota_reservations ORDER BY work_item_id`)
        ).rows;
        const receipts = (
          await db.query(`SELECT work_item_id AS id,execution_id AS execution,provider_tokens_used::int AS tokens
          FROM ask_quota_execution_receipts ORDER BY work_item_id,execution_id`)
        ).rows;
        const installation = buckets.find((row) => row.scope === "installation");
        if (action.kind === "admit" && action.webhook !== undefined && reservations.length === 1)
          observe("reach", "conflicting webhook restored capacity");
        if (
          action.kind === "legacy charge" &&
          reservations[0]?.known === true &&
          receipts.length === 0
        )
          observe("reach", "known charge without receipts");
        if (
          installation &&
          Number(installation.used) + Number(installation.reserved) === cfg.providerBudgetTokens
        )
          observe("reach", "exact budget");
        observe("quota", { result, work, buckets, reservations, receipts });
      }
      observe("reach", mode);
    });
  },
  check: (_plan, trace, expected) =>
    differs(
      "quota",
      quotaLaw,
      trace.filter((entry) => entry.checkpoint === "quota").map((entry) => entry.value),
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "identical receipt is charged twice",
      law: quotaLaw,
      history: { constructed: "provider rejection" },
      corrupt: (trace, { actual }) => {
        const replay = trace.filter((entry) => entry.checkpoint === "quota")[4];
        return trace.map((entry) =>
          entry === replay
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  buckets: scopes.map((scope) => ({
                    scope,
                    outstanding: 1,
                    used: scope === "installation" ? 2 * actual : 0,
                    reserved: 0,
                  })),
                },
              }
            : entry,
        );
      },
    },
    {
      name: "provider rejection leaves an orphan reservation",
      law: quotaLaw,
      history: { constructed: "provider rejection" },
      corrupt: (trace, { units }) => {
        const rejection = trace.filter((entry) => entry.checkpoint === "quota")[2];
        return trace.map((entry) =>
          entry === rejection
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  buckets: scopes.map((scope) => ({
                    scope,
                    outstanding: 2,
                    used: 0,
                    reserved: scope === "installation" ? 2 * units : 0,
                  })),
                },
              }
            : entry,
        );
      },
    },
    {
      name: "old-window usage carries over after expiration",
      law: quotaLaw,
      history: { constructed: "window rollover" },
      corrupt: (trace, { units }) => {
        const rollover = trace.filter((entry) => entry.checkpoint === "quota")[4];
        return trace.map((entry) =>
          entry === rollover
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  buckets: scopes.map((scope) => ({
                    scope,
                    outstanding: 2,
                    used: scope === "installation" ? units : 0,
                    reserved: scope === "installation" ? 2 * units : 0,
                  })),
                },
              }
            : entry,
        );
      },
    },
    {
      name: "late evidence reopens a released ask",
      law: quotaLaw,
      history: { constructed: "same window release" },
      corrupt: (trace) => {
        const late = trace.filter((entry) => entry.checkpoint === "quota")[4];
        return trace.map((entry) =>
          entry === late
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  work: [
                    { id: oracleId(1), status: "queued" },
                    { id: oracleId(2), status: "queued" },
                  ],
                },
              }
            : entry,
        );
      },
    },
  ],
});
