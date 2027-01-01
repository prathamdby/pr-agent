import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { makeTestConfig } from "../helpers/config.ts";
import type { Pool } from "pg";
import type { PgBoss } from "pg-boss";
import { createStartedBoss, ensureAgentQueues, stopBoss } from "../../src/agentWork/boss.ts";
import { DeliveryTx } from "../../src/agentWork/intake/delivery.ts";
import { makeAgentWorkScheduler } from "../../src/agentWork/runtime.ts";
import { prResourceKey, type ReviewJobData } from "../../src/agentWork/types.ts";
import { initEvlog } from "../../src/evlog.ts";
import { startWebhookServerWithScheduler, type WebhookServerHandle } from "../../src/server.ts";
import {
  ACK_QUEUE,
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS,
  REVIEW_QUEUE,
} from "../../src/settings/index.ts";
function insertWebhookEvent(
  client: import("pg").PoolClient,
  headers: import("../../src/agentWork/types.ts").WebhookHeaders,
  decision: string,
) {
  return new DeliveryTx(client, headers).insert(decision);
}
import type { WebhookHeaders } from "../../src/agentWork/types.ts";
import { runMigrations } from "../../src/db/migrations.ts";
import { inTransaction } from "../../src/db/postgres.ts";
import { runRetention } from "../../src/agentWork/workerHealth.ts";
import { hasDatabase, integrationPool } from "./db.ts";

const EVENT = "webhook-dedupe-it";

