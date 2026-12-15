import assert from "node:assert/strict";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConforms, createSpockTrace } from "tear-spock";
import { recordReviewLifecycleObservation } from "../../src/agentWork/intake/workItemRepository.ts";
import {
  beginWorkAttempt,
  claimWorkForExecution,
  markWorkCancelled,
  markWorkCompleted,
  markWorkFailed,
  markWorkRetrying,
} from "../../src/agentWork/workItemStateRepository.ts";
import type { WorkStatus } from "../../src/agentWork/types.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/work_item_lifecycle.spock");

type PrLifecycle = "Unknown" | "Open" | "Closed" | "Merged";
type SpockWorkStatus = "Queued" | "Running" | "Completed" | "Failed" | "Cancelled" | "Superseded";

type Step =
  | {
      readonly op:
        | "claim"
        | "begin_attempt"
        | "complete"
        | "fail"
        | "retry"
        | "link_replacement"
        | "force_complete"
        | "request_cancel"
        | "finalize_cancelled"
        | "supersede"
        | "mark_orphaned_failed";
    }
  | {
      readonly op: "observe_pr_lifecycle";
      readonly state: "open" | "closed" | "merged";
      readonly time: number;
    };

const stepGen = gen.oneOf(
  gen.record({
    op: gen.constantFrom(
      "claim" as const,
      "begin_attempt" as const,
      "complete" as const,
      "fail" as const,
      "retry" as const,
      "link_replacement" as const,
      "force_complete" as const,
      "request_cancel" as const,
      "finalize_cancelled" as const,
      "supersede" as const,
      "mark_orphaned_failed" as const,
    ),
  }),
  gen.record({
    op: gen.constant("observe_pr_lifecycle" as const),
    state: gen.constantFrom("open" as const, "closed" as const, "merged" as const),
    time: gen.int(0, 3),
  }),
);

const SPOCK_STATUS: Record<WorkStatus, SpockWorkStatus> = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  superseded: "Superseded",
};

function toSpockStatus(status: WorkStatus): SpockWorkStatus {
  return SPOCK_STATUS[status];
}

function toSpockLifecycle(state: "open" | "closed" | "merged"): PrLifecycle {
  if (state === "open") return "Open";
  if (state === "closed") return "Closed";
  return "Merged";
}

function isoForTick(tick: number): string {
  return `2026-01-01T00:00:0${tick}Z`;
}

