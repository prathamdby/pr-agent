import assert from "node:assert/strict";
import path from "node:path";
import type { PoolClient } from "pg";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import {
  acquirePrActorLease,
  isPrActorLeaseHeld,
  releasePrActorLease,
  releasePrActorLeaseHeldByWorkItems,
  renewPrActorLease,
} from "../../src/agentWork/prActorLease.ts";
import { fenceForEpoch, fencedWrite } from "../../src/agentWork/writeFence.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/pr_actor_lease.spock");
const LIVE_ACQUIRE_PREDICATE = "WHERE l.work_item_id IS NULL OR l.expires_at <= now()";

function conflictPredicate(sql: string): string | null {
  const match = sql.match(/WHERE\s+l\.work_item_id[\s\S]*?(?=RETURNING)/i);
  if (match == null) return null;
  return match[0].replace(/\s+/g, " ").trim();
}

type WorkerId = "W1" | "W2" | "R1";
type ItemId = "I1" | "I2";
type Phase = "Idle" | "Held" | "Mutating" | "Armed" | "Sent" | "Done";

const WORKERS: readonly WorkerId[] = ["W1", "W2", "R1"];
const ITEMS: readonly ItemId[] = ["I1", "I2"];

function itemOf(w: WorkerId): ItemId {
  return w === "W2" ? "I2" : "I1";
}

type Step =
  | { readonly op: "expire" }
  | { readonly op: "cancel_clear" }
  | {
      readonly op:
        | "acquire"
        | "renew"
        | "observe_loss"
        | "mark_mutating"
        | "recover_in_flight"
        | "drop_before_mutating"
        | "arm"
        | "abort_gate"
        | "reconcile"
        | "release"
        | "mark_terminal"
        | "terminal_close";
      readonly worker: WorkerId;
    };

const stepGen = gen.oneOf(
  gen.constant({ op: "expire" as const }),
  gen.constant({ op: "cancel_clear" as const }),
  gen.record({
    op: gen.constantFrom(
      "acquire" as const,
      "renew" as const,
      "observe_loss" as const,
      "mark_mutating" as const,
      "recover_in_flight" as const,
      "drop_before_mutating" as const,
      "arm" as const,
      "abort_gate" as const,
      "reconcile" as const,
      "release" as const,
      "mark_terminal" as const,
      "terminal_close" as const,
    ),
    worker: gen.constantFrom("W1" as const, "W2" as const, "R1" as const),
  }),
);

