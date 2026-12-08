import type { Pool } from "pg";
import { isAppError } from "../src/errors/appError.ts";
import { createLeaseMutationBoundary } from "../src/agentWork/leasedExecution.ts";
import {
  acquirePrActorLease,
  isPrActorLeaseHeld,
  releasePrActorLease,
  releasePrActorLeaseHeldByWorkItems,
  renewPrActorLease,
} from "../src/agentWork/prActorLease.ts";
import { createPublishContext, publishOnce } from "../src/agentWork/publishOnce.ts";
import { recordReviewCheckRun } from "../src/agentWork/publishRecordRepository.ts";
import { reviewVerdict } from "../src/agentWork/reviewVerdict.ts";
import { fenceForEpoch, unleasedFence } from "../src/agentWork/writeFence.ts";
import { withPrSurfaceMutationBoundary } from "../src/github/prSurfaceMutation.ts";
import type { PrSurface } from "../src/github/prSurfaceTypes.ts";
import { inOracleDatabase } from "./oracleDatabase.ts";

type Observe = (checkpoint: string, value: unknown) => void;

export const leaseWorkers = {
  original: "00000000-0000-4000-8000-000000000001",
  successor: "00000000-0000-4000-8000-000000000002",
  third: "00000000-0000-4000-8000-000000000003",
};
const foreignWorkItemId = "00000000-0000-4000-8000-000000000004";
const foreignIntentId = "00000000-0000-4000-8000-0000000000f1";
const key = { resourceKey: "oracle/repo#1", workType: "review" } as const;
const ttlSeconds = 300;

async function createFixture(db: Pool) {
  await db.query(
    `INSERT INTO agent_work_items
       (id,type,source,status,owner,repo,pr_number,installation_id,head_sha,review_lens,resource_key)
     SELECT id, 'review', 'slash', 'completed', 'oracle', 'repo', 1, 1, 'head', 'review', $1
       FROM unnest($2::uuid[]) AS candidate(id)`,
    [key.resourceKey, Object.values(leaseWorkers)],
  );
  const acquire = (workItemId: string) =>
    acquirePrActorLease(db, { ...key, workItemId, holderId: workItemId, ttlSeconds });
  const release = (leaseEpoch: number) => releasePrActorLease(db, { ...key, leaseEpoch });
  const expire = async () => {
    await db.query("UPDATE pr_actor_leases SET expires_at = now()");
  };
  return { acquire, release, expire };
}

const outcome = (call: Promise<unknown>) =>
  call.then(
    (value) => ({ value }),
    (error: unknown) => ({ error: isAppError(error) ? error.code : error }),
  );

function gate() {
  let release: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, open: () => release?.() };
}

export async function observeLeaseHandoff(
  plan: { readonly clear: "expire" | "release" | "cancel"; readonly sameWorkItem: boolean },
  observe: Observe,
) {
  await inOracleDatabase(async (db) => {
    const { acquire, expire, release } = await createFixture(db);
    const a = leaseWorkers.original;
    const b = plan.sameWorkItem ? a : leaseWorkers.successor;
    const started = await acquire(a);
    const contended = await acquire(leaseWorkers.successor);
    const renew = (workItemId: string, leaseEpoch: number) =>
      renewPrActorLease(db, { ...key, workItemId, leaseEpoch, ttlSeconds });
    observe("initial epochs", [started, contended]);
    observe("reach", "held lease contended");

    if (plan.clear === "expire") {
      await expire();
      observe("expired", await isPrActorLeaseHeld(db, a, started.leaseEpoch));
      observe("renew before reassignment", await renew(a, started.leaseEpoch));
      observe("renewed lease", await isPrActorLeaseHeld(db, a, started.leaseEpoch));
      await expire();
    } else if (plan.clear === "release") {
      await release(started.leaseEpoch);
    } else {
      await releasePrActorLeaseHeldByWorkItems(db, {
        ...key,
        holders: [{ workItemId: a, leaseEpoch: started.leaseEpoch }],
      });
    }
    observe("reach", plan.clear);
    const replacement = await acquire(b);
    observe("replacement", replacement);
    observe("reach", plan.sameWorkItem ? "same item re-acquires" : "stale actor keeps the epoch");
    await release(started.leaseEpoch);
    observe("after stale release", [
      await isPrActorLeaseHeld(db, a, started.leaseEpoch),
      await isPrActorLeaseHeld(db, b, replacement.leaseEpoch),
      await renew(a, started.leaseEpoch),
      await renew(a, replacement.leaseEpoch),
    ]);
  });
}

