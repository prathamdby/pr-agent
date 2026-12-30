import assert from "node:assert/strict";
import path from "node:path";
import type { Pool, PoolClient } from "pg";
import type { PgBoss } from "pg-boss";
import { gen, property, type PropertyOptions } from "@anomaly/tear/pbt";
import { assertConformsSync, createSpockTrace } from "tear-spock";
import { runDelivery } from "../../src/agentWork/intake/delivery.ts";
import { receiptBackedVerificationCheck } from "../../src/agentWork/reviewVerdict.ts";
import {
  STALE_VERIFICATION_RESULT,
  parseVerificationThreadLedger,
  upsertVerificationThreadState,
  verificationHeadFreshness,
} from "../../src/agentWork/verificationThreadLedger.ts";
import { createOperationLogger } from "../../src/evlog.ts";
import {
  derivedFindingId,
  parseOwnedReceipts,
  renderReceipt,
  type FindingInventory,
  type InventoryFinding,
} from "../../src/review/findingMarker.ts";
import { VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW } from "../../src/settings/index.ts";
import type { FuzzTarget } from "../types.ts";

const SPEC_PATH = path.resolve(import.meta.dirname, "../../spec/verification_engine.spock");
const BOT_LOGIN = "pr-agent-bot";
const FINDING_ID = derivedFindingId(["fuzz", "verification", "engine"]);
const ROOT_COMMENT_ID = 4201;
const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEXT_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

type WorkItemRow = {
  id: string;
  resourceKey: string;
  type: string;
  source: string;
  status: string;
  triggerKind: string | null;
  targetThreadCommentIds: number[] | null;
};