function createInMemoryLeaseDb() {
  let leaseEpoch = 0;
  let leaseItem: ItemId | null = null;
  let leaseExpired = true;

  const client = {
    async query(sql: string, values?: readonly unknown[]) {
      if (sql.includes("INSERT INTO pr_actor_leases")) {
        const workItemId = values?.[2] as ItemId;
        const incrementsEpoch = /SET\s+lease_epoch\s*=\s*l\.lease_epoch\s*\+\s*1/i.test(sql);
        const predicate = conflictPredicate(sql);
        const guardIntact = predicate === LIVE_ACQUIRE_PREDICATE;
        const conflictAllowed = !guardIntact || leaseItem === null || leaseExpired;
        if (leaseEpoch === 0 || conflictAllowed) {
          leaseEpoch = leaseEpoch === 0 ? 1 : incrementsEpoch ? leaseEpoch + 1 : leaseEpoch;
          leaseItem = workItemId;
          leaseExpired = false;
          return { rows: [{ lease_epoch: leaseEpoch }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT work_item_id, lease_epoch")) {
        return {
          rows: leaseEpoch > 0 ? [{ work_item_id: leaseItem, lease_epoch: leaseEpoch }] : [],
          rowCount: leaseEpoch > 0 ? 1 : 0,
        };
      }
      if (sql.includes("SET renewed_at = now()")) {
        const epoch = Number(values?.[2]);
        const workItemId = values?.[4] as ItemId;
        const checksEpoch = /AND\s+lease_epoch\s*=\s*\$3/i.test(sql);
        const checksItem = /AND\s+work_item_id\s*=\s*\$5/i.test(sql);
        const checksExpiry = /AND\s+expires_at\s*>\s*now\(\)/i.test(sql);
        if (
          (!checksEpoch || leaseEpoch === epoch) &&
          (!checksItem || leaseItem === workItemId) &&
          (!checksExpiry || !leaseExpired)
        ) {
          leaseExpired = false;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM unnest(")) {
        const ids = (values?.[2] as readonly ItemId[]) ?? [];
        const epochs = (values?.[3] as readonly number[]) ?? [];
        const checksItem = /p\.id\s*=\s*l\.work_item_id/i.test(sql);
        const checksEpoch = /p\.epoch\s*=\s*l\.lease_epoch/i.test(sql);
        const matched = ids.some(
          (id, idx) =>
            (!checksItem || id === leaseItem) && (!checksEpoch || epochs[idx] === leaseEpoch),
        );
        if (matched) {
          leaseItem = null;
          leaseExpired = true;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("UPDATE pr_actor_leases") && sql.includes("SET work_item_id = NULL")) {
        const epoch = Number(values?.[2]);
        const checksEpoch = /AND\s+lease_epoch\s*=\s*\$3/i.test(sql);
        if (!checksEpoch || leaseEpoch === epoch) {
          leaseItem = null;
          leaseExpired = true;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT 1 AS ok") && sql.includes("FROM pr_actor_leases")) {
        const workItemId = values?.[0] as ItemId;
        const epoch = Number(values?.[1]);
        const checksItem = /work_item_id\s*=\s*\$1/i.test(sql);
        const checksEpoch = /lease_epoch\s*=\s*\$2/i.test(sql);
        const checksExpiry = /expires_at\s*>\s*now\(\)/i.test(sql);
        const held =
          (!checksItem || leaseItem === workItemId) &&
          (!checksEpoch || leaseEpoch === epoch) &&
          (!checksExpiry || !leaseExpired);
        return { rows: held ? [{ ok: 1 }] : [], rowCount: held ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as PoolClient;

  return {
    client,
    getState: () => ({ leaseEpoch, leaseItem, leaseExpired }),
    expire() {
      if (leaseItem !== null && !leaseExpired) {
        leaseExpired = true;
        return true;
      }
      return false;
    },
  };
}

export const prActorLeaseTarget: FuzzTarget = {
  name: "pr-actor-lease",
  spec: "spec/pr_actor_lease.spock",
  description:
    "Fuzzes PR actor lease acquire/renew/fence/reconcile protocol against pr_actor_lease.spock",
  async run(options: PropertyOptions) {
    await property(gen.array(stepGen, { minLength: 1, maxLength: 16 }), async (steps: Step[]) => {
      const probe = createInMemoryLeaseDb();
      const probeKey = { resourceKey: "pr:owner/repo#1", workType: "review" as const };
      const first = await acquirePrActorLease(probe.client, {
        ...probeKey,
        workItemId: "I1",
        holderId: "W1",
        ttlSeconds: 60,
      });
      assert.equal(first.acquired, true, "the first acquire must take an empty slot");
      const stolen = await acquirePrActorLease(probe.client, {
        ...probeKey,
        workItemId: "I2",
        holderId: "W2",
        ttlSeconds: 60,
      });
      assert.equal(stolen.acquired, false, "a live lease must not be stolen");

      const db = createInMemoryLeaseDb();
      const key = { resourceKey: "pr:owner/repo#1", workType: "review" as const };
      const phase: Record<WorkerId, Phase> = { W1: "Idle", W2: "Idle", R1: "Idle" };
      const heldEpoch: Record<WorkerId, number> = { W1: 0, W2: 0, R1: 0 };
      const signalAborted: Record<WorkerId, boolean> = { W1: false, W2: false, R1: false };
      const intentMutating: Record<ItemId, boolean> = { I1: false, I2: false };
      const intentSendStarted: Record<ItemId, boolean> = { I1: false, I2: false };
      const intentEpoch: Record<ItemId, number> = { I1: 0, I2: 0 };
      const sends: Record<ItemId, number> = { I1: 0, I2: 0 };
      let durableEpoch = 0;
      let durableItem: ItemId | null = null;
      const staleDurable = false;
      const itemTerminal: Record<ItemId, boolean> = { I1: false, I2: false };

      const liveArmed = (item: ItemId) => {
        const st = db.getState();
        return st.leaseItem === item && !st.leaseExpired && st.leaseEpoch === intentEpoch[item];
      };

      const inFlight = (item: ItemId) =>
        intentMutating[item] && (intentSendStarted[item] || liveArmed(item));

      const resourceInFlight = () => ITEMS.some(inFlight);

      const observe = () => {
        const st = db.getState();
        return {
          lease_epoch: st.leaseEpoch,
          lease_item: st.leaseItem,
          lease_expired: st.leaseExpired,
          phase: { ...phase },
          held_epoch: { ...heldEpoch },
          signal_aborted: { ...signalAborted },
          intent_mutating: { ...intentMutating },
          intent_send_started: { ...intentSendStarted },
          intent_epoch: { ...intentEpoch },
          sends: { ...sends },
          durable_epoch: durableEpoch,
          durable_item: durableItem,
          stale_durable: staleDurable,
          item_terminal: { ...itemTerminal },
        };
      };

      const trace = createSpockTrace().init(observe());

      for (const step of steps) {
        const st = db.getState();
        if (step.op === "expire") {
          if (db.expire()) trace.step(observe(), "expire", []);
          continue;
        }
        if (step.op === "cancel_clear") {
          if (st.leaseItem !== null) {
            await releasePrActorLeaseHeldByWorkItems(db.client, {
              ...key,
              holders: [{ workItemId: st.leaseItem, leaseEpoch: st.leaseEpoch }],
            });
            trace.step(observe(), "cancel_clear", []);
          }
          continue;
        }

        const w = step.worker;
        const item = itemOf(w);
        const isHeldNow = () =>
          heldEpoch[w] > 0
            ? isPrActorLeaseHeld(db.client, item, heldEpoch[w])
            : Promise.resolve(false);

        switch (step.op) {
          case "acquire": {
            if (phase[w] !== "Idle" || st.leaseEpoch >= 3) break;
            const res = await acquirePrActorLease(db.client, {
              ...key,
              workItemId: item,
              holderId: w,
              ttlSeconds: 60,
            });
            if (res.acquired) {
              phase[w] = "Held";
              heldEpoch[w] = res.leaseEpoch;
              trace.step(observe(), "acquire", [w]);
            }
            break;
          }
          case "renew": {
            if (!["Held", "Mutating", "Armed", "Sent"].includes(phase[w])) break;
            if (!st.leaseExpired || heldEpoch[w] <= 0) break;
            const renewed = await renewPrActorLease(db.client, {
              ...key,
              leaseEpoch: heldEpoch[w],
              ttlSeconds: 60,
              workItemId: item,
            });
            if (renewed) trace.step(observe(), "renew", [w]);
            break;
          }
          case "observe_loss": {
            if (signalAborted[w] || !["Held", "Mutating", "Armed", "Sent"].includes(phase[w]))
              break;
            if (!(await isHeldNow())) {
              signalAborted[w] = true;
              trace.step(observe(), "observe_loss", [w]);
            }
            break;
          }
          case "mark_mutating": {
            if (phase[w] !== "Held" || resourceInFlight()) break;
            if (await isHeldNow()) {
              intentMutating[item] = true;
              intentSendStarted[item] = false;
              intentEpoch[item] = heldEpoch[w];
              phase[w] = "Mutating";
              trace.step(observe(), "mark_mutating", [w]);
            }
            break;
          }
          case "recover_in_flight": {
            if (phase[w] !== "Held" || !resourceInFlight()) break;
            if (await isHeldNow()) {
              phase[w] = "Done";
              trace.step(observe(), "recover_in_flight", [w]);
            }
            break;
          }
          case "drop_before_mutating": {
            if (phase[w] !== "Held") break;
            if (!(await isHeldNow())) {
              phase[w] = "Done";
              trace.step(observe(), "drop_before_mutating", [w]);
            }
            break;
          }
          case "arm": {
            if (phase[w] !== "Mutating") break;
            if (await isHeldNow()) {
              phase[w] = "Armed";
              intentSendStarted[item] = true;
            } else {
              if (intentEpoch[item] === heldEpoch[w] && !intentSendStarted[item]) {
                intentMutating[item] = false;
              }
              phase[w] = "Done";
            }
            trace.step(observe(), "arm", [w]);
            break;
          }
          case "abort_gate": {
            if (phase[w] !== "Armed") break;
            if (!(await isHeldNow()) || signalAborted[w]) {
              phase[w] = "Done";
              trace.step(observe(), "abort_gate", [w]);
            } else if (sends[item] < 3) {
              phase[w] = "Sent";
              sends[item] += 1;
              trace.step(observe(), "abort_gate", [w]);
            }
            break;
          }
          case "reconcile": {
            if (phase[w] !== "Sent") break;
            try {
              await fencedWrite(
                db.client,
                item,
                fenceForEpoch(heldEpoch[w]),
                { before: true },
                async () => {
                  durableEpoch = heldEpoch[w];
                  durableItem = item;
                },
              );
            } catch {
              assert.equal(await isHeldNow(), false);
            }
            phase[w] = "Done";
            trace.step(observe(), "reconcile", [w]);
            break;
          }
          case "release": {
            if (phase[w] !== "Done") break;
            if (heldEpoch[w] === st.leaseEpoch && st.leaseItem === item) {
              await releasePrActorLease(db.client, { ...key, leaseEpoch: heldEpoch[w] });
              trace.step(observe(), "release", [w]);
            }
            break;
          }
          case "mark_terminal": {
            if (itemTerminal[item]) break;
            itemTerminal[item] = true;
            trace.step(observe(), "mark_terminal", [w]);
            break;
          }
          case "terminal_close": {
            if (!itemTerminal[item] || sends.I1 + sends.I2 > 0) break;
            const anyHeld = (
              await Promise.all(
                WORKERS.map((holder) =>
                  heldEpoch[holder] > 0
                    ? isPrActorLeaseHeld(db.client, itemOf(holder), heldEpoch[holder])
                    : Promise.resolve(false),
                ),
              )
            ).some(Boolean);
            const anyActivePath = WORKERS.some((holder) =>
              ["Held", "Mutating", "Armed"].includes(phase[holder]),
            );
            if (!anyHeld && !anyActivePath) {
              intentMutating[item] = true;
              intentSendStarted[item] = true;
              sends[item] = 1;
              trace.step(observe(), "terminal_close", [w]);
            }
            break;
          }
        }
        assert.ok(sends.I1 + sends.I2 <= 1, "at most one GitHub send across workers");
      }

      await assertConforms(trace, { spec: SPEC_PATH, model: "safety" });
    }).run({
      ...options,
      name: "pr-actor-lease-conformance",
      testCommand: "npm run fuzz -- pr-actor-lease",
    });
  },
};
