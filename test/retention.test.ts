import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { runRetention } from "../src/agentWork/workerHealth.ts";
import { RETENTION_DELETE_BATCH_SIZE } from "../src/settings/index.ts";
import { makeTestConfig } from "./helpers/config.ts";

const RETENTION = makeTestConfig({
  retention: { agentWorkSeconds: 30 * 86_400, webhookEventsSeconds: 30 * 86_400 },
  agentEvents: { retentionSeconds: 0 },
});

function signal() {
  let resolve = () => undefined as void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("runRetention batched delete loop", () => {
  it("keeps deleting until a short batch is returned, accumulating row counts", async () => {
    const workBatches = [RETENTION_DELETE_BATCH_SIZE, 2];
    const webhookBatches = [RETENTION_DELETE_BATCH_SIZE, 0];
    const approvalBatches = [RETENTION_DELETE_BATCH_SIZE, 3];
    let workCalls = 0;
    let webhookCalls = 0;
    let approvalCalls = 0;

    const pool = {
      query: vi.fn(async (text: string) => {
        if (text.includes("DELETE FROM github_repository_capabilities")) return { rowCount: 0 };
        if (text.includes("DELETE FROM agent_work_items")) {
          const batch = workBatches[workCalls++];
          if (batch === undefined) {
            throw new Error("unexpected extra agent_work_items query");
          }
          return { rowCount: batch };
        }
        if (text.includes("webhook_events")) {
          const batch = webhookBatches[webhookCalls++];
          if (batch === undefined) {
            throw new Error("unexpected extra webhook_events query");
          }
          return { rowCount: batch };
        }
        if (text.includes("webhook_delivery_duplicates")) return { rowCount: 0 };
        if (text.includes("webhook_event_replays")) return { rowCount: 0 };
        if (text.includes("agent_events")) {
          return { rowCount: 0 };
        }
        if (text.includes("ask_quota_buckets")) {
          return { rowCount: 0 };
        }
        if (text.includes("DELETE FROM pr_head_ci_state")) {
          return { rowCount: 0 };
        }
        if (text.includes("DELETE FROM pr_review_approvals")) {
          const batch = approvalBatches[approvalCalls++];
          if (batch === undefined) throw new Error("unexpected extra pr_review_approvals query");
          return { rowCount: batch };
        }
        throw new Error(`unexpected query: ${text}`);
      }),
    } as unknown as Pool;

    const result = await runRetention(pool, RETENTION);

    expect(result.workItemsDeleted).toBe(RETENTION_DELETE_BATCH_SIZE + 2);
    expect(result.webhookEventsDeleted).toBe(RETENTION_DELETE_BATCH_SIZE);
    expect(result.agentEventsDeleted).toBe(0);
    expect(result.agentFeedbackDeleted).toBe(0);
    expect(result.askQuotaBucketsDeleted).toBe(0);
    expect(result.prHeadCiStateDeleted).toBe(0);
    expect(result.reviewApprovalsDeleted).toBe(RETENTION_DELETE_BATCH_SIZE + 3);
    expect(workCalls).toBe(2);
    expect(webhookCalls).toBe(2);
    expect(approvalCalls).toBe(2);
  });

  it("stops after a single short batch when the table is already small", async () => {
    let workCalls = 0;
    let webhookCalls = 0;

    const pool = {
      query: vi.fn(async (text: string) => {
        if (text.includes("DELETE FROM github_repository_capabilities")) return { rowCount: 0 };
        if (text.includes("DELETE FROM agent_work_items")) {
          workCalls += 1;
          return { rowCount: 3 };
        }
        if (text.includes("webhook_events")) {
          webhookCalls += 1;
          return { rowCount: 0 };
        }
        if (text.includes("webhook_delivery_duplicates")) return { rowCount: 0 };
        if (text.includes("webhook_event_replays")) return { rowCount: 0 };
        if (text.includes("ask_quota_buckets")) {
          return { rowCount: 0 };
        }
        if (text.includes("DELETE FROM pr_head_ci_state")) {
          return { rowCount: 0 };
        }
        if (text.includes("DELETE FROM pr_review_approvals")) return { rowCount: 0 };
        throw new Error(`unexpected query: ${text}`);
      }),
    } as unknown as Pool;

    const result = await runRetention(pool, RETENTION);

    expect(result.workItemsDeleted).toBe(3);
    expect(result.webhookEventsDeleted).toBe(0);
    expect(result.agentEventsDeleted).toBe(0);
    expect(result.agentFeedbackDeleted).toBe(0);
    expect(result.askQuotaBucketsDeleted).toBe(0);
    expect(result.prHeadCiStateDeleted).toBe(0);
    expect(workCalls).toBe(1);
    expect(webhookCalls).toBe(1);
  });

  it("batches agent_events deletes when retention seconds are positive", async () => {
    const eventBatches = [RETENTION_DELETE_BATCH_SIZE, 7];
    let eventCalls = 0;
    const query = vi.fn(async (text: string) => {
      if (text.includes("DELETE FROM github_repository_capabilities")) return { rowCount: 0 };
      if (text.includes("DELETE FROM agent_work_items")) return { rowCount: 0 };
      if (text.includes("webhook_events")) return { rowCount: 0 };
      if (text.includes("webhook_delivery_duplicates")) return { rowCount: 0 };
      if (text.includes("webhook_event_replays")) return { rowCount: 0 };
      if (text.includes("ask_quota_buckets")) return { rowCount: 0 };
      if (text.includes("DELETE FROM pr_head_ci_state")) return { rowCount: 0 };
      if (text.includes("DELETE FROM pr_review_approvals")) return { rowCount: 0 };
      if (text.includes("agent_feedback")) return { rowCount: 0 };
      if (text.includes("agent_events")) {
        expect(text).toContain("recorded_at");
        expect(text).toContain("DELETE FROM agent_events");
        const batch = eventBatches[eventCalls++];
        if (batch === undefined) throw new Error("unexpected extra agent_events query");
        return { rowCount: batch };
      }
      throw new Error(`unexpected query: ${text}`);
    });
    const pool = { query } as unknown as Pool;

    const result = await runRetention(pool, {
      ...RETENTION,
      agentEvents: { ...RETENTION.agentEvents, retentionSeconds: 86_400 },
    });

    expect(result.agentEventsDeleted).toBe(RETENTION_DELETE_BATCH_SIZE + 7);
    expect(result.agentFeedbackDeleted).toBe(0);
    expect(eventCalls).toBe(2);
  });

  it("batches agent_feedback deletes when retention seconds are positive", async () => {
    const feedbackBatches = [RETENTION_DELETE_BATCH_SIZE, 4];
    let feedbackCalls = 0;
    const query = vi.fn(async (text: string) => {
      if (text.includes("DELETE FROM github_repository_capabilities")) return { rowCount: 0 };
      if (text.includes("DELETE FROM agent_work_items")) return { rowCount: 0 };
      if (text.includes("webhook_events")) return { rowCount: 0 };
      if (text.includes("webhook_delivery_duplicates")) return { rowCount: 0 };
      if (text.includes("webhook_event_replays")) return { rowCount: 0 };
      if (text.includes("ask_quota_buckets")) return { rowCount: 0 };
      if (text.includes("DELETE FROM pr_head_ci_state")) return { rowCount: 0 };
      if (text.includes("DELETE FROM pr_review_approvals")) return { rowCount: 0 };
      if (text.includes("agent_feedback")) {
        expect(text).toContain("recorded_at");
        expect(text).toContain("DELETE FROM agent_feedback");
        const batch = feedbackBatches[feedbackCalls++];
        if (batch === undefined) throw new Error("unexpected extra agent_feedback query");
        return { rowCount: batch };
      }
      if (text.includes("agent_events")) return { rowCount: 0 };
      throw new Error(`unexpected query: ${text}`);
    });
    const pool = { query } as unknown as Pool;

    const result = await runRetention(pool, {
      ...RETENTION,
      agentEvents: { ...RETENTION.agentEvents, retentionSeconds: 86_400 },
    });

    expect(result.agentFeedbackDeleted).toBe(RETENTION_DELETE_BATCH_SIZE + 4);
    expect(feedbackCalls).toBe(2);
  });

  it("batches pr_head_ci_state deletes and reports the count", async () => {
    const stateBatches = [RETENTION_DELETE_BATCH_SIZE, 4];
    let stateCalls = 0;
    const query = vi.fn(async (text: string) => {
      if (text.includes("DELETE FROM github_repository_capabilities")) return { rowCount: 0 };
      if (text.includes("DELETE FROM agent_work_items")) return { rowCount: 0 };
      if (text.includes("webhook_events")) return { rowCount: 0 };
      if (text.includes("webhook_delivery_duplicates")) return { rowCount: 0 };
      if (text.includes("webhook_event_replays")) return { rowCount: 0 };
      if (text.includes("ask_quota_buckets")) return { rowCount: 0 };
      if (text.includes("agent_events")) return { rowCount: 0 };
      if (text.includes("DELETE FROM pr_review_approvals")) return { rowCount: 0 };
      if (text.includes("DELETE FROM pr_head_ci_state")) {
        expect(text).toContain("updated_at");
        expect(text).toContain("agent_work_items");
        const batch = stateBatches[stateCalls++];
        if (batch === undefined) throw new Error("unexpected extra pr_head_ci_state query");
        return { rowCount: batch };
      }
      throw new Error(`unexpected query: ${text}`);
    });
    const pool = { query } as unknown as Pool;

    const result = await runRetention(pool, RETENTION);

    expect(result.prHeadCiStateDeleted).toBe(RETENTION_DELETE_BATCH_SIZE + 4);
    expect(stateCalls).toBe(2);
  });
});

function deletedTable(text: string) {
  return text.match(/DELETE FROM\s+(\w+)/)?.[1] ?? "unknown";
}

describe("runRetention bounded scheduling", () => {
  it("caps concurrent cleanup at two and maps every task result to its field", async () => {
    const counts: Record<string, number> = {
      agent_work_items: 1,
      webhook_events: 2,
      webhook_delivery_duplicates: 3,
      webhook_event_replays: 10,
      agent_events: 4,
      agent_feedback: 5,
      ask_quota_buckets: 6,
      pr_head_ci_state: 7,
      pr_review_approvals: 8,
      github_repository_capabilities: 9,
    };
    let active = 0;
    let peak = 0;
    const pool = {
      query: vi.fn(async (text: string) => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 2));
          return { rowCount: counts[deletedTable(text)] ?? 0 };
        } finally {
          active -= 1;
        }
      }),
    } as unknown as Pool;

    const result = await runRetention(pool, {
      ...RETENTION,
      agentEvents: { ...RETENTION.agentEvents, retentionSeconds: 86_400 },
    });

    expect(peak).toBe(2);
    expect(result).toEqual({
      workItemsDeleted: 1,
      webhookEventsDeleted: 2,
      webhookDuplicatesDeleted: 3,
      webhookReplaysDeleted: 10,
      agentEventsDeleted: 4,
      agentFeedbackDeleted: 5,
      askQuotaBucketsDeleted: 6,
      prHeadCiStateDeleted: 7,
      reviewApprovalsDeleted: 8,
    });
  });

  it("drains every task after multiple failures and rejects with the earliest failure after settling", async () => {
    const firstFailure = new Error("work item cleanup failed");
    const secondFailure = new Error("webhook cleanup failed");
    let releaseRemaining = () => undefined as void;
    const remaining = new Promise<void>((resolve) => {
      releaseRemaining = resolve;
    });
    const remainingStarted = signal();
    const attempted: string[] = [];
    const pool = {
      query: vi.fn(async (text: string) => {
        const table = deletedTable(text);
        attempted.push(table);
        if (table === "agent_work_items") throw firstFailure;
        if (table === "webhook_events") throw secondFailure;
        remainingStarted.resolve();
        await remaining;
        return { rowCount: 0 };
      }),
    } as unknown as Pool;
    let settled = false;
    const observed = runRetention(pool, {
      ...RETENTION,
      agentEvents: { ...RETENTION.agentEvents, retentionSeconds: 86_400 },
    }).then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );

    await remainingStarted.promise;
    expect(settled).toBe(false);
    releaseRemaining();
    await expect(observed).resolves.toBe(firstFailure);
    expect(new Set(attempted)).toEqual(
      new Set([
        "agent_work_items",
        "webhook_events",
        "webhook_delivery_duplicates",
        "webhook_event_replays",
        "agent_events",
        "agent_feedback",
        "ask_quota_buckets",
        "pr_head_ci_state",
        "pr_review_approvals",
      ]),
    );
    expect(attempted).not.toContain("github_repository_capabilities");
    expect(attempted).toHaveLength(9);
  });
});