const recordingSurface = (log: string[]) =>
  ({
    owner: "oracle",
    repo: "repo",
    prNumber: 1,
    async setLabels(labels: readonly string[]) {
      log.push(...labels);
    },
  }) as PrSurface;

export async function observeInFlightHandoff(
  plan: { readonly mode: "replay" | "handoff" | "third" | "unrelated"; readonly label: string },
  observe: Observe,
) {
  await inOracleDatabase(async (db) => {
    const { acquire, expire, release } = await createFixture(db);
    const { original, successor, third } = leaseWorkers;
    const started = await acquire(original);
    const entered = gate();
    const response = gate();
    const callEvents: Array<{ owner: string; intent: boolean }> = [];
    const label = plan.label;
    const send = (workItemId: string, epoch: number, hold = false, labels = [label]) =>
      withPrSurfaceMutationBoundary(
        {
          owner: "oracle",
          repo: "repo",
          prNumber: 1,
          async setLabels(_labels: readonly string[]) {
            const { rows } = await db.query<{ armed: boolean }>(
              `SELECT detail->'__mutating' = 'true'::jsonb AND
                      detail->'__sendStarted' = 'true'::jsonb AS armed
                 FROM operation_intents WHERE work_item_id = $1`,
              [workItemId],
            );
            callEvents.push({ owner: workItemId, intent: rows.some((row) => row.armed) });
            if (hold) {
              entered.open();
              await response.promise;
            }
          },
        } as PrSurface,
        createLeaseMutationBoundary({
          pool: db,
          workItemId,
          resourceKey: key.resourceKey,
          leaseEpoch: epoch,
          signal: new AbortController().signal,
          checkCancellation: false,
        }),
      ).setLabels(labels);

    if (plan.mode === "replay") {
      let attempts = 0;
      const operation = () =>
        publishOnce({
          client: db,
          workItemId: original,
          operationKey: "oracle-replay",
          mutationKind: "oracle-publish",
          leaseEpoch: started.leaseEpoch,
          fence: fenceForEpoch(started.leaseEpoch),
          mutate: () => Promise.resolve({ label, attempt: ++attempts }),
        });
      observe("replay", [await outcome(operation()), await outcome(operation()), attempts]);
      observe("reach", "same work retries");
      return;
    }

    const first = outcome(send(original, started.leaseEpoch, true));
    try {
      const arrival = await Promise.race([entered.promise.then(() => "entered"), first]);
      if (arrival !== "entered") {
        observe("premature outcome", arrival);
        return;
      }
      observe("reach", "transport pending at handoff");
      await expire();
      const replacement = await acquire(successor);
      observe("successor result", await outcome(send(successor, replacement.leaseEpoch)));
      if (plan.mode === "third" || plan.mode === "unrelated") {
        await release(replacement.leaseEpoch);
        const next = await acquire(third);
        const unrelated = plan.mode === "unrelated";
        observe(
          "third result",
          await outcome(
            send(third, next.leaseEpoch, false, unrelated ? [`different:${label}`] : [label]),
          ),
        );
        observe(
          "reach",
          unrelated ? "unrelated operation after resolution" : "third owner before first response",
        );
      }
    } finally {
      response.open();
      observe("original result", await first);
    }
    observe("transports", callEvents);
  });
}