describe.skipIf(!hasDatabase)("webhook dedupe (integration)", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = integrationPool();
    await runMigrations(pool);
    await pool.query("DELETE FROM webhook_event_replays WHERE webhook_event_id IS NULL");
  });

  afterAll(async () => {
    await pool.end();
  });

  afterEach(async () => {
    await pool.query(
      `DELETE FROM webhook_event_replays
        WHERE webhook_event_id IS NULL
           OR webhook_event_id IN (SELECT id FROM webhook_events WHERE event_name = $1)`,
      [EVENT],
    );
    await pool.query("DELETE FROM webhook_delivery_duplicates WHERE event_name = $1", [EVENT]);
    await pool.query("DELETE FROM webhook_events WHERE event_name = $1", [EVENT]);
  });

  function headers(body: string, delivery?: string): WebhookHeaders {
    const base = { event: EVENT, rawBody: Buffer.from(body) };
    return delivery ? { ...base, delivery } : base;
  }

  function insert(body: string, delivery?: string) {
    return inTransaction(pool, (client) =>
      insertWebhookEvent(client, headers(body, delivery), "processed"),
    );
  }

  async function countRows(): Promise<number> {
    const { rows } = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM webhook_events WHERE event_name = $1",
      [EVENT],
    );
    return Number(rows[0]?.count ?? "0");
  }

  it("stores the first delivery id insert", async () => {
    const result = await insert("{}", "delivery-first");

    if (result.duplicate) throw new Error("delivery-first insert was treated as duplicate");
    const { rows } = await pool.query<{ delivery_id: string | null }>(
      "SELECT delivery_id FROM webhook_events WHERE id = $1",
      [result.id],
    );
    expect(rows[0]?.delivery_id).toBe("delivery-first");
  });

  it("dedupes repeated delivery ids", async () => {
    const first = await insert("{}", "delivery-1");
    const second = await insert("{}", "delivery-1");

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    await expect(countRows()).resolves.toBe(1);
  });

  it("dedupes identical bodies across delivery ids", async () => {
    const first = await insert('{"same":true}', "delivery-body-1");
    const second = await insert('{"same":true}', "delivery-body-2");

    expect(first.duplicate).toBe(false);
    expect(second).toEqual({
      duplicate: true,
      dedupeKey: expect.stringMatching(/^body:[0-9a-f]{64}$/),
    });
    await expect(countRows()).resolves.toBe(1);
  });

  it("dedupes identical bodies without delivery ids", async () => {
    const first = await insert('{"same":true}');
    const second = await insert('{"same":true}');

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(first.dedupeKey).toBe(second.dedupeKey);
    await expect(countRows()).resolves.toBe(1);
    const { rows } = await pool.query(
      `SELECT delivery_id, dedupe_key, dedupe_reason
         FROM webhook_delivery_duplicates WHERE event_name = $1`,
      [EVENT],
    );
    expect(rows).toEqual([
      { delivery_id: null, dedupe_key: first.dedupeKey, dedupe_reason: "body_key" },
    ]);
  });

  it("keeps different bodies without delivery ids", async () => {
    const first = await insert('{"n":1}');
    const second = await insert('{"n":2}');

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(false);
    expect(first.dedupeKey).not.toBe(second.dedupeKey);
    await expect(countRows()).resolves.toBe(2);
  });

  it("lets only one concurrent same-key insert win", async () => {
    const results = await Promise.all([
      insert("{}", "delivery-race"),
      insert("{}", "delivery-race"),
    ]);

    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
    expect(results.filter((result) => result.duplicate)).toHaveLength(1);
    await expect(countRows()).resolves.toBe(1);
    const { rows } = await pool.query(
      `SELECT delivery_id, dedupe_reason FROM webhook_delivery_duplicates WHERE event_name = $1`,
      [EVENT],
    );
    expect(rows).toEqual([{ delivery_id: "delivery-race", dedupe_reason: "delivery_key" }]);
  });

  it("lets only one concurrent same-body different-delivery insert win", async () => {
    const results = await Promise.all([
      insert('{"same":true}', "delivery-body-race-1"),
      insert('{"same":true}', "delivery-body-race-2"),
    ]);

    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
    const duplicates = results.filter((result) => result.duplicate);
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]?.dedupeKey).toMatch(/^body:[0-9a-f]{64}$/);
    await expect(countRows()).resolves.toBe(1);
    const { rows } = await pool.query<{ delivery_id: string; dedupe_reason: string }>(
      `SELECT delivery_id, dedupe_reason FROM webhook_delivery_duplicates WHERE event_name = $1`,
      [EVENT],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dedupe_reason).toBe("body_replay");
    const accepted = await pool.query<{ delivery_id: string }>(
      "SELECT delivery_id FROM webhook_events WHERE event_name = $1",
      [EVENT],
    );
    expect(
      [rows[0]?.delivery_id, accepted.rows[0]?.delivery_id].toSorted((a, b) =>
        (a ?? "").localeCompare(b ?? ""),
      ),
    ).toEqual(["delivery-body-race-1", "delivery-body-race-2"]);
    const replays = await pool.query(
      `SELECT r.body_sha256 FROM webhook_event_replays r
         JOIN webhook_events e ON e.id = r.webhook_event_id WHERE e.event_name = $1`,
      [EVENT],
    );
    expect(replays.rows).toHaveLength(1);
  });

  it("rolls back duplicate evidence with its intake transaction", async () => {
    await insert('{"rollback":true}', "delivery-rollback-original");
    await expect(
      inTransaction(pool, async (client) => {
        const duplicate = await insertWebhookEvent(
          client,
          headers('{"rollback":true}', "delivery-rollback-duplicate"),
          "processed",
        );
        expect(duplicate.duplicate).toBe(true);
        const evidence = await client.query(
          "SELECT id FROM webhook_delivery_duplicates WHERE event_name = $1",
          [EVENT],
        );
        expect(evidence.rows).toHaveLength(1);
        throw new Error("rollback duplicate intake");
      }),
    ).rejects.toThrow("rollback duplicate intake");
    const evidence = await pool.query(
      "SELECT id FROM webhook_delivery_duplicates WHERE event_name = $1",
      [EVENT],
    );
    expect(evidence.rows).toHaveLength(0);
    await expect(countRows()).resolves.toBe(1);
  });

  it("keeps a body hash reserved after webhook-event retention", async () => {
    const retainedBody = '{"retained":true}';
    const retainedHash = createHash("sha256").update(retainedBody).digest("hex");
    const first = await insert(retainedBody, "delivery-retained-old");
    if (first.duplicate) throw new Error("initial retained event was treated as duplicate");
    const duplicate = await insert(retainedBody, "delivery-retained-duplicate");
    expect(duplicate.duplicate).toBe(true);
    await pool.query(
      "UPDATE webhook_events SET received_at = now() - interval '31 days' WHERE id = $1",
      [first.id],
    );

    await runRetention(
      pool,
      makeTestConfig({
        retention: { agentWorkSeconds: 30 * 86_400, webhookEventsSeconds: 30 * 86_400 },
        agentEvents: { retentionSeconds: 0 },
      }),
    );

    await expect(countRows()).resolves.toBe(0);
    const replay = await pool.query<{ webhook_event_id: string | null }>(
      "SELECT webhook_event_id FROM webhook_event_replays WHERE body_sha256 = $1",
      [retainedHash],
    );
    expect(replay.rows).toEqual([{ webhook_event_id: null }]);
    const retry = await insert(retainedBody, "delivery-retained-new");
    expect(retry.duplicate).toBe(true);
    expect(retry.dedupeKey).toBe(`body:${retainedHash}`);
    await expect(countRows()).resolves.toBe(0);
    const evidence = await pool.query<{ delivery_id: string }>(
      `SELECT delivery_id FROM webhook_delivery_duplicates
        WHERE event_name = $1 AND dedupe_reason = 'body_replay'`,
      [EVENT],
    );
    expect(evidence.rows.map((row) => row.delivery_id).toSorted()).toEqual([
      "delivery-retained-duplicate",
      "delivery-retained-new",
    ]);
  });
});

