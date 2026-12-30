import { describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import { createOperationLogger } from "../src/evlog.ts";
import { makeAgentWorkScheduler } from "../src/agentWork/runtime.ts";
import {
  ACK_QUEUE,
  CI_PROJECTION_QUEUE,
  DEFERRED_HEAD_SHA,
  DESCRIPTION_QUEUE,
  REVIEW_QUEUE,
  VERIFICATION_QUEUE,
} from "../src/settings/index.ts";
import * as postgres from "../src/db/postgres.ts";
import { makeTestConfig } from "./helpers/config.ts";

const intakeCfg = makeTestConfig();

function makeAutomatedHeaders() {
  return {
    event: "pull_request",
    delivery: "d-auto",
    rawBody: Buffer.from("{}"),
  };
}

function makePrRef() {
  return {
    owner: "acme",
    repo: "app",
    prNumber: 7,
    installationId: 42,
    headSha: "abc123",
  };
}

function headCiStateSelect(sql: string): { rows: unknown[] } | null {
  if (sql.includes("FROM pr_head_ci_state") || sql.includes("FROM pr_review_lifecycle")) {
    return { rows: [] };
  }
  return null;
}

function mockAutomatedClient() {
  return {
    query: vi.fn(async (sql: string) => {
      const ci = headCiStateSelect(sql);
      if (ci != null) return ci;
      if (sql.includes("INSERT INTO webhook_event_replays")) {
        return { rows: [{ body_sha256: "hash" }] };
      }
      if (sql.includes("INSERT INTO webhook_events")) {
        return { rows: [{ id: "event-1" }] };
      }
      if (sql.includes("UPDATE agent_work_items")) {
        return { rows: [] };
      }
      if (
        sql.includes("INSERT INTO agent_work_items") ||
        sql.includes("INSERT INTO publish_records")
      ) {
        return { rows: [] };
      }
      if (sql.includes("pg_advisory_xact_lock")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 120)}`);
    }),
  } as unknown as PoolClient;
}

function makeBoss(sentQueues: string[]): PgBoss {
  return {
    send: vi.fn(async (queue: string) => {
      sentQueues.push(queue);
      return "job-1";
    }),
    sendDebounced: vi.fn(async (queue: string) => {
      sentQueues.push(queue);
      return "job-ci";
    }),
    findJobs: vi.fn(async () => []),
    deleteJob: vi.fn(async () => ({ rows: [] })),
    cancel: vi.fn(async () => ({ rows: [] })),
  } as unknown as PgBoss;
}

describe("makeAgentWorkScheduler automated describe", () => {
  it("enqueues description only on pull_request opened", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);

    const client = mockAutomatedClient();
    const pool = {} as Pool;
    vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => fn(client));

    const scheduler = makeAgentWorkScheduler(pool, boss, intakeCfg);
    const intakeLog = createOperationLogger({
      method: "POST",
      path: "/webhooks",
    });

    await scheduler.submit(
      {
        kind: "pull_request",
        headers: makeAutomatedHeaders(),
        ref: makePrRef(),
        action: "opened",
        opts: { authorTrust: "trusted" },
      },
      intakeLog,
    );

    expect(sentQueues).toContain(REVIEW_QUEUE);
    expect(sentQueues).toContain(ACK_QUEUE);
    expect(sentQueues).toContain(DESCRIPTION_QUEUE);
    expect(sentQueues).toContain(CI_PROJECTION_QUEUE);
  });

  it("does not auto-enqueue description on opened for untrusted fork PRs", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);

    const client = mockAutomatedClient();
    const pool = {} as Pool;
    vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => fn(client));

    const scheduler = makeAgentWorkScheduler(pool, boss, intakeCfg);
    const intakeLog = createOperationLogger({
      method: "POST",
      path: "/webhooks",
    });

    await scheduler.submit(
      {
        kind: "pull_request",
        headers: makeAutomatedHeaders(),
        ref: makePrRef(),
        action: "opened",
        opts: { authorTrust: "awaiting_maintainer_approval" },
      },
      intakeLog,
    );

    expect(sentQueues).not.toContain(DESCRIPTION_QUEUE);
  });

  it("does not enqueue a replacement review on synchronize when no review is active", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);

    const query = vi.fn(async (sql: string) => {
      const ci = headCiStateSelect(sql);
      if (ci != null) return ci;
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO webhook_event_replays")) {
        return { rows: [{ body_sha256: "hash" }] };
      }
      if (sql.includes("INSERT INTO webhook_events")) {
        return { rows: [{ id: "event-1" }] };
      }
      if (sql.includes("UPDATE agent_work_items")) {
        return { rows: [] };
      }
      if (sql.includes("pg_advisory_xact_lock")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 120)}`);
    });
    const pool = {
      query,
      connect: vi.fn(async () => ({ query, release: vi.fn() })),
    } as unknown as Pool;
    const txSpy = vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => {
      return fn({ query } as unknown as PoolClient);
    });
    txSpy.mockClear();

    const scheduler = makeAgentWorkScheduler(pool, boss, {
      features: { ...intakeCfg.features, verification: "off" },
    });
    const intakeLog = createOperationLogger({
      method: "POST",
      path: "/webhooks",
    });

    try {
      await scheduler.submit(
        {
          kind: "pull_request",
          headers: makeAutomatedHeaders(),
          ref: makePrRef(),
          action: "synchronize",
        },
        intakeLog,
      );

      expect(txSpy).toHaveBeenCalledOnce();
      expect(sentQueues).not.toContain(REVIEW_QUEUE);
      expect(sentQueues).not.toContain(ACK_QUEUE);
      expect(sentQueues).not.toContain(DESCRIPTION_QUEUE);
      expect(sentQueues).toContain(CI_PROJECTION_QUEUE);
      expect(boss.send).not.toHaveBeenCalled();
    } finally {
      txSpy.mockRestore();
    }
  });

  it("cancels an in-flight auto review on synchronize and enqueues a deferred-head replacement", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);
    const workItemInserts: unknown[][] = [];

    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      const ci = headCiStateSelect(sql);
      if (ci != null) return ci;
      if (sql.includes("INSERT INTO webhook_event_replays")) {
        return { rows: [{ body_sha256: "hash" }] };
      }
      if (sql.includes("INSERT INTO webhook_events")) {
        return { rows: [{ id: "event-1" }] };
      }
      if (sql.includes("UPDATE agent_work_items") && sql.includes("cancel_requested_at")) {
        return { rows: [{ id: "running-review-1" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE agent_work_items")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO agent_work_items")) {
        if (Array.isArray(params)) workItemInserts.push(params);
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO publish_records")) {
        return { rows: [] };
      }
      if (sql.includes("pg_advisory_xact_lock")) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 120)}`);
    });

    const client = { query } as unknown as PoolClient;
    const pool = {} as Pool;
    vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => fn(client));

    const scheduler = makeAgentWorkScheduler(pool, boss, intakeCfg);
    const intakeLog = createOperationLogger({
      method: "POST",
      path: "/webhooks",
    });

    await scheduler.submit(
      {
        kind: "pull_request",
        headers: makeAutomatedHeaders(),
        ref: makePrRef(),
        action: "synchronize",
        opts: { authorTrust: "trusted" },
      },
      intakeLog,
    );

    expect(sentQueues).toContain(REVIEW_QUEUE);
    expect(sentQueues).toContain(ACK_QUEUE);
    expect(sentQueues).toContain(VERIFICATION_QUEUE);
    expect(sentQueues).toContain(CI_PROJECTION_QUEUE);
    const replacementInsert = workItemInserts.find((params) => params[2] === "review");
    expect(replacementInsert?.[8]).toBe(DEFERRED_HEAD_SHA);
  });

  it("enqueues verification on synchronize with default verification actions", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);

    const client = mockAutomatedClient();
    const pool = {} as Pool;
    vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => fn(client));

    const scheduler = makeAgentWorkScheduler(pool, boss, intakeCfg);
    const intakeLog = createOperationLogger({
      method: "POST",
      path: "/webhooks",
    });

    await scheduler.submit(
      {
        kind: "pull_request",
        headers: makeAutomatedHeaders(),
        ref: makePrRef(),
        action: "synchronize",
        opts: { authorTrust: "trusted" },
      },
      intakeLog,
    );

    expect(sentQueues).toContain(VERIFICATION_QUEUE);
    expect(sentQueues).toContain(CI_PROJECTION_QUEUE);
    expect(sentQueues).not.toContain(REVIEW_QUEUE);
    expect(sentQueues).not.toContain(DESCRIPTION_QUEUE);
  });

  it("does not auto-enqueue verification on synchronize for untrusted fork PRs", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);

    const client = mockAutomatedClient();
    const pool = {} as Pool;
    vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => fn(client));

    const scheduler = makeAgentWorkScheduler(pool, boss, intakeCfg);
    const intakeLog = createOperationLogger({
      method: "POST",
      path: "/webhooks",
    });

    await scheduler.submit(
      {
        kind: "pull_request",
        headers: makeAutomatedHeaders(),
        ref: makePrRef(),
        action: "synchronize",
        opts: { authorTrust: "awaiting_maintainer_approval" },
      },
      intakeLog,
    );

    expect(sentQueues).not.toContain(VERIFICATION_QUEUE);
    expect(sentQueues).not.toContain(DESCRIPTION_QUEUE);
  });

  it("stores fork awaiting approvals without workflow-start admission", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);
    const approvalInserts: unknown[][] = [];
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM pr_head_ci_state") || sql.includes("FROM pr_review_lifecycle")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO webhook_event_replays")) {
        return { rows: [{ body_sha256: "hash" }] };
      }
      if (sql.includes("INSERT INTO webhook_events")) {
        return { rows: [{ id: "event-1" }] };
      }
      if (sql.includes("INSERT INTO pr_review_approvals")) {
        if (Array.isArray(params)) approvalInserts.push(params);
        return { rows: [{ resource_key: "acme/app#7" }] };
      }
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      return { rows: [] };
    });
    const client = { query } as unknown as PoolClient;
    const pool = {} as Pool;
    vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => fn(client));

    const scheduler = makeAgentWorkScheduler(pool, boss, {
      features: { ...intakeCfg.features, review: "approval" },
    });
    const intakeLog = createOperationLogger({ method: "POST", path: "/webhooks" });

    await scheduler.submit(
      {
        kind: "pull_request",
        headers: makeAutomatedHeaders(),
        ref: makePrRef(),
        action: "opened",
        opts: { authorTrust: "awaiting_maintainer_approval" },
      },
      intakeLog,
    );

    expect(approvalInserts).toHaveLength(1);
    expect(approvalInserts[0]?.[6]).toBe(false);
    expect(sentQueues).toContain(ACK_QUEUE);
    expect(sentQueues).not.toContain(REVIEW_QUEUE);
    expect(sentQueues).not.toContain(DESCRIPTION_QUEUE);
  });

  it("pins pull_request_review approval lookups and updates to the reviewed head", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);
    const statements: Array<{ readonly sql: string; readonly params: unknown[] }> = [];
    const ref = makePrRef();
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      statements.push({ sql, params: Array.isArray(params) ? params : [] });
      if (sql.includes("FROM pr_head_ci_state") || sql.includes("FROM pr_review_lifecycle")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO webhook_event_replays")) {
        return { rows: [{ body_sha256: "hash" }] };
      }
      if (sql.includes("INSERT INTO webhook_events")) {
        return { rows: [{ id: "event-1" }] };
      }
      if (sql.includes("FROM pr_review_approvals") && sql.includes("FOR UPDATE")) {
        return {
          rows: [
            {
              resource_key: "acme/app#7",
              owner: ref.owner,
              repo: ref.repo,
              pr_number: ref.prNumber,
              head_sha: ref.headSha,
              workflow_start_admits: false,
            },
          ],
        };
      }
      if (sql.includes("UPDATE pr_review_approvals SET state = 'approved'")) {
        return {
          rows: [
            {
              resource_key: "acme/app#7",
              owner: ref.owner,
              repo: ref.repo,
              pr_number: ref.prNumber,
              head_sha: ref.headSha,
            },
          ],
        };
      }
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      return { rows: [] };
    });
    const client = { query } as unknown as PoolClient;
    const pool = {} as Pool;
    vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => fn(client));

    const scheduler = makeAgentWorkScheduler(pool, boss, intakeCfg);
    const intakeLog = createOperationLogger({ method: "POST", path: "/webhooks" });
    await scheduler.submit(
      {
        kind: "review_approved",
        headers: {
          event: "pull_request_review",
          delivery: "d-approval",
          rawBody: Buffer.from("{}"),
        },
        signal: { kind: "pull_request_review", ref },
      },
      intakeLog,
    );

    const awaitQuery = statements.find(
      (entry) => entry.sql.includes("FROM pr_review_approvals") && entry.sql.includes("FOR UPDATE"),
    );
    expect(awaitQuery?.params).toEqual(["acme/app#7", ref.headSha]);
    const approveQuery = statements.find((entry) =>
      entry.sql.includes("UPDATE pr_review_approvals SET state = 'approved'"),
    );
    expect(approveQuery?.params).toEqual(["acme/app#7", "pull_request_review", ref.headSha]);
    expect(sentQueues).toContain(REVIEW_QUEUE);
    expect(sentQueues).toContain(ACK_QUEUE);
  });

  it("refuses workflow_run approval signals without touching awaiting rows", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);
    const decisions: unknown[] = [];
    const statements: string[] = [];
    const ref = makePrRef();
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      statements.push(sql);
      if (sql.includes("INSERT INTO webhook_event_replays")) {
        return { rows: [{ body_sha256: "hash" }] };
      }
      if (sql.includes("INSERT INTO webhook_events")) {
        decisions.push(Array.isArray(params) ? params[5] : undefined);
        return { rows: [{ id: "event-1" }] };
      }
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      return { rows: [] };
    });
    const client = { query } as unknown as PoolClient;
    const pool = {} as Pool;
    vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => fn(client));

    const scheduler = makeAgentWorkScheduler(pool, boss, intakeCfg);
    const intakeLog = createOperationLogger({ method: "POST", path: "/webhooks" });
    await scheduler.submit(
      {
        kind: "review_approved",
        headers: { event: "workflow_run", delivery: "d-workflow", rawBody: Buffer.from("{}") },
        signal: {
          kind: "workflow_run",
          installationId: ref.installationId,
          owner: ref.owner,
          repo: ref.repo,
          headSha: ref.headSha,
          prNumbers: [ref.prNumber],
        },
      },
      intakeLog,
    );

    expect(decisions).toEqual(["ignored_review_approval_maintainer_required"]);
    expect(statements.some((sql) => sql.includes("pr_review_approvals"))).toBe(false);
    expect(sentQueues).not.toContain(REVIEW_QUEUE);
  });

  it("skips description on opened when FEATURE_DESCRIBE is manual", async () => {
    const sentQueues: string[] = [];
    const boss = makeBoss(sentQueues);

    const client = mockAutomatedClient();
    const pool = {} as Pool;
    vi.spyOn(postgres, "inTransaction").mockImplementation(async (_pool, fn) => fn(client));

    const scheduler = makeAgentWorkScheduler(pool, boss, {
      features: { ...intakeCfg.features, describe: "manual" },
    });
    const intakeLog = createOperationLogger({
      method: "POST",
      path: "/webhooks",
    });

    await scheduler.submit(
      {
        kind: "pull_request",
        headers: makeAutomatedHeaders(),
        ref: makePrRef(),
        action: "opened",
      },
      intakeLog,
    );

    expect(sentQueues).toContain(REVIEW_QUEUE);
    expect(sentQueues).toContain(CI_PROJECTION_QUEUE);
    expect(sentQueues).not.toContain(DESCRIPTION_QUEUE);
  });
});