export async function observeBlockingScope(
  plan: {
    readonly scenario:
      | "different work type"
      | "same type pending"
      | "retained result"
      | "non-terminal resolution"
      | "terminal resolution";
  },
  observe: Observe,
) {
  await inOracleDatabase(async (db) => {
    const { acquire } = await createFixture(db);
    const a = leaseWorkers.original;
    const started = await acquire(a);
    const foreignType = plan.scenario === "different work type" ? "description" : "review";
    const resolution =
      plan.scenario === "non-terminal resolution"
        ? "deferred"
        : plan.scenario === "terminal resolution"
          ? "terminal"
          : null;
    const callerKey = "oracle-scope";
    const foreignDetail = {
      __mutating: true,
      ...(plan.scenario === "retained result" ? { __result: null } : {}),
      ...(resolution == null ? {} : { unknownResolution: resolution }),
    };
    await db.query(
      `INSERT INTO agent_work_items
         (id,type,source,status,owner,repo,pr_number,installation_id,head_sha,resource_key)
       VALUES ($1,$2,'slash','completed','oracle','repo',1,1,'head',$3)`,
      [foreignWorkItemId, foreignType, key.resourceKey],
    );
    await db.query(
      `INSERT INTO operation_intents
         (id,work_item_id,operation_key,mutation_kind,status,detail)
       VALUES ($1,$2,$3,'oracle.foreign',$4,$5::jsonb)`,
      [
        foreignIntentId,
        foreignWorkItemId,
        resolution == null ? "foreign:op" : callerKey,
        resolution == null ? "pending" : "outcome_unknown",
        JSON.stringify(foreignDetail),
      ],
    );

    let transports = 0;
    observe("reach", plan.scenario);
    observe(
      "caller",
      await outcome(
        publishOnce({
          client: db,
          workItemId: a,
          operationKey: callerKey,
          mutationKind: "oracle-scope",
          leaseEpoch: started.leaseEpoch,
          fence: fenceForEpoch(started.leaseEpoch),
          mutate: () => {
            transports += 1;
            return Promise.resolve("sent");
          },
        }),
      ),
    );
    observe("transports", transports);
    const foreign = await db.query<{ status: string; resolution: string | null }>(
      `SELECT status, detail->>'unknownResolution' AS resolution
         FROM operation_intents WHERE work_item_id = $1`,
      [foreignWorkItemId],
    );
    observe("foreign intent", {
      status: foreign.rows[0]?.status,
      resolution: foreign.rows[0]?.resolution ?? null,
    });
  });
}

export async function observePreTransportRefusal(
  plan: {
    readonly scenario:
      | "cancel after intent armed"
      | "cancel after send armed"
      | "lease lost at confirmation";
  },
  observe: Observe,
) {
  await inOracleDatabase(async (db) => {
    const { acquire } = await createFixture(db);
    const a = leaseWorkers.original;
    const started = await acquire(a);
    const controller = new AbortController();
    const calls: string[] = [];
    let armed = false;
    let leaseChecks = 0;
    const client = {
      async query(sql: string, args?: unknown[]) {
        if (
          plan.scenario === "lease lost at confirmation" &&
          armed &&
          sql.includes("SELECT 1 AS ok")
        ) {
          leaseChecks += 1;
          if (leaseChecks === 2) await db.query("UPDATE pr_actor_leases SET expires_at = now()");
        }
        const result = await db.query(sql, args);
        const marksSendStart = (args ?? []).some(
          (arg) => typeof arg === "string" && arg.includes('"__sendStarted":true'),
        );
        if (!armed && marksSendStart) {
          armed = true;
          if (plan.scenario === "cancel after send armed") controller.abort();
        }
        return result;
      },
    } as Pool;
    const call = (
      pool: Pool,
      labels: string[],
      log: string[],
      epoch: number,
      signal: AbortSignal,
    ) =>
      withPrSurfaceMutationBoundary(
        recordingSurface(log),
        createLeaseMutationBoundary({
          pool,
          workItemId: a,
          resourceKey: key.resourceKey,
          leaseEpoch: epoch,
          signal,
          checkCancellation: false,
        }),
      ).setLabels(labels);
    const intent = async () => {
      const { rows } = await db.query<{ status: string; error_code: string | null }>(
        `SELECT status, detail->>'errorCode' AS error_code
           FROM operation_intents WHERE work_item_id = $1`,
        [a],
      );
      return { status: rows[0]?.status, errorCode: rows[0]?.error_code ?? null };
    };

    if (plan.scenario === "cancel after intent armed") {
      const armedController = new AbortController();
      const armedClient = {
        async query(sql: string, args?: unknown[]) {
          const result = await db.query(sql, args);
          const marksMutating = (args ?? []).some(
            (arg) => typeof arg === "string" && arg.includes('"__mutating":true'),
          );
          if (marksMutating) armedController.abort();
          return result;
        },
      } as Pool;
      const askCall = (pool: Pool, log: string[], signal: AbortSignal) =>
        publishOnce({
          client: pool,
          workItemId: a,
          operationKey: "oracle-armed",
          mutationKind: "oracle-ask",
          fence: unleasedFence(),
          signal,
          mutate: () => {
            log.push("reviewed");
            return Promise.resolve("sent");
          },
        });
      observe("first", await outcome(askCall(armedClient, calls, armedController.signal)));
      observe("reach", plan.scenario);
      observe("transports", calls);
      observe("intent", await intent());
      const retryCalls: string[] = [];
      observe("retry", await outcome(askCall(db, retryCalls, new AbortController().signal)));
      observe("retry transports", retryCalls);
      observe("retried intent", { status: (await intent()).status });
      return;
    }

    observe(
      "first",
      await outcome(call(client, ["reviewed"], calls, started.leaseEpoch, controller.signal)),
    );
    observe("reach", plan.scenario);
    observe("transports", calls);
    observe("intent", await intent());

    const retry = await acquire(a);
    const retryEpoch = retry.acquired ? retry.leaseEpoch : started.leaseEpoch;
    const retryCalls: string[] = [];
    observe(
      "retry",
      await outcome(call(db, ["reviewed"], retryCalls, retryEpoch, new AbortController().signal)),
    );
    observe("retry transports", retryCalls);
    observe("retried intent", { status: (await intent()).status });
  });
}

