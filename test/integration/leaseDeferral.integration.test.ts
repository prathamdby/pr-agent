import { randomUUID } from "node:crypto";
import { makeTestConfig } from "../helpers/config.ts";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { PgBoss, WorkOptions } from "pg-boss";
import { createStartedBoss, ensureAgentQueues, stopBoss } from "../../src/agentWork/boss.ts";
import {
  acquirePrActorLease,
  armLeaseWatchdogHop,
  PR_ACTOR_LEASE_DEFER_SECONDS,
  releasePrActorLease,
} from "../../src/agentWork/prActorLease.ts";
import {
  acquireAndClaimWorkItem,
  openLeasedExecution,
} from "../../src/agentWork/leasedExecution.ts";
import { createDurableRuntime } from "../../src/agentWork/durableJob.ts";
import { openAgentWorkWorkerResources } from "../../src/agentWork/runtime.ts";
import {
  beginWorkAttempt,
  claimWorkForExecution,
  getWorkItem,
  getWorkItemCore,
  markWorkCompleted,
} from "../../src/agentWork/workItemStateRepository.ts";
import { createFakePrSurface } from "../helpers/fakePrSurface.ts";
import { makeDurableJobMetadata } from "../helpers/executorDurableHarness.ts";
import { inTransaction } from "../../src/db/postgres.ts";
import { runMigrations } from "../../src/db/migrations.ts";
import {
  CI_PROJECTION_QUEUE,
  DEFAULT_INSTALLATION_GROUP_CONCURRENCY,
  DEFAULT_QUEUE_DELETE_AFTER_SECONDS,
  DEFAULT_QUEUE_EXPIRE_IN_SECONDS,
  DEFAULT_QUEUE_HEARTBEAT_SECONDS,
  DEFAULT_QUEUE_POLLING_INTERVAL_SECONDS,
  DEFAULT_QUEUE_RETENTION_SECONDS,
  DEFAULT_QUEUE_RETRY_DELAY_MAX_SECONDS,
  DEFAULT_QUEUE_RETRY_DELAY_SECONDS,
  DEFAULT_QUEUE_RETRY_LIMIT,
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS,
  REVIEW_QUEUE,
} from "../../src/settings/index.ts";
import { installationGroupId, type QueueConfig } from "../../src/agentWork/types.ts";
import { hasDatabase, integrationPool } from "./db.ts";

const DATABASE_URL = process.env.DATABASE_URL!;

const queueConfig: QueueConfig = makeTestConfig({
  queue: {
    retryLimit: DEFAULT_QUEUE_RETRY_LIMIT,
    retryDelaySeconds: DEFAULT_QUEUE_RETRY_DELAY_SECONDS,
    retryDelayMaxSeconds: DEFAULT_QUEUE_RETRY_DELAY_MAX_SECONDS,
    expireInSeconds: DEFAULT_QUEUE_EXPIRE_IN_SECONDS,
    heartbeatSeconds: DEFAULT_QUEUE_HEARTBEAT_SECONDS,
    pollingIntervalSeconds: DEFAULT_QUEUE_POLLING_INTERVAL_SECONDS,
    retentionSeconds: DEFAULT_QUEUE_RETENTION_SECONDS,
    deleteAfterSeconds: DEFAULT_QUEUE_DELETE_AFTER_SECONDS,
  },
  concurrency: { installationGroup: DEFAULT_INSTALLATION_GROUP_CONCURRENCY },
});

const LEASED_QUEUES = [
  "agent-work-review",
  "agent-work-description",
  "agent-work-triage",
  "agent-work-verification",
] as const;

type DeferredRow = {
  readonly id: string;
  readonly state: string;
  readonly start_after: Date;
  readonly group_id: string | null;
  readonly singleton_on: Date | null;
  readonly data: { readonly workItemId: string };
  readonly output: unknown;
  readonly priority: number;
};

type MetadataWorkOptions = WorkOptions & { includeMetadata: true };

async function deferredRows(
  pool: Pool,
  singletonKey: string,
  queue: string = REVIEW_QUEUE,
): Promise<readonly DeferredRow[]> {
  const { rows } = await pool.query<DeferredRow>(
    `SELECT id::text AS id, state::text AS state, start_after, group_id,
            singleton_on, data, output, priority
       FROM pgboss.job
      WHERE name = $1 AND singleton_key = $2
      ORDER BY created_on, id`,
    [queue, singletonKey],
  );
  return rows;
}