function dockerComposeAvailable(): boolean {
  try {
    const info = spawnSync("docker", ["info"], { timeout: 3_000, encoding: "utf8" });
    if (info.error || info.status !== 0) return false;
    const compose = spawnSync("docker", ["compose", "version"], {
      timeout: 3_000,
      encoding: "utf8",
    });
    return !compose.error && compose.status === 0;
  } catch {
    return false;
  }
}

describe.skipIf(!hasDatabase || !dockerComposeAvailable())(
  "operator compose daemon restart",
  () => {
    const root = path.resolve(import.meta.dirname, "../..");
    const project = "pr-agent-daemon-restart";
    const composeFile = path.join(root, "docker-compose.yml");

    function compose(args: readonly string[]): string {
      return execFileSync("docker", ["compose", "-p", project, "-f", composeFile, ...args], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PR_AGENT_ENV_FILE: path.join(root, "dev/mock.env"),
        },
      });
    }

    function postgresRestartPolicy(): string {
      const id = compose(["ps", "-q", "postgres"]).trim();
      if (id.length === 0) throw new Error("postgres container was not created");
      return execFileSync("docker", ["inspect", "-f", "{{.HostConfig.RestartPolicy.Name}}", id], {
        encoding: "utf8",
      }).trim();
    }

    beforeAll(() => {
      compose(["up", "-d", "--no-build", "postgres"]);
    }, 60_000);

    afterAll(() => {
      compose(["down", "-v", "--remove-orphans"]);
    });

    it("returns Postgres after the Docker daemon restarts", () => {
      expect(postgresRestartPolicy()).toBe("unless-stopped");
    });
  },
);