export async function observeStaleWrite(
  plan: { readonly cut: "already stale" | "between check and SQL" },
  observe: Observe,
  brokenFence = false,
) {
  await inOracleDatabase(async (db) => {
    const { acquire, expire } = await createFixture(db);
    const a = leaseWorkers.original;
    const started = await acquire(a);
    let intercepted = false;
    const client = {
      async query(sql: string, args?: unknown[]) {
        if (plan.cut === "between check and SQL" && sql.startsWith("INSERT INTO publish_records")) {
          await expire();
          intercepted = true;
        }
        return db.query(sql, args);
      },
    } as Pool;
    if (plan.cut === "already stale") await expire();
    const publish = createPublishContext(client, {
      workItemId: a,
      resourceKey: key.resourceKey,
      reviewLens: "review",
      leaseEpoch: brokenFence ? null : started.leaseEpoch,
    });
    observe(
      "record result",
      await outcome(publish.record({ step: "summary_comment", detail: { value: 1 } })),
    );
    if (plan.cut === "already stale" || intercepted) observe("reach", plan.cut);
    observe("durable record", await publish.completed("summary_comment"));
  });
}

export async function observeTerminalClose(
  plan: { readonly mode: "running" | "terminal" | "already closed"; readonly checkId: number },
  observe: Observe,
) {
  await inOracleDatabase(async (db) => {
    await createFixture(db);
    const workItemId = leaseWorkers.original;
    const resource = { owner: "oracle", repo: "repo", prNumber: 1 };
    const identity = { workItemId, resourceKey: key.resourceKey, reviewLens: "review" } as const;
    const sent: Array<{ checkRunId: number; conclusion: string }> = [];
    const prSurface = {
      ...resource,
      finishReviewCheck: async ({ checkRunId, conclusion }) => {
        sent.push({ checkRunId, conclusion });
        await Promise.resolve();
      },
    } satisfies Pick<PrSurface, "owner" | "repo" | "prNumber" | "finishReviewCheck">;
    await recordReviewCheckRun(db, {
      ...identity,
      githubId: plan.checkId,
      detail: { status: "in_progress" },
    });
    const verdict = reviewVerdict({
      ...resource,
      ...identity,
      pool: db,
      prSurface: prSurface as PrSurface,
      headSha: "head",
      summaryCommentId: null,
      leaseEpoch: null,
      commitStatusEnabled: false,
    });
    if (plan.mode === "already closed")
      await verdict.close({ kind: "published", conclusion: "success", blockingCount: 0 });
    if (plan.mode === "running") {
      await db.query("UPDATE agent_work_items SET status = 'running' WHERE id = $1", [workItemId]);
    }
    observe("reach", plan.mode);
    observe("close result", await outcome(verdict.close({ kind: "cancelled" })));
    observe("close sends", sent);
    const record = await createPublishContext(db, identity).completed("check_run");
    observe("receipt", {
      accepted: record?.ownCheckApplied === true,
      conclusion: record?.conclusion,
    });
  });
}