function createVerificationIntakeHarness(priorRecentCount: number) {
  const eventsByKey = new Map<string, string>();
  const replaysByBody = new Set<string>();
  const items: WorkItemRow[] = [];
  for (let i = 0; i < priorRecentCount; i += 1) {
    items.push({
      id: `prior-${i}`,
      resourceKey: "acme/repo#7",
      type: "verification",
      source: "auto",
      status: "completed",
      triggerKind: "thread_reply",
      targetThreadCommentIds: null,
    });
  }
  let enqueuedJobs = 0;

  const client = {
    async query(sql: string, params: readonly unknown[] = []) {
      const text = sql.trim();
      if (text === "BEGIN" || text === "COMMIT" || text === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 0 };
      }
      if (text.startsWith("INSERT INTO webhook_events")) {
        const id = String(params[0]);
        const key = String(params[1]);
        if (eventsByKey.has(key)) return { rows: [], rowCount: 0 };
        eventsByKey.set(key, id);
        return { rows: [{ id }], rowCount: 1 };
      }
      if (text.startsWith("INSERT INTO webhook_event_replays")) {
        const sha = String(params[0]);
        if (replaysByBody.has(sha)) return { rows: [], rowCount: 0 };
        replaysByBody.add(sha);
        return { rows: [{ body_sha256: sha }], rowCount: 1 };
      }
      if (text.startsWith("DELETE FROM webhook_events")) {
        const targetId = String(params[0]);
        for (const [k, v] of eventsByKey.entries()) {
          if (v === targetId) eventsByKey.delete(k);
        }
        return { rows: [], rowCount: 1 };
      }
      if (text.startsWith("INSERT INTO webhook_delivery_duplicates")) {
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("SELECT id FROM agent_work_items")) {
        const resourceKey = String(params[0]);
        const statuses = Array.isArray(params[1]) ? (params[1] as string[]) : [];
        const match = items.find(
          (item) =>
            item.resourceKey === resourceKey &&
            item.type === "verification" &&
            statuses.includes(item.status),
        );
        return { rows: match ? [{ id: match.id }] : [], rowCount: match ? 1 : 0 };
      }
      if (text.startsWith("UPDATE agent_work_items")) {
        const id = String(params[0]);
        const match = items.find(
          (item) => item.id === id && item.type === "verification" && item.status === "queued",
        );
        if (!match) return { rows: [], rowCount: 0 };
        const targetId = typeof params[1] === "number" ? params[1] : null;
        if (targetId == null) {
          match.targetThreadCommentIds = null;
        } else if (match.targetThreadCommentIds != null) {
          if (!match.targetThreadCommentIds.includes(targetId)) {
            match.targetThreadCommentIds.push(targetId);
          }
        }
        return { rows: [], rowCount: 1 };
      }
      if (text.includes("SELECT count(*)::text AS cnt")) {
        const resourceKey = String(params[0]);
        const cnt = items.filter(
          (item) =>
            item.resourceKey === resourceKey &&
            item.type === "verification" &&
            item.source === "auto" &&
            (item.triggerKind === "thread_reply" ||
              item.triggerKind === "thread_resolved" ||
              item.triggerKind === "thread_unresolved"),
        ).length;
        return { rows: [{ cnt: String(cnt) }], rowCount: 1 };
      }
      if (text.startsWith("INSERT INTO agent_work_items")) {
        const id = String(params[0]);
        const type = String(params[2]);
        const source = String(params[3]);
        const resourceKey = String(params[10]);
        const payloadRaw = typeof params[12] === "string" ? params[12] : "{}";
        const payload = JSON.parse(payloadRaw) as {
          triggerKind?: string;
          targetThreadCommentIds?: number[];
        };
        items.push({
          id,
          resourceKey,
          type,
          source,
          status: "queued",
          triggerKind: payload.triggerKind ?? null,
          targetThreadCommentIds: Array.isArray(payload.targetThreadCommentIds)
            ? [...payload.targetThreadCommentIds]
            : null,
        });
        return { rows: [{ id }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in verification intake harness: ${text}`);
    },
    release() {},
  };

  const pool = {
    async connect() {
      return client as unknown as PoolClient;
    },
    query: (sql: string, params?: readonly unknown[]) => client.query(sql, params),
  } as unknown as Pool;

  const boss = {
    async send() {
      enqueuedJobs += 1;
      return `job-${enqueuedJobs}`;
    },
  } as unknown as PgBoss;

  return {
    pool,
    boss,
    queuedCount: () => items.filter((item) => item.status === "queued").length,
    claimQueued: () => {
      const queued = items.find((item) => item.status === "queued");
      if (!queued) return false;
      queued.status = "running";
      return true;
    },
    recentAutoTriggers: () =>
      items.filter(
        (item) =>
          item.source === "auto" &&
          (item.triggerKind === "thread_reply" ||
            item.triggerKind === "thread_resolved" ||
            item.triggerKind === "thread_unresolved"),
      ).length - priorRecentCount,
  };
}

function buildCompleteInventory(params: {
  readonly threadResolved: boolean;
  readonly hasOwnReceipt: boolean;
}): FindingInventory {
  const finding: InventoryFinding = {
    id: FINDING_ID,
    lens: "correctness",
    severity: "P1",
    path: "src/app.ts",
    startLine: 10,
    line: 10,
    legacy: false,
    positionStale: false,
    createdAt: "2026-01-01T00:00:00Z",
    hasHumanReplies: false,
    commentsComplete: true,
    fileDeleted: false,
    title: "Blocking correctness bug",
    state: params.threadResolved ? "resolved" : "open",
    source: "thread",
    rootCommentId: ROOT_COMMENT_ID,
    hasOwnResolutionReceipt: params.hasOwnReceipt,
    url: "https://example.test/pr/7#discussion_r4201",
  };
  const findings = new Map([[FINDING_ID, finding]]);
  return {
    completeness: "complete",
    findings,
    sameIdCopies: [],
    canonicalOf: (id) => (findings.has(id) ? id : null),
  };
}

const actionGen = gen.oneOf(
  gen.constant({ kind: "external_resolve" } as const),
  gen.record({ kind: gen.constant("publish_fixed" as const), denied: gen.bool() }),
  gen.record({ kind: gen.constant("publish_dismissed" as const), denied: gen.bool() }),
  gen.record({ kind: gen.constant("publish_still_open" as const), unresolveDenied: gen.bool() }),
  gen.constant({ kind: "detect_stale_head" } as const),
  gen.constant({ kind: "trigger_reply" } as const),
  gen.record({ kind: gen.constant("trigger_thread_state" as const), resolved: gen.bool() }),
  gen.constant({ kind: "claim_queued" } as const),
);

export const verificationEngineTarget: FuzzTarget = {
  name: "verification-engine",
  spec: "spec/verification_engine.spock",
  description:
    "Fuzzes Verification Engine v2 receipt-backed closure, stale-head, coalescing, and rate-cap against verification_engine.spock",
  async run(options: PropertyOptions) {
    await property(gen.array(actionGen, { minLength: 1, maxLength: 16 }), async (actions) => {
      const priorRows = Math.max(0, VERIFICATION_AUTO_REPLY_MAX_PER_WINDOW - 2);
      const intake = createVerificationIntakeHarness(priorRows);
      let head: "Fresh" | "Stale" = "Fresh";
      let threadResolved = false;
      const botUserId = 9001;
      const threadComments: Array<{
        body: string;
        authorLogin: string | null;
        authorType?: string | null;
        authorUserId?: number | null;
      }> = [
        {
          body: "Finding root body",
          authorLogin: BOT_LOGIN,
          authorType: "Bot",
          authorUserId: botUserId,
        },
      ];
      const deniedIds = new Set<number>();
      let resolutionDenied = false;
      let verdict: "Pending" | "Fixed" | "Dismissed" | "StillOpen" | "StaleDegraded" = "Pending";
      let triggerOutcome: "Idle" | "Enqueued" | "Coalesced" | "RateLimited" = "Idle";
      let replyOverCap = false;
      let seq = 0;

      const hasReceipt = () =>
        parseOwnedReceipts(threadComments, botUserId).some(
          (r) => (r.kind === "fixed" || r.kind === "dismissed") && r.id === FINDING_ID,
        );

      const computeCheckBlocking = () =>
        receiptBackedVerificationCheck(
          buildCompleteInventory({ threadResolved, hasOwnReceipt: hasReceipt() }),
          "P1",
          deniedIds,
        ).blockingCount > 0;

      const snapshot = () => ({
        head,
        thread_resolved: threadResolved,
        has_own_receipt: hasReceipt(),
        resolution_denied: resolutionDenied,
        verdict,
        queued_work_items: intake.queuedCount(),
        recent_auto_triggers: Math.min(4, intake.recentAutoTriggers()),
        reply_over_cap: replyOverCap,
        trigger_outcome: triggerOutcome,
        check_blocking: computeCheckBlocking(),
      });

      const trace = createSpockTrace().init(snapshot());

      for (const action of actions) {
        if (action.kind === "external_resolve") {
          if (threadResolved) continue;
          threadResolved = true;
          threadComments.push({ body: "Resolved manually by author", authorLogin: "human-dev" });
          trace.step(snapshot(), "external_resolve", []);
          continue;
        }

        if (action.kind === "publish_fixed" || action.kind === "publish_dismissed") {
          if (head !== "Fresh" || (verdict !== "Pending" && verdict !== "StillOpen")) continue;
          const freshness = verificationHeadFreshness(HEAD_SHA, HEAD_SHA);
          assert.equal(freshness.kind, "fresh");
          const receiptKind = action.kind === "publish_fixed" ? "fixed" : "dismissed";
          threadComments.push({
            body: `Verification\n${renderReceipt({ kind: receiptKind, id: FINDING_ID })}`,
            authorLogin: BOT_LOGIN,
            authorType: "Bot",
            authorUserId: botUserId,
          });
          if (!threadResolved) {
            if (action.denied) {
              resolutionDenied = true;
              deniedIds.add(ROOT_COMMENT_ID);
            } else {
              threadResolved = true;
            }
          }
          verdict = receiptKind === "fixed" ? "Fixed" : "Dismissed";
          const ledger = upsertVerificationThreadState(
            parseVerificationThreadLedger({}),
            ROOT_COMMENT_ID,
            { lastVerdict: receiptKind, lastHeadSha: HEAD_SHA, terminal: true },
          );
          assert.equal(
            parseVerificationThreadLedger(ledger).threads[String(ROOT_COMMENT_ID)]?.terminal,
            true,
          );
          trace.step(snapshot(), action.kind, [action.denied]);
          continue;
        }

        if (action.kind === "publish_still_open") {
          if (
            head !== "Fresh" ||
            hasReceipt() ||
            (verdict !== "Pending" && verdict !== "StillOpen")
          ) {
            continue;
          }
          if (threadResolved) {
            if (action.unresolveDenied) {
              resolutionDenied = true;
            } else {
              threadResolved = false;
            }
          }
          verdict = "StillOpen";
          trace.step(snapshot(), "publish_still_open", [action.unresolveDenied]);
          continue;
        }

        if (action.kind === "detect_stale_head") {
          if (head !== "Fresh" || (verdict !== "Pending" && verdict !== "StillOpen")) continue;
          const freshness = verificationHeadFreshness(HEAD_SHA, NEXT_SHA);
          assert.equal(freshness.kind, "stale");
          assert.deepEqual(STALE_VERIFICATION_RESULT.degradation, ["stale_head"]);
          head = "Stale";
          verdict = "StaleDegraded";
          trace.step(snapshot(), "detect_stale_head", []);
          continue;
        }

        if (action.kind === "trigger_reply" || action.kind === "trigger_thread_state") {
          if (intake.queuedCount() === 0 && intake.recentAutoTriggers() >= 4) {
            continue;
          }
          seq += 1;
          const priorRecent = intake.recentAutoTriggers();
          const priorQueued = intake.queuedCount();
          const log = createOperationLogger({ method: "POST", path: "/webhook" });
          await runDelivery(
            intake.pool,
            intake.boss,
            {
              features: {
                review: "auto",
                reviewCadence: "every_push",
                describe: "manual",
                verification: "auto",
                ask: "manual",
                reviewLabels: "off",
                commitStatus: false,
                titleRewrite: false,
              },
            },
            {
              kind: "verification_reply",
              headers: {
                delivery: `verif-${seq}`,
                event:
                  action.kind === "trigger_reply"
                    ? "pull_request_review_comment"
                    : "pull_request_review_thread",
                rawBody: Buffer.from(`{"seq":${seq},"kind":"${action.kind}"}`),
              },
              installationId: 1,
              owner: "acme",
              repo: "repo",
              prNumber: 7,
              triggerKind:
                action.kind === "trigger_reply"
                  ? "thread_reply"
                  : action.resolved
                    ? "thread_resolved"
                    : "thread_unresolved",
              targetThreadCommentId: ROOT_COMMENT_ID,
            },
            log,
          );
          const events = (log.getContext().events as Array<{ event?: string }> | undefined) ?? [];
          if (events.some((entry) => entry.event === "agent_work_coalesced")) {
            triggerOutcome = "Coalesced";
            assert.equal(priorQueued, 1);
          } else if (
            events.some((entry) => entry.event === "ignored_verification_reply_rate_limited")
          ) {
            triggerOutcome = "RateLimited";
          } else if (events.some((entry) => entry.event === "agent_work_enqueued")) {
            triggerOutcome = "Enqueued";
            if (priorRecent >= 2) {
              replyOverCap = true;
            }
          }
          trace.step(snapshot(), action.kind, []);
          continue;
        }

        if (action.kind === "claim_queued") {
          if (!intake.claimQueued()) continue;
          triggerOutcome = "Idle";
          trace.step(snapshot(), "claim_queued", []);
        }
      }

      assertConformsSync(trace, { spec: SPEC_PATH, model: "safe" });
    }).run({
      ...options,
      name: "verification-engine-conformance",
      testCommand: "npm run fuzz -- verification-engine",
    });
  },
};