describe.skipIf(!hasDatabase)("webhook HTTP server end-to-end (integration)", () => {
  const HTTP_OWNER = "webhook-http-e2e-it";
  const WEBHOOK_SECRET = "webhook-http-e2e-secret";
  let pool: Pool;
  let boss: PgBoss;
  let serverHandle: WebhookServerHandle;
  let baseUrl: string;
  const createdDeliveries: string[] = [];
  const createdResourceKeys: string[] = [];

  beforeAll(async () => {
    initEvlog("info", { silent: true, suppressDrainWarning: true });
    pool = integrationPool();
    await runMigrations(pool);
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) throw new Error("DATABASE_URL is required for webhook HTTP E2E tests");
    const baseCfg = makeTestConfig();
    const cfg = makeTestConfig({
      runtime: { ...baseCfg.runtime, databaseUrl, port: 0 },
      webhook: { ...baseCfg.webhook, secret: WEBHOOK_SECRET, maxBodyBytes: 4096 },
      features: { ...baseCfg.features, review: "auto", describe: "off", verification: "off" },
    });
    boss = await createStartedBoss(cfg);
    await ensureAgentQueues(boss, cfg, pool);
    serverHandle = await startWebhookServerWithScheduler(
      cfg,
      makeAgentWorkScheduler(pool, boss, cfg),
    );
    const address = serverHandle.server.address();
    if (address == null || typeof address === "string") {
      throw new Error("webhook E2E server did not bind a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    for (const queue of [REVIEW_QUEUE, ACK_QUEUE] as const) {
      const jobs = await boss.findJobs<{ workItemId?: string }>(queue, {});
      if (jobs.length > 0 && createdResourceKeys.length > 0) {
        const { rows } = await pool.query<{ id: string }>(
          "SELECT id FROM agent_work_items WHERE resource_key = ANY($1::text[])",
          [createdResourceKeys],
        );
        const ids = new Set(rows.map((row) => row.id));
        const owned = jobs.filter(
          (job) => typeof job.data?.workItemId === "string" && ids.has(job.data.workItemId),
        );
        if (owned.length > 0) {
          await boss.deleteJob(
            queue,
            owned.map((job) => job.id),
          );
        }
      }
    }
    if (createdResourceKeys.length > 0) {
      await pool.query("DELETE FROM agent_work_items WHERE resource_key = ANY($1::text[])", [
        createdResourceKeys,
      ]);
      createdResourceKeys.length = 0;
    }
    if (createdDeliveries.length > 0) {
      await pool.query(
        "DELETE FROM webhook_event_replays WHERE webhook_event_id IS NULL OR webhook_event_id IN (SELECT id FROM webhook_events WHERE delivery_id = ANY($1::text[]))",
        [createdDeliveries],
      );
      await pool.query(
        "DELETE FROM webhook_delivery_duplicates WHERE delivery_id = ANY($1::text[])",
        [createdDeliveries],
      );
      await pool.query("DELETE FROM webhook_events WHERE delivery_id = ANY($1::text[])", [
        createdDeliveries,
      ]);
      createdDeliveries.length = 0;
    }
  });

  afterAll(async () => {
    await serverHandle?.close();
    if (boss) await stopBoss(boss, DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS * 1000);
    await pool?.end();
  });

  function sign(rawBody: string): string {
    return `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex")}`;
  }

  it("serves health, readiness, and 404 over real TCP", async () => {
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe("ok");

    const ready = await fetch(`${baseUrl}/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.text()).toBe("ready");

    const missing = await fetch(`${baseUrl}/unknown`);
    expect(missing.status).toBe(404);
  });

  it("rejects invalid signatures and oversized payloads with zero database writes", async () => {
    const repoName = `repo-reject-${randomUUID().slice(0, 8)}`;
    const deliveryInvalid = `http-e2e-invalid-${randomUUID()}`;
    const deliveryLarge = `http-e2e-large-${randomUUID()}`;
    createdDeliveries.push(deliveryInvalid, deliveryLarge);
    const resourceKey = prResourceKey(HTTP_OWNER, repoName, 11);
    createdResourceKeys.push(resourceKey);

    const payload = JSON.stringify({
      action: "opened",
      installation: { id: 9101 },
      repository: { id: 100, owner: { login: HTTP_OWNER }, name: repoName },
      pull_request: { number: 11, head: { sha: "a".repeat(40) } },
    });

    const badSig = await fetch(`${baseUrl}/webhooks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": deliveryInvalid,
        "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
      },
      body: payload,
    });
    expect(badSig.status).toBe(401);

    const oversizedBody = JSON.stringify({ padding: "x".repeat(5000) });
    const oversized = await fetch(`${baseUrl}/webhooks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": deliveryLarge,
        "x-hub-signature-256": sign(oversizedBody),
      },
      body: oversizedBody,
    });
    expect(oversized.status).toBe(413);

    const events = await pool.query(
      "SELECT id FROM webhook_events WHERE delivery_id = ANY($1::text[])",
      [[deliveryInvalid, deliveryLarge]],
    );
    expect(events.rows).toHaveLength(0);
    const work = await pool.query("SELECT id FROM agent_work_items WHERE resource_key = $1", [
      resourceKey,
    ]);
    expect(work.rows).toHaveLength(0);
  });

  it("commits signed PR webhook to Postgres and pg-boss and dedupes delivery and body replays", async () => {
    const repoName = `repo-accept-${randomUUID().slice(0, 8)}`;
    const deliveryFirst = `http-e2e-first-${randomUUID()}`;
    const deliveryBodyReplay = `http-e2e-replay-${randomUUID()}`;
    createdDeliveries.push(deliveryFirst, deliveryBodyReplay);
    const resourceKey = prResourceKey(HTTP_OWNER, repoName, 12);
    createdResourceKeys.push(resourceKey);

    const rawBody = JSON.stringify({
      action: "opened",
      installation: { id: 9102 },
      repository: { id: 100, owner: { login: HTTP_OWNER }, name: repoName },
      pull_request: { number: 12, head: { sha: "b".repeat(40) } },
    });
    const signature = sign(rawBody);

    const first = await fetch(`${baseUrl}/webhooks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": deliveryFirst,
        "x-hub-signature-256": signature,
      },
      body: rawBody,
    });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe("ok");

    const workRows = await pool.query<{ id: string; type: string; status: string }>(
      "SELECT id, type, status FROM agent_work_items WHERE resource_key = $1",
      [resourceKey],
    );
    expect(workRows.rows).toHaveLength(1);
    expect(workRows.rows[0]).toMatchObject({ type: "review", status: "queued" });
    const workItemId = workRows.rows[0]?.id;

    const queuedJobs = await boss.findJobs<ReviewJobData>(REVIEW_QUEUE, {});
    expect(queuedJobs.filter((job) => job.data.workItemId === workItemId)).toHaveLength(1);

    const duplicateDelivery = await fetch(`${baseUrl}/webhooks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": deliveryFirst,
        "x-hub-signature-256": signature,
      },
      body: rawBody,
    });
    expect(duplicateDelivery.status).toBe(200);

    const bodyReplay = await fetch(`${baseUrl}/webhooks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": deliveryBodyReplay,
        "x-hub-signature-256": signature,
      },
      body: rawBody,
    });
    expect(bodyReplay.status).toBe(200);

    const workAfterReplays = await pool.query(
      "SELECT id FROM agent_work_items WHERE resource_key = $1",
      [resourceKey],
    );
    expect(workAfterReplays.rows).toHaveLength(1);

    const dupEvidence = await pool.query<{ delivery_id: string }>(
      "SELECT delivery_id FROM webhook_delivery_duplicates WHERE delivery_id = ANY($1::text[]) ORDER BY delivery_id",
      [[deliveryFirst, deliveryBodyReplay]],
    );
    expect(dupEvidence.rows.map((row) => row.delivery_id)).toEqual(
      [deliveryFirst, deliveryBodyReplay].toSorted(),
    );
  });
});