function createLifecycleDb() {
  let status: WorkStatus = "queued";
  let cancelRequestedAt: Date | null = null;
  let attemptCount = 0;
  let prLifecycle: PrLifecycle = "Unknown";
  let prObservedAt = 0;

  const client = {
    async query(sql: string, values?: readonly unknown[]) {
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("INSERT INTO pr_review_lifecycle")) {
        const nextState = toSpockLifecycle(values?.[1] as "open" | "closed" | "merged");
        const observedAt = Number(String(values?.[2]).slice(-2, -1));
        const guardsMerged = /pr_review_lifecycle\.state\s*<>\s*'merged'/i.test(sql);
        const guardsNewer = /EXCLUDED\.observed_at\s*>\s*pr_review_lifecycle\.observed_at/i.test(
          sql,
        );
        const guardsTieMerged =
          /EXCLUDED\.observed_at\s*=\s*pr_review_lifecycle\.observed_at[\s\S]*EXCLUDED\.state\s*=\s*'merged'/i.test(
            sql,
          );
        const guardsTieClosedFromOpen =
          /EXCLUDED\.state\s*=\s*'closed'\s+AND\s+pr_review_lifecycle\.state\s*=\s*'open'/i.test(
            sql,
          );
        const hasTimestampPredicate = guardsNewer || guardsTieMerged || guardsTieClosedFromOpen;
        const passesMergedGuard = !guardsMerged || prLifecycle !== "Merged";
        const passesTimeGuard =
          !hasTimestampPredicate ||
          (guardsNewer && observedAt > prObservedAt) ||
          (observedAt === prObservedAt &&
            ((guardsTieMerged && nextState === "Merged") ||
              (guardsTieClosedFromOpen && nextState === "Closed" && prLifecycle === "Open")));
        const accepted = prLifecycle === "Unknown" || (passesMergedGuard && passesTimeGuard);
        if (!accepted) return { rows: [], rowCount: 0 };
        prLifecycle = nextState;
        prObservedAt = observedAt;
        return { rows: [{ state: values?.[1] }], rowCount: 1 };
      }
      if (sql.includes("UPDATE agent_work_items AS w")) {
        const toMatch = sql.match(/SET\s+status = '(\w+)'/);
        const nextStatus = toMatch?.[1] as WorkStatus | undefined;
        const inMatch = sql.match(/w\.status IN \(([^)]+)\)/);
        const eqMatch = sql.match(/w\.status = '(\w+)'/);
        const allowedFrom =
          inMatch?.[1] != null
            ? inMatch[1].split(",").map((s) => s.trim().replaceAll("'", ""))
            : eqMatch?.[1] != null
              ? [eqMatch[1]]
              : [];
        const unlessCancel = sql.includes("w.cancel_requested_at IS NULL");
        if (
          nextStatus != null &&
          allowedFrom.includes(status) &&
          (!unlessCancel || cancelRequestedAt === null)
        ) {
          const prior = status;
          status = nextStatus;
          if (nextStatus === "cancelled" || nextStatus === "superseded") {
            cancelRequestedAt = cancelRequestedAt ?? new Date();
          }
          const stamp = new Date("2026-01-01T00:00:00Z");
          return {
            rows: [
              {
                id: values?.[0],
                status,
                prior_status: prior,
                created_at: stamp,
                started_at: stamp,
                attempt_count: attemptCount,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM agent_work_items") && sql.includes("attempt_count")) {
        const stamp = new Date("2026-01-01T00:00:00Z");
        return {
          rows: [
            {
              status,
              cancel_requested_at: cancelRequestedAt,
              attempt_count: attemptCount,
              created_at: stamp,
              started_at: stamp,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("FROM agent_work_items") && sql.includes("FOR UPDATE")) {
        return { rows: [{ status }], rowCount: 1 };
      }
      if (sql.includes("SET attempt_count = attempt_count + 1")) {
        attemptCount += 1;
        return { rows: [{ attempt_count: attemptCount }], rowCount: 1 };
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
    getState: () => ({
      status,
      cancelRequested: cancelRequestedAt !== null,
      attemptCount,
      prLifecycle,
      prObservedAt,
    }),
    requestCancel() {
      if ((status === "queued" || status === "running") && cancelRequestedAt === null) {
        cancelRequestedAt = new Date();
        return true;
      }
      return false;
    },
    supersede() {
      if (status === "queued" || status === "running") {
        status = "superseded";
        cancelRequestedAt = cancelRequestedAt ?? new Date();
        return true;
      }
      return false;
    },
    forceComplete() {
      if ((status === "queued" || status === "running") && cancelRequestedAt === null) {
        status = "completed";
        return true;
      }
      return false;
    },
    markOrphanFailed() {
      if ((status === "queued" || status === "running") && cancelRequestedAt === null) {
        status = "failed";
        return true;
      }
      return false;
    },
  };
}

export const workItemLifecycleTarget: FuzzTarget = {
  name: "work-item-lifecycle",
  spec: "spec/work_item_lifecycle.spock",
  description:
    "Fuzzes agent_work_items transitions and pr_review_lifecycle ordering against work_item_lifecycle.spock",
  async run(options: PropertyOptions) {
    await property(gen.array(stepGen, { minLength: 1, maxLength: 16 }), async (steps: Step[]) => {
      const db = createLifecycleDb();
      const workItemId = "wi-1";
      let hasReplacement = false;

      const observe = () => {
        const st = db.getState();
        return {
          status: toSpockStatus(st.status),
          cancel_requested: st.cancelRequested,
          attempt_count: st.attemptCount,
          has_replacement: hasReplacement,
          pr_lifecycle: st.prLifecycle,
          pr_observed_at: st.prObservedAt,
          completed_while_cancelled: false,
        };
      };

      const trace = createSpockTrace().init(observe());

      for (const step of steps) {
        const st = db.getState();
        if (step.op === "observe_pr_lifecycle") {
          const accepted = await recordReviewLifecycleObservation(
            db.client,
            "pr:acme/app#1",
            { state: step.state, observedAt: isoForTick(step.time) },
            "evt-1",
          );
          if (accepted) {
            trace.step(observe(), "observe_pr_lifecycle", [
              toSpockLifecycle(step.state),
              step.time,
            ]);
          }
          continue;
        }

        switch (step.op) {
          case "claim": {
            const claimed = await claimWorkForExecution(db.pool, workItemId, null);
            if (claimed !== null) trace.step(observe(), "claim", []);
            break;
          }
          case "begin_attempt": {
            const attempt = await beginWorkAttempt(db.pool, workItemId, null, 3);
            if (attempt.kind === "started") {
              assert.ok(attempt.claim.attemptCount <= 3);
              trace.step(observe(), "begin_attempt", []);
            }
            break;
          }
          case "complete": {
            const ok = await markWorkCompleted(db.pool, workItemId, null);
            if (ok) {
              assert.equal(st.cancelRequested, false);
              trace.step(observe(), "complete", []);
            }
            break;
          }
          case "fail": {
            const ok = await markWorkFailed(db.pool, workItemId, new Error("boom"), null);
            if (ok) trace.step(observe(), "fail", []);
            break;
          }
          case "retry": {
            const ok = await markWorkRetrying(db.pool, workItemId, new Error("transient"), null);
            if (ok) trace.step(observe(), "retry", []);
            break;
          }
          case "link_replacement": {
            if (
              st.status === "running" &&
              !st.cancelRequested &&
              !hasReplacement &&
              st.prLifecycle !== "Closed" &&
              st.prLifecycle !== "Merged"
            ) {
              hasReplacement = true;
              trace.step(observe(), "link_replacement", []);
            }
            break;
          }
          case "force_complete": {
            if (hasReplacement && db.forceComplete()) {
              trace.step(observe(), "force_complete_rescheduled_parent", []);
            }
            break;
          }
          case "request_cancel": {
            if (db.requestCancel()) trace.step(observe(), "request_cancel", []);
            break;
          }
          case "finalize_cancelled": {
            const ok = await markWorkCancelled(db.pool, workItemId, null);
            if (ok) trace.step(observe(), "finalize_cancelled", []);
            break;
          }
          case "supersede": {
            if (db.supersede()) trace.step(observe(), "supersede", []);
            break;
          }
          case "mark_orphaned_failed": {
            if (db.markOrphanFailed()) trace.step(observe(), "mark_orphaned_failed", []);
            break;
          }
        }
      }

      await assertConforms(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "work-item-lifecycle-conformance",
      testCommand: "npm run fuzz -- work-item-lifecycle",
    });
  },
};