describe.skipIf(!hasDatabase)("lease deferral and policy cutover (integration)", () => {
  let pool: Pool;
  let boss: PgBoss;

  beforeAll(async () => {
    pool = integrationPool();
    await runMigrations(pool);
    boss = await createStartedBoss(
      makeTestConfig({ runtime: { databaseUrl: DATABASE_URL, role: "web" } }),
    );
    await ensureAgentQueues(boss, queueConfig, pool);
  });

  afterAll(async () => {
    await stopBoss(boss, DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS * 1000);
    await pool.end();
  });

  async function insertLeaseWorkItem(params: {
    readonly id: string;
    readonly resourceKey: string;
    readonly type?: "review" | "description";
    readonly status?: "queued" | "cancelled";
    readonly attemptCount?: number;
    readonly cancelRequested?: boolean;
    readonly lastError?: string | null;
    readonly ageSeconds?: number;
  }) {
    const type = params.type ?? "review";
    const lens = type === "review" ? "review" : null;
    const payload = type === "review" ? '{"mode":"review","source":"auto"}' : '{"source":"auto"}';
    await pool.query(
      `INSERT INTO agent_work_items (
         id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, priority, attempt_count,
         cancel_requested_at, last_error, payload, created_at
       ) VALUES (
         $1, $2, 'auto', $3, 'lease-it', 'r', 1, 42, 'h', $4, $5, 0, $6,
         CASE WHEN $7::boolean THEN now() ELSE NULL END, $8, $9::jsonb,
         now() - ($10::int * interval '1 second')
       )`,
      [
        params.id,
        type,
        params.status ?? "queued",
        lens,
        params.resourceKey,
        params.attemptCount ?? 0,
        params.cancelRequested ?? false,
        params.lastError ?? null,
        payload,
        params.ageSeconds ?? 0,
      ],
    );
  }

  it("wakes the next queued never-attempted waiter immediately on lease release", async () => {
    const resourceKey = `lease-it/wake-${randomUUID().slice(0, 8)}#1`;
    const holderId = randomUUID();
    const waiterId = randomUUID();
    const cfg = makeTestConfig({ runtime: { databaseUrl: DATABASE_URL, role: "worker" } });
    const workerBoss = await createStartedBoss(cfg);
    let resolveWaiter: (claimedAt: number) => void = () => undefined;
    const waiterClaimed = new Promise<number>((resolve) => {
      resolveWaiter = resolve;
    });
    try {
      await ensureAgentQueues(workerBoss, queueConfig, pool);
      await insertLeaseWorkItem({ id: holderId, resourceKey });
      await insertLeaseWorkItem({ id: waiterId, resourceKey });
      const holderCore = await getWorkItemCore(pool, holderId);
      if (holderCore == null) throw new Error("missing holder core");
      const held = await openLeasedExecution({
        cfg,
        pool,
        boss: workerBoss,
        job: makeDurableJobMetadata(holderId),
        type: "review",
        core: holderCore,
        prActorLease: { queue: REVIEW_QUEUE },
        runtime: createDurableRuntime({ transaction: inTransaction }),
      });
      if (held == null) throw new Error("expected holder lease");
      const workOptions = {
        includeMetadata: true,
        pollingIntervalSeconds: 0.5,
        notifyPollingIntervalSeconds: 0.5,
      } satisfies MetadataWorkOptions;
      await workerBoss.work<{ kind?: string; workItemId: string }, void, MetadataWorkOptions>(
        REVIEW_QUEUE,
        workOptions,
        async ([job]) => {
          if (!job || job.data.workItemId !== waiterId) return;
          const waiterCore = await getWorkItemCore(pool, waiterId);
          if (waiterCore == null) return;
          const opened = await openLeasedExecution({
            cfg,
            pool,
            boss: workerBoss,
            job,
            type: "review",
            core: waiterCore,
            prActorLease: { queue: REVIEW_QUEUE },
            runtime: createDurableRuntime({ transaction: inTransaction }),
          });
          if (opened == null) return;
          const claimedAt = performance.now();
          await opened.release();
          resolveWaiter(claimedAt);
        },
      );
      await workerBoss.send(
        REVIEW_QUEUE,
        { kind: "review", workItemId: waiterId },
        { group: { id: installationGroupId(42) } },
      );
      await vi.waitFor(
        async () => {
          const rows = await deferredRows(pool, waiterId, REVIEW_QUEUE);
          expect(rows.some((row) => row.state === "created")).toBe(true);
        },
        { timeout: 5_000, interval: 50 },
      );
      const queued = await pool.query<{ status: string; attempt_count: number }>(
        `SELECT status, attempt_count FROM agent_work_items WHERE id = $1`,
        [waiterId],
      );
      expect(queued.rows[0]).toEqual({ status: "queued", attempt_count: 0 });

      const releasedAt = performance.now();
      await held.release();
      const claimedAt = await Promise.race([
        waiterClaimed,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("waiter was not claimed within 2s")), 2_000);
        }),
      ]);
      const elapsedMs = claimedAt - releasedAt;
      expect(elapsedMs).toBeLessThan(2_000);
      const claimed = await pool.query<{ status: string; attempt_count: number }>(
        `SELECT status, attempt_count FROM agent_work_items WHERE id = $1`,
        [waiterId],
      );
      expect(claimed.rows[0]).toEqual({ status: "running", attempt_count: 0 });
      console.info("lease-wake-evidence", JSON.stringify({ elapsedMs: Math.round(elapsedMs) }));
    } finally {
      await workerBoss.offWork(REVIEW_QUEUE, { wait: false }).catch(() => undefined);
      await stopBoss(workerBoss, 5_000).catch(() => undefined);
      await pool.query(`DELETE FROM pgboss.job WHERE data->>'workItemId' = ANY($1::text[])`, [
        [holderId, waiterId],
      ]);
      await pool.query(`DELETE FROM pr_actor_leases WHERE resource_key = $1`, [resourceKey]);
      await pool.query(`DELETE FROM agent_work_items WHERE id = ANY($1::uuid[])`, [
        [holderId, waiterId],
      ]);
    }
  });

  it("release wakes only the oldest never-attempted queued waiter for the same resource and work type", async () => {
    const prefix = `lease-it/wake-filter-${randomUUID().slice(0, 8)}`;
    const resourceKey = `${prefix}#1`;
    const otherResourceKey = `${prefix}#2`;
    const holderId = randomUUID();
    const retryId = randomUUID();
    const cancelledId = randomUUID();
    const deferredId = randomUUID();
    const cancelRequestedId = randomUUID();
    const otherWorkTypeId = randomUUID();
    const otherResourceId = randomUUID();
    const freshQueuedId = randomUUID();
    const retryingDeliveryId = randomUUID();
    const waiterId = randomUUID();
    const newerWaiterId = randomUUID();
    const ids = [
      holderId,
      retryId,
      cancelledId,
      deferredId,
      cancelRequestedId,
      otherWorkTypeId,
      otherResourceId,
      freshQueuedId,
      retryingDeliveryId,
      waiterId,
      newerWaiterId,
    ];
    const cfg = makeTestConfig({ runtime: { databaseUrl: DATABASE_URL, role: "worker" } });
    try {
      await insertLeaseWorkItem({ id: holderId, resourceKey, ageSeconds: 70 });
      await insertLeaseWorkItem({ id: retryId, resourceKey, attemptCount: 1, ageSeconds: 60 });
      await insertLeaseWorkItem({
        id: cancelledId,
        resourceKey,
        status: "cancelled",
        ageSeconds: 50,
      });
      await insertLeaseWorkItem({
        id: deferredId,
        resourceKey,
        lastError: "deferred",
        ageSeconds: 40,
      });
      await insertLeaseWorkItem({
        id: cancelRequestedId,
        resourceKey,
        cancelRequested: true,
        ageSeconds: 30,
      });
      await insertLeaseWorkItem({
        id: otherWorkTypeId,
        resourceKey,
        type: "description",
        ageSeconds: 20,
      });
      await insertLeaseWorkItem({
        id: otherResourceId,
        resourceKey: otherResourceKey,
        ageSeconds: 15,
      });
      await insertLeaseWorkItem({ id: freshQueuedId, resourceKey, ageSeconds: 12 });
      await insertLeaseWorkItem({ id: retryingDeliveryId, resourceKey, ageSeconds: 11 });
      await insertLeaseWorkItem({ id: waiterId, resourceKey, ageSeconds: 10 });
      await insertLeaseWorkItem({ id: newerWaiterId, resourceKey, ageSeconds: 5 });
      for (const workItemId of [retryingDeliveryId, waiterId, newerWaiterId]) {
        await armLeaseWatchdogHop(boss, {
          queue: REVIEW_QUEUE,
          data: { workItemId },
          singletonKey: workItemId,
          groupId: installationGroupId(42),
          workItemId,
          onSendFailure: "throw",
        });
      }
      await pool.query(
        `INSERT INTO pgboss.job (id, name, state, data)
         VALUES (gen_random_uuid(), $1, 'retry'::pgboss.job_state,
                 jsonb_build_object('workItemId', $2::text))`,
        [REVIEW_QUEUE, retryingDeliveryId],
      );
      const holderCore = await getWorkItemCore(pool, holderId);
      if (holderCore == null) throw new Error("missing holder core");
      const held = await openLeasedExecution({
        cfg,
        pool,
        boss,
        job: makeDurableJobMetadata(holderId),
        type: "review",
        core: holderCore,
        prActorLease: { queue: REVIEW_QUEUE },
        runtime: createDurableRuntime({ transaction: inTransaction }),
      });
      if (held == null) throw new Error("expected holder lease");
      await held.release();
      const immediate = await pool.query<{
        name: string;
        data: { workItemId?: string; kind?: string };
        group_id: string | null;
      }>(
        `SELECT name, data, group_id
           FROM pgboss.job
          WHERE data->>'workItemId' = ANY($1::text[])
            AND state = 'created'
            AND start_after <= now() + interval '1 second'`,
        [ids],
      );
      expect(immediate.rows).toEqual([
        {
          name: REVIEW_QUEUE,
          data: { kind: "review", workItemId: waiterId },
          group_id: installationGroupId(42),
        },
      ]);
    } finally {
      await pool.query(`DELETE FROM pgboss.job WHERE data->>'workItemId' = ANY($1::text[])`, [ids]);
      await pool.query(`DELETE FROM pr_actor_leases WHERE resource_key = ANY($1::text[])`, [
        [resourceKey, otherResourceKey],
      ]);
      await pool.query(`DELETE FROM agent_work_items WHERE id = ANY($1::uuid[])`, [ids]);
    }
  });

  it("arms a future-dated throttled copy with the runner's exact send options", async () => {
    const workItemId = randomUUID();
    const before = Date.now();

    const id = await boss.send(
      REVIEW_QUEUE,
      { workItemId },
      {
        singletonKey: workItemId,
        singletonSeconds: PR_ACTOR_LEASE_DEFER_SECONDS,
        singletonNextSlot: true,
        startAfter: PR_ACTOR_LEASE_DEFER_SECONDS,
        group: { id: "installation:1" },
      },
    );

    expect(id).not.toBeNull();
    const rows = await deferredRows(pool, workItemId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe("created");
    expect(rows[0]?.group_id).toBe("installation:1");
    expect(rows[0]?.start_after.getTime()).toBeGreaterThan(
      before + (PR_ACTOR_LEASE_DEFER_SECONDS - 5) * 1000,
    );

    await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND singleton_key = $2`, [
      REVIEW_QUEUE,
      workItemId,
    ]);
  });

  it("bounds pending copies per item and re-arms after the firing copy completes", async () => {
    const key = randomUUID();
    const slotSeconds = 3;
    const sendCopy = () =>
      boss.send(
        REVIEW_QUEUE,
        { workItemId: key },
        {
          singletonKey: key,
          singletonSeconds: slotSeconds,
          singletonNextSlot: true,
          startAfter: slotSeconds,
        },
      );

    try {
      expect(await sendCopy()).not.toBeNull();
      await sendCopy();
      await sendCopy();
      expect((await deferredRows(pool, key)).length).toBeLessThanOrEqual(2);

      await pool.query(
        `UPDATE pgboss.job SET state = 'completed', completed_on = now()
          WHERE name = $1 AND singleton_key = $2`,
        [REVIEW_QUEUE, key],
      );
      let rearmed: string | null = null;
      await vi.waitFor(
        async () => {
          rearmed = await sendCopy();
          expect(rearmed).not.toBeNull();
        },
        { timeout: 10_000, interval: 250 },
      );
      const rows = await deferredRows(pool, key);
      expect(rows.some((row) => row.id === rearmed && row.state === "created")).toBe(true);
    } finally {
      await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND singleton_key = $2`, [
        REVIEW_QUEUE,
        key,
      ]);
    }
  });

  it("seeds a watchdog hop on the success path with the same throttled options", async () => {
    const workItemId = randomUUID();
    const before = Date.now();
    try {
      const { liveHop } = await armLeaseWatchdogHop(boss, {
        queue: REVIEW_QUEUE,
        data: { workItemId },
        singletonKey: workItemId,
        groupId: "installation:1",
        workItemId,
        onSendFailure: "warn-and-proceed",
      });
      expect(liveHop).toBe(true);
      const rows = await deferredRows(pool, workItemId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.state).toBe("created");
      expect(rows[0]?.start_after.getTime()).toBeGreaterThan(
        before + (PR_ACTOR_LEASE_DEFER_SECONDS - 5) * 1000,
      );
    } finally {
      await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND singleton_key = $2`, [
        REVIEW_QUEUE,
        workItemId,
      ]);
    }
  });

  it.each(
    LEASED_QUEUES.flatMap((queue) =>
      (["completed", "failed"] as const).flatMap((state) =>
        (["throw", "warn-and-proceed"] as const).map((onSendFailure) => ({
          queue,
          state,
          onSendFailure,
        })),
      ),
    ),
  )("re-arms past retained $state slots on $queue ($onSendFailure)", async (params) => {
    const workItemId = randomUUID();
    const foreignKey = randomUUID();
    const deferSeconds = 3600;
    const options = {
      singletonKey: workItemId,
      singletonSeconds: deferSeconds,
      singletonNextSlot: true,
      startAfter: deferSeconds,
      priority: 7,
      group: { id: "installation:651" },
    };
    try {
      await pool.query(
        `INSERT INTO pgboss.job (id, name, state, singleton_key, singleton_on, data, output,
                                completed_on)
         SELECT gen_random_uuid(), $1, $2::pgboss.job_state, $3,
                'epoch'::timestamp + interval '1 second'
                  * (3600 * floor(date_part('epoch', now()) / 3600) + slot_offset * 3600),
                jsonb_build_object('workItemId', $3::text), '{"retained":true}'::jsonb, now()
           FROM unnest(ARRAY[0, 1, 2, -10, 10]) AS offsets(slot_offset)`,
        [params.queue, params.state, workItemId],
      );
      await pool.query(
        `INSERT INTO pgboss.job (id, name, state, singleton_key, singleton_on, data)
         SELECT gen_random_uuid(), name, 'completed', key, 'epoch'::timestamp
                  + interval '1 second' * (3600 * floor(date_part('epoch', now()) / 3600)),
                jsonb_build_object('workItemId', key)
           FROM (VALUES ($1::text, $2::text), ('agent-work-ask', $3::text)) AS other(name, key)`,
        [params.queue, foreignKey, workItemId],
      );
      const before = await deferredRows(pool, workItemId, params.queue);
      const unrelated = await pool.query(
        `SELECT name, id, singleton_on, state, data, output FROM pgboss.job
          WHERE singleton_key = ANY($1::text[])
            AND (singleton_key = $2 OR name = 'agent-work-ask'
                 OR singleton_on < now() - interval '2 hours'
                 OR singleton_on > now() + interval '3 hours')
          ORDER BY name, id`,
        [[workItemId, foreignKey], foreignKey],
      );
      expect(await boss.send(params.queue, { workItemId }, options)).toBeNull();
      await expect(
        armLeaseWatchdogHop(boss, {
          ...params,
          data: { workItemId },
          singletonKey: workItemId,
          workItemId,
          deferSeconds,
          priority: 7,
          groupId: "installation:651",
        }),
      ).resolves.toEqual({ liveHop: true });
      const after = await deferredRows(pool, workItemId, params.queue);
      const hop = after.find((row) => row.state === "created");
      expect(hop).toMatchObject({
        data: { workItemId },
        group_id: "installation:651",
        priority: 7,
      });
      expect(hop?.start_after.getTime()).toBeGreaterThan(Date.now());
      for (const retained of before) {
        expect(after.find((row) => row.id === retained.id)).toMatchObject({
          state: retained.state,
          data: retained.data,
          output: retained.output,
        });
      }
      const preserved = await pool.query(
        `SELECT name, id, singleton_on, state, data, output FROM pgboss.job
          WHERE id = ANY($1::uuid[]) ORDER BY name, id`,
        [unrelated.rows.map((row: { id: string }) => row.id)],
      );
      expect(preserved.rows).toEqual(unrelated.rows);
    } finally {
      await pool.query(`DELETE FROM pgboss.job WHERE singleton_key = ANY($1::text[])`, [
        [workItemId, foreignKey],
      ]);
    }
  });

  it.each(
    LEASED_QUEUES.flatMap((queue) =>
      (["completed", "failed"] as const).flatMap((state) =>
        (["throw", "warn-and-proceed"] as const).map((onSendFailure) => ({
          queue,
          state,
          onSendFailure,
        })),
      ),
    ),
  )(
    "re-arms while the firing delivery is active on $queue ($state, $onSendFailure)",
    async (params) => {
      const workItemId = randomUUID();
      const firingId = randomUUID();
      try {
        await pool.query(
          `INSERT INTO pgboss.job (id, name, state, singleton_key, singleton_on, data, output)
         SELECT CASE WHEN slot_offset = 0 THEN $4::uuid ELSE gen_random_uuid() END,
                $1, CASE WHEN slot_offset = 0 THEN 'active'::pgboss.job_state
                         ELSE $2::pgboss.job_state END, $3,
                'epoch'::timestamp + interval '1 second'
                  * (3600 * floor(date_part('epoch', now()) / 3600) + slot_offset * 3600),
                jsonb_build_object('workItemId', $3::text), '{"retained":true}'::jsonb
           FROM unnest(ARRAY[0, 1, 2, -10, 10]) AS offsets(slot_offset)`,
          [params.queue, params.state, workItemId, firingId],
        );
        const before = await deferredRows(pool, workItemId, params.queue);
        expect(
          await boss.send(
            params.queue,
            { workItemId },
            {
              singletonKey: workItemId,
              singletonSeconds: 3600,
              singletonNextSlot: true,
              startAfter: 3600,
            },
          ),
        ).toBeNull();
        await expect(
          armLeaseWatchdogHop(boss, {
            ...params,
            data: { workItemId },
            singletonKey: workItemId,
            workItemId,
            groupId: installationGroupId(651),
            priority: 7,
            deferSeconds: 3600,
          }),
        ).resolves.toEqual({ liveHop: true });
        const after = await deferredRows(pool, workItemId, params.queue);
        expect(after.find((row) => row.id === firingId)).toEqual(
          before.find((row) => row.id === firingId),
        );
        expect(after.find((row) => row.state === "created")).toMatchObject({
          data: { workItemId },
          group_id: installationGroupId(651),
          priority: 7,
        });
        expect(
          after
            .filter((row) => row.state === "created")
            .every((row) => row.start_after > new Date()),
        ).toBe(true);
        await boss.complete(params.queue, firingId);
        expect(
          (await deferredRows(pool, workItemId, params.queue)).some(
            (row) => row.state === "created",
          ),
        ).toBe(true);
        for (const row of before.filter((row) => row.id !== firingId)) {
          expect(after.find((retained) => retained.id === row.id)).toMatchObject({
            state: row.state,
            data: row.data,
            output: row.output,
          });
        }
      } finally {
        await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND singleton_key = $2`, [
          params.queue,
          workItemId,
        ]);
      }
    },
  );

  it.each(["created", "retry"] as const)(
    "keeps existing %s watchdogs singleton-suppressed with terminal history",
    async (state) => {
      const workItemId = randomUUID();
      try {
        await pool.query(
          `INSERT INTO pgboss.job (id, name, state, singleton_key, singleton_on, data)
           SELECT gen_random_uuid(), $1, $2::pgboss.job_state, $3,
                  'epoch'::timestamp + interval '1 second'
                    * (3600 * floor(date_part('epoch', now()) / 3600) + slot_offset * 3600),
                  jsonb_build_object('workItemId', $3::text)
             FROM unnest(ARRAY[0, 1, 2]) AS offsets(slot_offset)`,
          [REVIEW_QUEUE, state, workItemId],
        );
        await pool.query(
          `INSERT INTO pgboss.job (id, name, state, singleton_key, data)
           VALUES (gen_random_uuid(), $1, 'completed', $2,
                   jsonb_build_object('workItemId', $2::text))`,
          [REVIEW_QUEUE, workItemId],
        );
        const before = await deferredRows(pool, workItemId);
        await expect(
          armLeaseWatchdogHop(boss, {
            queue: REVIEW_QUEUE,
            data: { workItemId },
            singletonKey: workItemId,
            workItemId,
            groupId: "installation:651",
            deferSeconds: 3600,
            onSendFailure: "throw",
          }),
        ).resolves.toEqual({ liveHop: true });
        expect(await deferredRows(pool, workItemId)).toEqual(before);
      } finally {
        await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND singleton_key = $2`, [
          REVIEW_QUEUE,
          workItemId,
        ]);
      }
    },
  );

  it.each(["throw", "warn-and-proceed"] as const)(
    "does not count active deliveries alone as a future hop (%s)",
    async (onSendFailure) => {
      const workItemId = randomUUID();
      try {
        await pool.query(
          `INSERT INTO pgboss.job (id, name, state, singleton_key, singleton_on, data)
           SELECT gen_random_uuid(), $1, 'active', $2,
                  'epoch'::timestamp + interval '1 second'
                    * (3600 * floor(date_part('epoch', now()) / 3600) + slot_offset * 3600),
                  jsonb_build_object('workItemId', $2::text)
             FROM unnest(ARRAY[0, 1, 2]) AS offsets(slot_offset)`,
          [REVIEW_QUEUE, workItemId],
        );
        const before = await deferredRows(pool, workItemId);
        const result = armLeaseWatchdogHop(boss, {
          queue: REVIEW_QUEUE,
          data: { workItemId },
          singletonKey: workItemId,
          workItemId,
          groupId: installationGroupId(651),
          deferSeconds: 3600,
          onSendFailure,
        });
        if (onSendFailure === "throw") {
          await expect(result).rejects.toMatchObject({
            code: "agent_work.lease_watchdog_arm_failed",
          });
        } else {
          await expect(result).resolves.toEqual({ liveHop: false });
        }
        expect(await deferredRows(pool, workItemId)).toEqual(before);
      } finally {
        await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND singleton_key = $2`, [
          REVIEW_QUEUE,
          workItemId,
        ]);
      }
    },
  );

  it("retains a successor and the two-slot bound when active-delivery recovery calls race", async () => {
    const workItemId = randomUUID();
    try {
      await pool.query(
        `INSERT INTO pgboss.job (id, name, state, singleton_key, singleton_on, data)
         SELECT gen_random_uuid(), $1,
                CASE WHEN slot_offset = 0 THEN 'active'::pgboss.job_state
                     ELSE 'completed'::pgboss.job_state END, $2,
                'epoch'::timestamp + interval '1 second'
                  * (3600 * floor(date_part('epoch', now()) / 3600) + slot_offset * 3600),
                jsonb_build_object('workItemId', $2::text)
           FROM unnest(ARRAY[0, 1, 2]) AS offsets(slot_offset)`,
        [REVIEW_QUEUE, workItemId],
      );
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () =>
          armLeaseWatchdogHop(boss, {
            queue: REVIEW_QUEUE,
            data: { workItemId },
            singletonKey: workItemId,
            workItemId,
            groupId: "installation:651",
            deferSeconds: 3600,
            onSendFailure: "throw",
          }),
        ),
      );
      expect(outcomes.every((outcome) => outcome.liveHop)).toBe(true);
      const live = (await deferredRows(pool, workItemId)).filter((row) => row.state === "created");
      expect(live.length).toBeGreaterThan(0);
      expect(live.length).toBeLessThanOrEqual(2);
      expect(live.every((row) => row.data.workItemId === workItemId)).toBe(true);
      expect(live.every((row) => row.group_id === "installation:651")).toBe(true);
      const firing = (await deferredRows(pool, workItemId)).find((row) => row.state === "active");
      if (firing == null) throw new Error("missing firing delivery");
      await boss.complete(REVIEW_QUEUE, firing.id);
      expect((await deferredRows(pool, workItemId)).some((row) => row.state === "created")).toBe(
        true,
      );
    } finally {
      await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND singleton_key = $2`, [
        REVIEW_QUEUE,
        workItemId,
      ]);
    }
  });

  it.each(
    (["cleanup", "resend-null", "resend-error", "recheck"] as const).flatMap((fault) =>
      (["throw", "warn-and-proceed"] as const).map((onSendFailure) => ({ fault, onSendFailure })),
    ),
  )("recovers after a terminal-slot $fault fault ($onSendFailure)", async (params) => {
    const workItemId = randomUUID();
    const fault = new Error("watchdog recovery storage fault");
    const db = boss.getDb();
    const executeSql = db.executeSql.bind(db);
    try {
      await pool.query(
        `INSERT INTO pgboss.job (id, name, state, singleton_key, singleton_on, data, output)
         SELECT gen_random_uuid(), $1,
                CASE WHEN slot_offset = 0 THEN 'active'::pgboss.job_state
                     ELSE 'completed'::pgboss.job_state END, $2,
                'epoch'::timestamp + interval '1 second'
                  * (3600 * floor(date_part('epoch', now()) / 3600) + slot_offset * 3600),
                jsonb_build_object('workItemId', $2::text), '{"retained":true}'::jsonb
           FROM unnest(ARRAY[0, 1, 2]) AS offsets(slot_offset)`,
        [REVIEW_QUEUE, workItemId],
      );
      const before = await deferredRows(pool, workItemId);
      let reads = 0;
      let cleaned = false;
      vi.spyOn(db, "executeSql").mockImplementation(async (text, values) => {
        if (text.includes("SET singleton_on = NULL")) {
          if (params.fault === "cleanup") throw fault;
          const result = await executeSql(text, values);
          cleaned = true;
          return result;
        }
        if (cleaned && text.includes("INSERT INTO") && text.includes("singleton_on")) {
          if (params.fault === "resend-error") throw fault;
          return { rows: [] };
        }
        if (text.includes('singleton_on as "singletonOn"') && text.includes("SELECT")) {
          reads += 1;
          if (params.fault === "recheck" && reads === 2) throw fault;
        }
        return executeSql(text, values);
      });
      const result = armLeaseWatchdogHop(boss, {
        queue: REVIEW_QUEUE,
        data: { workItemId },
        singletonKey: workItemId,
        workItemId,
        groupId: "installation:651",
        deferSeconds: 3600,
        onSendFailure: params.onSendFailure,
      });
      if (params.fault === "resend-null") {
        if (params.onSendFailure === "throw") {
          await expect(result).rejects.toMatchObject({
            code: "agent_work.lease_watchdog_arm_failed",
          });
        } else {
          await expect(result).resolves.toEqual({ liveHop: false });
        }
      } else {
        await expect(result).rejects.toBe(fault);
      }
      vi.restoreAllMocks();
      const retained = await deferredRows(pool, workItemId);
      expect(retained.map(({ id, state, data, output }) => ({ id, state, data, output }))).toEqual(
        before.map(({ id, state, data, output }) => ({ id, state, data, output })),
      );
      await expect(
        armLeaseWatchdogHop(boss, {
          queue: REVIEW_QUEUE,
          data: { workItemId },
          singletonKey: workItemId,
          workItemId,
          groupId: "installation:651",
          deferSeconds: 3600,
          onSendFailure: "throw",
        }),
      ).resolves.toEqual({ liveHop: true });
      expect((await deferredRows(pool, workItemId)).some((row) => row.state === "created")).toBe(
        true,
      );
    } finally {
      vi.restoreAllMocks();
      await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND singleton_key = $2`, [
        REVIEW_QUEUE,
        workItemId,
      ]);
    }
  });

  it("#657 keeps blocked work budget-neutral while its firing delivery is active and claims its successor", async () => {
    const resourceKey = `lease-it/watchdog-${randomUUID().slice(0, 8)}#1`;
    const workItemId = randomUUID();
    const holderId = randomUUID();
    try {
      await pool.query(
        `INSERT INTO agent_work_items (
           id, type, source, status, owner, repo, pr_number, installation_id,
           head_sha, review_lens, resource_key, payload
         ) VALUES (
           $1, 'review', 'auto', 'queued', 'lease-it', 'r', 1, 651, 'h', 'review', $2,
           '{"mode":"review","source":"auto"}'::jsonb
         )`,
        [workItemId, resourceKey],
      );
      await acquirePrActorLease(pool, {
        resourceKey,
        workType: "review",
        workItemId: holderId,
        holderId: "watchdog-it-dead-holder",
        ttlSeconds: 900,
      });
      await pool.query(
        `INSERT INTO pgboss.job (id, name, state, singleton_key, singleton_on, data)
         SELECT gen_random_uuid(), $1,
                CASE WHEN slot_offset = 0 THEN 'active'::pgboss.job_state
                     ELSE 'completed'::pgboss.job_state END, $2,
                'epoch'::timestamp + interval '1 second'
                  * (15 * floor(date_part('epoch', now()) / 15) + slot_offset * 15),
                jsonb_build_object('workItemId', $2::text)
           FROM generate_series(0, 6) AS offsets(slot_offset)`,
        [REVIEW_QUEUE, workItemId],
      );
      const { getWorkItemCore } = await import("../../src/agentWork/workItemStateRepository.ts");
      const core = await getWorkItemCore(pool, workItemId);
      if (core == null || core.type !== "review") throw new Error("missing review core");
      await expect(
        acquireAndClaimWorkItem({
          pool,
          boss,
          queue: REVIEW_QUEUE,
          leaseKey: { resourceKey, workType: "review" },
          core,
          ttlSeconds: 900,
          seededLiveHop: false,
        }),
      ).resolves.toMatchObject({ acquired: false, heldByWorkItemId: holderId });
      const queued = await pool.query(
        `SELECT status, attempt_count FROM agent_work_items WHERE id = $1`,
        [workItemId],
      );
      expect(queued.rows[0]?.status).toBe("queued");
      expect(queued.rows[0]?.attempt_count).toBe(0);
      const hop = (await deferredRows(pool, workItemId)).find((row) => row.state === "created");
      expect(hop?.group_id).toBe(installationGroupId(651));
      expect(hop?.data).toEqual({ workItemId });
      const firing = (await deferredRows(pool, workItemId)).find((row) => row.state === "active");
      if (firing == null) throw new Error("missing firing delivery");
      await boss.complete(REVIEW_QUEUE, firing.id);
      await pool.query(
        `UPDATE pr_actor_leases SET expires_at = now() - interval '1 second'
          WHERE resource_key = $1 AND work_type = 'review'`,
        [resourceKey],
      );
      await pool.query(
        `UPDATE pgboss.job SET state = 'active', started_on = now() WHERE name = $1 AND id = $2`,
        [REVIEW_QUEUE, hop?.id],
      );
      const successor = await acquireAndClaimWorkItem({
        pool,
        boss,
        queue: REVIEW_QUEUE,
        leaseKey: { resourceKey, workType: "review" },
        core,
        ttlSeconds: 900,
        seededLiveHop: true,
      });
      expect(successor).toMatchObject({ acquired: true });
      const claimed = await pool.query(
        `SELECT status, attempt_count FROM agent_work_items WHERE id = $1`,
        [workItemId],
      );
      expect(claimed.rows[0]?.status).toBe("running");
      expect(claimed.rows[0]?.attempt_count).toBe(0);
      if (!successor?.acquired) throw new Error("missing successor lease");
      const admitted = await beginWorkAttempt(
        pool,
        workItemId,
        successor.leaseEpoch,
        queueConfig.queue.retryLimit + 1,
      );
      expect(admitted.kind).toBe("started");
      const fake = createFakePrSurface({ owner: "lease-it", repo: "r", prNumber: 1 });
      if (admitted.kind === "started") await fake.surface.setLabels(["synthetic-recovery-success"]);
      expect(fake.controls.events).toContainEqual({
        kind: "setLabels",
        labels: ["synthetic-recovery-success"],
      });
      expect(await markWorkCompleted(pool, workItemId, successor.leaseEpoch)).toBe(true);
      expect(await getWorkItem(pool, workItemId)).toMatchObject({
        status: "completed",
        attemptCount: 1,
      });
      console.info(
        "budget-survival-evidence",
        JSON.stringify({
          scenario: "watchdog_successor",
          substantiveInvocations: 1,
          publications: 1,
          status: "completed",
        }),
      );
    } finally {
      await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND singleton_key = $2`, [
        REVIEW_QUEUE,
        workItemId,
      ]);
      await pool.query(`DELETE FROM pr_actor_leases WHERE resource_key = $1`, [resourceKey]);
      await pool.query(`DELETE FROM agent_work_items WHERE id = $1`, [workItemId]);
    }
  });

  it("rolls back a pre-commit crash to queued-with-free-lease so a successor acquires instantly", async () => {
    const resourceKey = `lease-it/deferral-${randomUUID().slice(0, 8)}#1`;
    const first = randomUUID();
    const second = randomUUID();
    await pool.query(
      `INSERT INTO agent_work_items (
         id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, payload
       )
       VALUES (
         $1, 'review', 'auto', 'queued', 'lease-it', 'r', 1, 1, 'h', 'review', $2,
         '{"mode":"review","source":"auto"}'::jsonb
       )`,
      [first, resourceKey],
    );
    try {
      const coreRow = await pool.query(`SELECT id FROM agent_work_items WHERE id = $1`, [first]);
      expect(coreRow.rowCount).toBe(1);
      const { getWorkItemCore } = await import("../../src/agentWork/workItemStateRepository.ts");
      const core = await getWorkItemCore(pool, first);
      if (core == null || core.type !== "review") throw new Error("missing review core");
      await expect(
        acquireAndClaimWorkItem({
          pool,
          boss,
          queue: REVIEW_QUEUE,
          leaseKey: { resourceKey, workType: "review" },
          core,
          ttlSeconds: 900,
          seededLiveHop: true,
          transact: async (fn) =>
            inTransaction(pool, async (client) => {
              await fn(client);
              throw new Error("fault between acquire and claim");
            }),
        }),
      ).rejects.toThrow("fault between acquire and claim");
      const successor = await acquirePrActorLease(pool, {
        resourceKey,
        workType: "review",
        workItemId: second,
        holderId: "deferral-it-successor",
        ttlSeconds: 900,
      });
      expect(successor).toEqual({ acquired: true, leaseEpoch: 1 });
      const { rows } = await pool.query<{ status: string }>(
        `SELECT status FROM agent_work_items WHERE id = $1`,
        [first],
      );
      expect(rows[0]?.status).toBe("queued");
    } finally {
      await pool.query(`DELETE FROM agent_work_items WHERE id = $1`, [first]);
      await pool.query(`DELETE FROM pr_actor_leases WHERE resource_key = $1`, [resourceKey]);
    }
  });

  it("commits acquire-and-claim atomically and frees the epoch on release", async () => {
    const resourceKey = `lease-it/atomic-${randomUUID().slice(0, 8)}#1`;
    const id = randomUUID();
    await pool.query(
      `INSERT INTO agent_work_items (
         id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, payload
       )
       VALUES (
         $1, 'review', 'auto', 'queued', 'lease-it', 'r', 1, 1, 'h', 'review', $2,
         '{"mode":"review","source":"auto"}'::jsonb
       )`,
      [id, resourceKey],
    );
    try {
      const committed = await inTransaction(pool, async (client) => {
        const acquisition = await acquirePrActorLease(client, {
          resourceKey,
          workType: "review",
          workItemId: id,
          holderId: "deferral-it-holder",
          ttlSeconds: 900,
        });
        if (!acquisition.acquired || acquisition.leaseEpoch !== 1) return null;
        const claimed = await claimWorkForExecution(client, id);
        if (!claimed) return null;
        return { acquisition, claimed };
      });
      expect(committed?.acquisition).toEqual({ acquired: true, leaseEpoch: 1 });
      expect(committed?.claimed.attemptCount).toBe(0);
      const { rows } = await pool.query<{ status: string }>(
        `SELECT status FROM agent_work_items WHERE id = $1`,
        [id],
      );
      expect(rows[0]?.status).toBe("running");
      await releasePrActorLease(pool, { resourceKey, workType: "review", leaseEpoch: 1 });
      const freed = await pool.query<{ work_item_id: string | null }>(
        `SELECT work_item_id FROM pr_actor_leases WHERE resource_key = $1 AND work_type = 'review'`,
        [resourceKey],
      );
      expect(freed.rows[0]?.work_item_id).toBeNull();
    } finally {
      await pool.query(`DELETE FROM agent_work_items WHERE id = $1`, [id]);
      await pool.query(`DELETE FROM pr_actor_leases WHERE resource_key = $1`, [resourceKey]);
    }
  });

  it("rolls back a claim throw after acquire inside a real transaction", async () => {
    const resourceKey = `lease-it/claim-throw-${randomUUID().slice(0, 8)}#1`;
    const id = randomUUID();
    const successorId = randomUUID();
    await pool.query(
      `INSERT INTO agent_work_items (
         id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, payload
       )
       VALUES (
         $1, 'review', 'auto', 'queued', 'lease-it', 'r', 1, 1, 'h', 'review', $2,
         '{"mode":"review","source":"auto"}'::jsonb
       )`,
      [id, resourceKey],
    );
    try {
      const { getWorkItemCore } = await import("../../src/agentWork/workItemStateRepository.ts");
      const core = await getWorkItemCore(pool, id);
      if (core == null || core.type !== "review") throw new Error("missing review core");
      await expect(
        acquireAndClaimWorkItem({
          pool,
          boss,
          queue: REVIEW_QUEUE,
          leaseKey: { resourceKey, workType: "review" },
          core,
          ttlSeconds: 900,
          seededLiveHop: true,
          transact: async (_fn) =>
            inTransaction(pool, async (client) => {
              const acquisition = await acquirePrActorLease(client, {
                resourceKey,
                workType: "review",
                workItemId: id,
                holderId: "deferral-it-holder",
                ttlSeconds: 900,
              });
              expect(acquisition.acquired).toBe(true);
              throw new Error("claim fault after acquire");
            }),
        }),
      ).rejects.toThrow("claim fault after acquire");
      const successor = await acquirePrActorLease(pool, {
        resourceKey,
        workType: "review",
        workItemId: successorId,
        holderId: "deferral-it-successor",
        ttlSeconds: 900,
      });
      expect(successor).toEqual({ acquired: true, leaseEpoch: 1 });
      const { rows } = await pool.query<{ status: string }>(
        `SELECT status FROM agent_work_items WHERE id = $1`,
        [id],
      );
      expect(rows[0]?.status).toBe("queued");
    } finally {
      await pool.query(`DELETE FROM agent_work_items WHERE id = $1`, [id]);
      await pool.query(`DELETE FROM pr_actor_leases WHERE resource_key = $1`, [resourceKey]);
    }
  });

  it("retries once on deadlock and takes the claim-null release path", async () => {
    const resourceKey = `lease-it/deadlock-${randomUUID().slice(0, 8)}#1`;
    const id = randomUUID();
    await pool.query(
      `INSERT INTO agent_work_items (
         id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, payload
       )
       VALUES (
         $1, 'review', 'auto', 'cancelled', 'lease-it', 'r', 1, 1, 'h', 'review', $2,
         '{"mode":"review","source":"auto"}'::jsonb
       )`,
      [id, resourceKey],
    );
    try {
      const { getWorkItemCore: getCore } =
        await import("../../src/agentWork/workItemStateRepository.ts");
      const core = await getCore(pool, id);
      if (core == null || core.type !== "review") throw new Error("missing review core");
      let attempts = 0;
      const result = await acquireAndClaimWorkItem({
        pool,
        boss,
        queue: REVIEW_QUEUE,
        leaseKey: { resourceKey, workType: "review" },
        core,
        ttlSeconds: 900,
        seededLiveHop: true,
        transact: (fn) =>
          inTransaction(pool, async (client) => {
            attempts += 1;
            if (attempts === 1) {
              await acquirePrActorLease(client, {
                resourceKey,
                workType: "review",
                workItemId: id,
                holderId: "deferral-it-holder",
                ttlSeconds: 900,
              });
              throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
            }
            return fn(client);
          }),
      });
      expect(result).toBeNull();
      expect(attempts).toBe(2);
      const freed = await pool.query<{ work_item_id: string | null }>(
        `SELECT work_item_id FROM pr_actor_leases WHERE resource_key = $1 AND work_type = 'review'`,
        [resourceKey],
      );
      expect(freed.rows[0]?.work_item_id).toBeNull();
    } finally {
      await pool.query(`DELETE FROM agent_work_items WHERE id = $1`, [id]);
      await pool.query(`DELETE FROM pr_actor_leases WHERE resource_key = $1`, [resourceKey]);
    }
  });

  it("drains delayed, retried, and backlogged jobs with the worker notify backstop pinned", async () => {
    const workerBoss = await createStartedBoss(
      makeTestConfig({ runtime: { databaseUrl: DATABASE_URL, role: "worker" } }),
    );
    const caseId = randomUUID();
    const handled: string[] = [];
    try {
      await ensureAgentQueues(workerBoss, queueConfig, pool);
      await workerBoss.work<{ caseId: string; kind: string }>(
        REVIEW_QUEUE,
        {
          localConcurrency: 1,
          pollingIntervalSeconds: queueConfig.queue.pollingIntervalSeconds,
          notifyPollingIntervalSeconds: queueConfig.queue.pollingIntervalSeconds,
        },
        async ([job]) => {
          if (!job) return;
          handled.push(job.data.kind);
          if (job.data.kind === "backlog") {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          if (
            job.data.kind === "retry" &&
            handled.filter((kind) => kind === "retry").length === 1
          ) {
            throw new Error("synthetic retry");
          }
        },
      );

      await workerBoss.send(REVIEW_QUEUE, { caseId, kind: "delayed" }, { startAfter: 1 });
      await vi.waitFor(() => expect(handled).toContain("delayed"), {
        timeout: 5_000,
        interval: 50,
      });

      await workerBoss.send(
        REVIEW_QUEUE,
        { caseId, kind: "retry" },
        { retryLimit: 1, retryDelay: 1, retryBackoff: false },
      );
      await vi.waitFor(() => expect(handled.filter((kind) => kind === "retry")).toHaveLength(2), {
        timeout: 5_000,
        interval: 50,
      });

      for (let index = 0; index < 4; index += 1) {
        await workerBoss.send(REVIEW_QUEUE, { caseId, kind: "backlog", index });
      }
      await vi.waitFor(() => expect(handled.filter((kind) => kind === "backlog")).toHaveLength(4), {
        timeout: 5_000,
        interval: 50,
      });
    } finally {
      await workerBoss.offWork(REVIEW_QUEUE, { wait: false }).catch(() => undefined);
      await stopBoss(workerBoss, 5_000).catch(() => undefined);
      await pool.query(`DELETE FROM pgboss.job WHERE name = $1 AND data->>'caseId' = $2`, [
        REVIEW_QUEUE,
        caseId,
      ]);
    }
  });

  it("lets a handler enqueue follow-up work after the shutdown drain expires", async () => {
    const caseId = randomUUID();
    const resources = await openAgentWorkWorkerResources(
      makeTestConfig({
        runtime: { databaseUrl: DATABASE_URL, role: "worker" },
        queue: { ...queueConfig.queue, shutdownDrainTimeoutSeconds: 1 },
      }),
      { settleTimeoutMs: 5_000 },
    );
    let started: () => void = () => undefined;
    const handlerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let followUp: Promise<string | null> | undefined;
    const bossErrors: string[] = [];
    resources.boss.on("error", (error) => bossErrors.push(error.message));
    try {
      await resources.boss.work(CI_PROJECTION_QUEUE, { pollingIntervalSeconds: 0.5 }, async () =>
        resources.executions.track(async () => {
          const stopped = new Promise<void>((resolve) => {
            resources.boss.once("stopped", () => resolve());
          });
          started();
          await stopped;
          followUp = resources.boss.send(CI_PROJECTION_QUEUE, { caseId, kind: "follow-up" });
          await followUp.catch(() => undefined);
        }),
      );
      await resources.boss.send(CI_PROJECTION_QUEUE, { caseId, kind: "first" });
      await handlerStarted;
      await resources.close();

      expect(bossErrors).toEqual([]);
      await expect(followUp).resolves.toEqual(expect.any(String));
      const { rows } = await pool.query<{ state: string }>(
        `SELECT state::text AS state FROM pgboss.job
          WHERE name = $1 AND data->>'caseId' = $2 AND data->>'kind' = 'follow-up'`,
        [CI_PROJECTION_QUEUE, caseId],
      );
      expect(rows).toEqual([{ state: "created" }]);
      await expect(resources.boss.send(CI_PROJECTION_QUEUE, { caseId })).rejects.toThrow(
        "not opened",
      );
    } finally {
      await pool.query(`DELETE FROM pgboss.job WHERE data->>'caseId' = $1`, [caseId]);
    }
  });

  it("does not repeat the drain wait when a handler outlives shutdown", async () => {
    const caseId = randomUUID();
    const drainSeconds = 3;
    const resources = await openAgentWorkWorkerResources(
      makeTestConfig({
        runtime: { databaseUrl: DATABASE_URL, role: "worker" },
        queue: { ...queueConfig.queue, shutdownDrainTimeoutSeconds: drainSeconds },
      }),
      { settleTimeoutMs: 100 },
    );
    resources.boss.on("error", () => undefined);
    let started: () => void = () => undefined;
    const handlerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await resources.boss.work(CI_PROJECTION_QUEUE, { pollingIntervalSeconds: 0.5 }, async () =>
        resources.executions.track(async () => {
          started();
          await released;
        }),
      );
      await resources.boss.send(CI_PROJECTION_QUEUE, { caseId });
      await handlerStarted;

      const closingAt = performance.now();
      await resources.close();
      const closeSeconds = (performance.now() - closingAt) / 1_000;

      expect(closeSeconds).toBeGreaterThanOrEqual(drainSeconds - 0.1);
      expect(closeSeconds).toBeLessThan(drainSeconds + 2);
    } finally {
      release();
      await pool.query(`DELETE FROM pgboss.job WHERE data->>'caseId' = $1`, [caseId]);
    }
  });

  it("flips pre-existing key_strict_fifo queue policies when migration 023 replays", async () => {
    const { rows: regclass } = await pool.query<{ reg: string | null }>(
      `SELECT to_regclass('pgboss.queue')::text AS reg`,
    );
    const pgbossExisted = regclass[0]?.reg != null;
    if (!pgbossExisted) {
      await pool.query(`CREATE SCHEMA pgboss`);
      await pool.query(`CREATE TABLE pgboss.queue (name text PRIMARY KEY, policy text NOT NULL)`);
      for (const name of LEASED_QUEUES) {
        await pool.query(`INSERT INTO pgboss.queue (name, policy) VALUES ($1, 'key_strict_fifo')`, [
          name,
        ]);
      }
    }

    const { rows: before } = await pool.query<{ name: string; policy: string }>(
      `SELECT name, policy FROM pgboss.queue WHERE name = ANY($1)`,
      [LEASED_QUEUES],
    );
    const restore = new Map(before.map((row) => [row.name, row.policy]));

    try {
      await pool.query(`UPDATE pgboss.queue SET policy = 'key_strict_fifo' WHERE name = ANY($1)`, [
        LEASED_QUEUES,
      ]);

      const sql = await readFile(
        path.join(process.cwd(), "migrations", "023_pr_actor_leases.sql"),
        "utf8",
      );
      await pool.query(sql);

      const { rows: after } = await pool.query<{ name: string; policy: string }>(
        `SELECT name, policy FROM pgboss.queue WHERE name = ANY($1) ORDER BY name`,
        [LEASED_QUEUES],
      );
      expect(after.map((row) => row.policy)).toEqual([
        "standard",
        "standard",
        "standard",
        "standard",
      ]);
    } finally {
      if (pgbossExisted) {
        for (const [name, policy] of restore) {
          await pool.query(`UPDATE pgboss.queue SET policy = $2 WHERE name = $1`, [name, policy]);
        }
      } else {
        await pool.query(`DROP SCHEMA pgboss CASCADE`);
      }
    }
  });
});
