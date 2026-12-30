import { createWorkDefinitions } from "../../src/agentWork/worker.ts";
import {
  openInstallationSurface,
  productionInstallationSurface,
} from "../../src/agentWork/installationSurface.ts";
import { createPublishContext } from "../../src/agentWork/publishOnce.ts";
import type { PrRef } from "../../src/agentWork/types.ts";
import {
  runDelivery,
  type AutomatedPullRequestIntakeOpts,
  type CiStateFactInput,
} from "../../src/agentWork/intake/delivery.ts";
import type { Config } from "../../src/settings/index.ts";
import type { RequestLogger } from "../../src/evlog.ts";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import type { PgBoss, SendOptions } from "pg-boss";
import {
  loadRenderableHeadCi,
  requestHeadCiProjection,
} from "../../src/agentWork/prHeadCiState.ts";
import { createStartedBoss, ensureAgentQueues, stopBoss } from "../../src/agentWork/boss.ts";
import { executeCiProjectionJob } from "../../src/agentWork/executors/ciProjectionExecutor.ts";
import { listTerminalReviewsWithOpenOwnChecks } from "../../src/agentWork/workerHealth.ts";
import {
  asPrNumbers,
  loadPrHeadCiState,
  removePrNumbersForHead,
  scanProjectionRepairPending,
  storePrNumbersForHead,
  listProjectionRepairPendingHeads,
} from "../../src/agentWork/prHeadCiState.ts";
import {
  saveGithubCapabilityObservation,
  loadGithubCapabilityObservation,
  loadGithubCiSourceAvailability,
  recordGithubCiSourceRead,
  recordGithubCiSourceReads,
  changeGithubPreflightFailureCount,
  recordGithubCapabilityDenial,
} from "../../src/agentWork/installationSurface.ts";
import { getWorkItem } from "../../src/agentWork/workItemStateRepository.ts";
import { recordReviewCheckRun } from "../../src/agentWork/publishRecordRepository.ts";
import { loadVerificationThreadLedger } from "../../src/agentWork/verificationThreadLedger.ts";
import {
  clearVerificationFailureSignal,
  publishVerificationFailure,
} from "../../src/agent/verification/publishVerification.ts";
import { legacyFindingId, renderReceipt } from "../../src/review/findingMarker.ts";
import { availableInstallationCapabilities } from "../../src/github/installationCapabilities.ts";
import * as appAuth from "../../src/github/appAuth.ts";
import * as installationToken from "../../src/github/installationToken.ts";
import * as prSurface from "../../src/github/prSurface.ts";
import * as evlog from "../../src/evlog.ts";
import * as prWorkspace from "../../src/prWorkspace/localPrWorkspace.ts";
import * as verificationRun from "../../src/agent/verification/verificationRun.ts";
import type {
  CiProjectionJobData,
  JobCorrelation,
  QueueConfig,
  WebhookHeaders,
} from "../../src/agentWork/types.ts";
import type { CiSummaryAuthor } from "../../src/review/ci.ts";
import {
  canonicalizeCiCheckFacts,
  hashCiFacts,
  parseCiAuthoredCache,
  observedAtFromGithub,
  type CiCheckFact,
  type CiCheckRunSnapshot,
} from "../../src/review/ci.ts";
import { parseCiSummaryMarkerVersion, renderCiSummaryCell } from "../../src/review/ci.ts";
import { createFindingLedger } from "../../src/review/orchestrator/orchestratorTypes.ts";
import { tickProgressComment } from "../../src/review/orchestrator/orchestratorRun.ts";
import { publishSummaryForTest } from "../helpers/reviewPublishTestHelpers.ts";
import { makeReviewPayload } from "../helpers/reviewPayloadFactory.ts";
import { createReviewSummaryComment } from "../../src/review/publish/reviewPublish.ts";
import { renderReviewProgressComment } from "../../src/review/run/reviewRender.ts";
import { runMigrations } from "../../src/db/migrations.ts";
import { pgBossDb } from "../../src/db/postgres.ts";
import { createOperationLogger } from "../../src/evlog.ts";
import { createFakePrSurface } from "../helpers/fakePrSurface.ts";
import { isUnfencedSurface } from "../../src/agentWork/writeFence.ts";
import {
  ACK_QUEUE,
  CI_PROJECTION_DEBOUNCE_SECONDS,
  CI_PROJECTION_MAX_RETRIES,
  CI_PROJECTION_QUEUE,
  CI_PROJECTION_RETRY_MAX_DELAY_SECONDS,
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
  DESCRIPTION_QUEUE,
  REVIEW_CI_SUMMARY_INCOMPLETE,
  REVIEW_QUEUE,
  REVIEW_SUMMARY_SENTINEL,
  VERIFICATION_PUBLISH_LENS,
  VERIFICATION_QUEUE,
} from "../../src/settings/index.ts";
import { makeTestConfig } from "../helpers/config.ts";
import {
  deniedInstallationCapabilities,
  unknownInstallationCapabilities,
} from "../../src/github/installationCapabilities.ts";
import { makeVerificationWorkItem } from "../helpers/agentWorkItems.ts";
import {
  makeDurableJobMetadata,
  seedBotFindingThreads,
} from "../helpers/executorDurableHarness.ts";
import { hasDatabase, integrationPool } from "./db.ts";

async function alignToDebounceSlotStart(client: Pool | PoolClient, marginSeconds = 2) {
  const { rows } = await client.query<{ remaining: number | string }>(
    "SELECT 5 - mod(extract(epoch FROM clock_timestamp())::numeric, 5) AS remaining",
  );
  const remaining = Number(rows[0]?.remaining ?? 0);
  if (remaining < marginSeconds) {
    await client.query("SELECT pg_sleep($1)", [remaining + 0.05]);
  }
}

const OWNER = "ci-projection-it";
const REPO = "app";
const PR_NUMBER = 7;
const DATABASE_URL = process.env.DATABASE_URL!;
const cfg = makeTestConfig();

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

function headers(event: string, delivery: string): WebhookHeaders {
  return {
    event,
    delivery,
    rawBody: Buffer.from(JSON.stringify({ action: "completed", delivery })),
  };
}

function intakeLog() {
  return createOperationLogger({ method: "POST", path: "/webhooks" });
}

async function deleteQueueJobs(boss: PgBoss, queue: string) {
  const jobs = await boss.findJobs(queue, {});
  if (jobs.length > 0) {
    await boss.deleteJob(
      queue,
      jobs.map((job) => job.id),
    );
  }
}

function ciStateFact(overrides: Partial<CiCheckFact> = {}): CiCheckFact {
  return {
    name: "lint",
    source: "check_run",
    status: "completed",
    conclusion: "failure",
    url: "https://github.com/o/r/runs/1",
    external_id: null,
    app_id: 9,
    check_run_id: 77,
    observed_at: "2026-09-13T00:00:02.000Z",
    ...overrides,
  };
}

function stubCiAuthor(calls: unknown[]): CiSummaryAuthor {
  return async (input) => {
    calls.push(input);
    const name = input.checks.find((check) => check.failing)?.name ?? "lint";
    return {
      headline: `❌ authored ${name}`,
      failures: [{ name, reason: "oxfmt failed", fixHint: "run oxfmt" }],
    };
  };
}

function reviewCommentBody(
  headSha: string,
  version: number,
  workItemId: string,
  options?: { readonly actionPhrase?: string },
): string {
  const cell = renderCiSummaryCell(
    { status: "pending", headline: "⏳ Waiting for CI", failures: [] },
    headSha,
    version,
  );
  const action =
    options?.actionPhrase == null
      ? []
      : [
          "> [!NOTE]",
          `> No findings, ready to merge. <!-- pr-agent:ci-action fmt=1 -->${options.actionPhrase}<!-- /pr-agent:ci-action -->. All specialists ran with full coverage.`,
          "",
        ];
  return [
    REVIEW_SUMMARY_SENTINEL,
    "",
    ...action,
    `<table><tr><td><strong>CI</strong></td><td>${cell}</td></tr></table>`,
    "",
    `<!-- pr-agent:review-meta headSha=${headSha} lens=review stale=false -->`,
    `<!-- pr-agent:progress-revision workItemId=${workItemId} value=1 -->`,
  ].join("\n");
}

function checkRunSnapshot(
  overrides: Partial<CiCheckRunSnapshot> & Pick<CiCheckRunSnapshot, "id" | "name">,
): CiCheckRunSnapshot {
  return {
    status: "completed",
    conclusion: "success",
    htmlUrl: null,
    outputTitle: null,
    outputSummary: null,
    outputText: null,
    ...overrides,
  };
}

function getCiStatusCount(events: readonly { readonly kind: string }[]): number {
  return events.filter((event) => event.kind === "getCiStatus").length;
}

type QueryRecord = {
  readonly text: string;
  readonly values: readonly unknown[] | undefined;
};

function recordingPool(pool: Pool, statements: QueryRecord[]): Pool {
  const record = (text: unknown, values?: unknown) => {
    statements.push({
      text: typeof text === "string" ? text : JSON.stringify(text),
      values: Array.isArray(values) ? values : undefined,
    });
  };
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, property) {
        if (property === "query") {
          return (text: string, values?: unknown[]) => {
            record(text, values);
            return (
              target.query as unknown as (text: string, values?: unknown[]) => Promise<unknown>
            )(text, values);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return new Proxy(pool, {
    get(target, property) {
      if (property === "query") {
        return (text: string, values?: unknown[]) => {
          record(text, values);
          return (
            target.query as unknown as (text: string, values?: unknown[]) => Promise<unknown>
          )(text, values);
        };
      }
      if (property === "connect") {
        return async () => wrapClient(await target.connect());
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function sourceUpdateStatements(statements: readonly QueryRecord[]): QueryRecord[] {
  return statements.filter((entry) =>
    entry.text.includes("UPDATE github_head_ci_sources SET access = $6"),
  );
}

function batchedVersionStatements(statements: readonly QueryRecord[]): QueryRecord[] {
  return statements.filter((entry) =>
    entry.text.includes("UPDATE pr_head_ci_state SET version = version + $4"),
  );
}

describe.skipIf(!hasDatabase)("CI projection against real pg-boss (integration)", () => {
  let pool: Pool;
  let boss: PgBoss;

  beforeAll(async () => {
    pool = integrationPool();
    await runMigrations(pool);
    await pool.query("DELETE FROM webhook_events WHERE event_name = ANY($1::text[])", [
      ["workflow_run", "check_run", "pull_request"],
    ]);
    await pool.query("DELETE FROM webhook_event_replays WHERE webhook_event_id IS NULL");
    boss = await createStartedBoss(
      makeTestConfig({ runtime: { databaseUrl: DATABASE_URL, role: "web" } }),
    );
    await ensureAgentQueues(boss, queueConfig, pool);
    await deleteQueueJobs(boss, CI_PROJECTION_QUEUE);
  });

  afterAll(async () => {
    await stopBoss(boss, DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_SECONDS * 1000);
    await pool.end();
  });

  afterEach(async () => {
    await pool.query("DELETE FROM github_repository_capabilities WHERE owner = $1", [OWNER]);
    await pool.query("DELETE FROM webhook_events WHERE event_name = ANY($1::text[])", [
      ["workflow_run", "check_run", "pull_request"],
    ]);
    await pool.query("DELETE FROM webhook_event_replays WHERE webhook_event_id IS NULL");
    await pool.query("DELETE FROM agent_work_items WHERE owner = $1", [OWNER]);
    await pool.query(
      "DELETE FROM pr_actor_leases WHERE resource_key = $1 AND work_type IN ('verification', 'review')",
      [`${OWNER}/${REPO}#${PR_NUMBER}`],
    );
    await pool.query("DELETE FROM pr_head_ci_state WHERE owner = $1", [OWNER]);
    await deleteQueueJobs(boss, CI_PROJECTION_QUEUE);
    await deleteQueueJobs(boss, VERIFICATION_QUEUE);
    await deleteQueueJobs(boss, DESCRIPTION_QUEUE);
    await deleteQueueJobs(boss, REVIEW_QUEUE);
    await deleteQueueJobs(boss, ACK_QUEUE);
  });

  it("persists projector runtime denial and makes the next caller skip denied publication", async () => {
    const scope = { installationId: 9001, owner: OWNER, repo: REPO };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { pullRequestsRead: "available", commentsWrite: "available" },
      },
    });
    const create = vi
      .spyOn(productionInstallationSurface, "create")
      .mockImplementation(async (params) => {
        await params.capabilities?.deny("commentsWrite");
        throw new Error("Resource not accessible by integration");
      });
    try {
      const data = { kind: "ci_projection" as const, ...scope, headSha: "runtime-denial" };
      await expect(executeCiProjectionJob(cfg, pool, boss, data)).rejects.toThrow(
        "Resource not accessible",
      );
      expect((await loadGithubCapabilityObservation(pool, scope))?.capabilities.commentsWrite).toBe(
        "denied",
      );
      create.mockClear();
      await executeCiProjectionJob(cfg, pool, boss, { ...data });
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });

  it("refreshes a stored observation that never confirmed access before reusing it", async () => {
    const scope = { installationId: 9001, owner: OWNER, repo: REPO };
    const capabilityScope = { appId: cfg.github.appId, ...scope };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: unknownInstallationCapabilities(capabilityScope, "1"),
    });
    const preflight = vi
      .spyOn(productionInstallationSurface, "preflight")
      .mockResolvedValue({ observation: deniedInstallationCapabilities(capabilityScope, "2") });
    const create = vi.spyOn(productionInstallationSurface, "create");
    try {
      await executeCiProjectionJob(cfg, pool, boss, {
        kind: "ci_projection",
        ...scope,
        headSha: "capability-refresh",
      });
      expect(preflight).toHaveBeenCalledTimes(1);
      expect(await loadGithubCapabilityObservation(pool, scope)).toMatchObject({
        generation: 2,
        capabilities: { pullRequestsRead: "denied", commentsWrite: "denied" },
      });
      expect(create).not.toHaveBeenCalled();
    } finally {
      preflight.mockRestore();
      create.mockRestore();
    }
  });

  it("renders an unseeded head as waiting unless a CI source is denied", async () => {
    const headSha = "capability-unseeded";
    await pool.query(
      `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version)
       VALUES ($1, $2, $3, $4::jsonb, 'pending', 1)`,
      [
        OWNER,
        REPO,
        headSha,
        JSON.stringify(
          canonicalizeCiCheckFacts({
            lint: ciStateFact({ status: "in_progress", conclusion: null }),
          }),
        ),
      ],
    );
    const scope = { installationId: 9001, owner: OWNER, repo: REPO };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    const waiting = await loadRenderableHeadCi(pool, OWNER, REPO, headSha, 9001);
    expect(waiting).toEqual({
      summary: { status: "pending", headline: "⏳ Waiting for CI", failures: [] },
      version: (await loadPrHeadCiState(pool, OWNER, REPO, headSha))?.version,
    });
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 2,
        capabilities: { checksRead: "available", statusesRead: "denied" },
      },
    });
    const denied = await loadRenderableHeadCi(pool, OWNER, REPO, headSha, 9001);
    expect(denied.summary.headline).not.toBe("⏳ Waiting for CI");
    expect(denied.summary.permissionNote).toContain("Partial CI view");
  });

  it("clears a repair flag the projector cannot act on while comment access is denied", async () => {
    const headSha = "capability-repair-denied";
    await insertSeededHead(headSha, {}, "none", 1);
    await insertReviewWorkItem(headSha);
    await pool.query(
      `UPDATE pr_head_ci_state SET projection_repair_pending = true
        WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
      [OWNER, REPO, headSha],
    );
    const scope = { installationId: 9001, owner: OWNER, repo: REPO };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { pullRequestsRead: "available", commentsWrite: "denied" },
      },
    });
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    const createSurface = vi.fn(async () => fake.surface);
    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      { kind: "ci_projection", ...scope, headSha },
      { createSurface },
    );
    expect(createSurface).not.toHaveBeenCalled();
    expect((await loadPrHeadCiState(pool, OWNER, REPO, headSha))?.projectionRepairPending).toBe(
      false,
    );
    expect(
      (await listProjectionRepairPendingHeads(pool, 100)).map((head) => head.headSha),
    ).not.toContain(headSha);
  });

  it("keeps established denial through unknown metadata and fences runtime denial to that observation", async () => {
    const scope = { installationId: 9001, owner: OWNER, repo: REPO };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "denied", statusesRead: "available" },
      },
    });
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 2,
        capabilities: { checksRead: "unknown", statusesRead: "unknown" },
      },
    });
    expect(await loadGithubCapabilityObservation(pool, scope)).toMatchObject({
      generation: 2,
      capabilities: { checksRead: "denied", statusesRead: "unknown" },
    });
    expect(
      await recordGithubCapabilityDenial(pool, {
        ...scope,
        generation: 2,
        operation: "statusesRead",
      }),
    ).toBe(true);
    expect((await loadGithubCapabilityObservation(pool, scope))?.capabilities.statusesRead).toBe(
      "denied",
    );
  });

  it("fences durable preflight failure counters to the current lease", async () => {
    const workItemId = await insertReviewWorkItem("capability-preflight");
    await pool.query(
      `INSERT INTO pr_actor_leases (resource_key, work_type, work_item_id, lease_epoch, holder_id, expires_at)
       VALUES ($1, 'review', $2, 1, 'capability-test', now() + interval '1 minute')`,
      [`${OWNER}/${REPO}#${PR_NUMBER}`, workItemId],
    );
    expect(await changeGithubPreflightFailureCount(pool, { workItemId, leaseEpoch: 1 })).toBe(1);
    expect(
      await changeGithubPreflightFailureCount(pool, { workItemId, leaseEpoch: 1, reset: true }),
    ).toBe(0);
    await pool.query("UPDATE pr_actor_leases SET lease_epoch = 2 WHERE work_item_id = $1", [
      workItemId,
    ]);
    await expect(
      changeGithubPreflightFailureCount(pool, { workItemId, leaseEpoch: 1 }),
    ).rejects.toMatchObject({
      code: "agent_work.pr_actor_lease_lost",
    });
    const result = await pool.query<{ github_preflight_failure_count: number }>(
      "SELECT github_preflight_failure_count FROM agent_work_items WHERE id = $1",
      [workItemId],
    );
    expect(result.rows[0]?.github_preflight_failure_count).toBe(0);
  });

  it("retains scoped denial across restart and requires fresh listing after restoration", async () => {
    const headSha = "capability-restoration";
    await insertSeededHead(headSha, {}, "none", 1);
    const workItemId = await insertReviewWorkItem(headSha);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setHeadSha(headSha);
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [],
      legacyStatuses: [],
      checkRunsComplete: true,
    });
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId),
      501,
    );
    const job = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };
    const options = { createSurface: async () => fake.surface, author: stubCiAuthor([]) };
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "denied", statusesRead: "denied" },
      },
    });
    const denied = await loadGithubCiSourceAvailability(pool, scope);
    expect(denied.checks.access).toBe("denied");
    const restarted = await loadGithubCiSourceAvailability(pool, { ...scope });
    expect(restarted).toEqual(denied);
    expect(
      await recordGithubCiSourceRead(pool, {
        ...scope,
        source: "checks",
        generation: 1,
        access: "available",
        complete: true,
      }),
    ).toBe(false);
    expect((await loadGithubCiSourceAvailability(pool, scope)).checks.access).toBe("denied");
    const partial = await loadRenderableHeadCi(pool, OWNER, REPO, headSha, 9001);
    expect(partial.summary.status).toBe("unavailable");
    await executeCiProjectionJob(cfg, pool, boss, job, options);
    await executeCiProjectionJob(cfg, pool, boss, job, { ...options });
    expect(getCiStatusCount(fake.controls.events)).toBe(0);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toHaveLength(0);
    expect(fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).toContain(
      "Partial CI view",
    );
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 2,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: { generation: 1, capabilities: { checksRead: "denied" } },
    });
    const restored = await loadGithubCiSourceAvailability(pool, scope);
    expect(restored.checks).toMatchObject({ access: "available", listingRequired: true });
    expect((await loadRenderableHeadCi(pool, OWNER, REPO, headSha, 9001)).summary.status).toBe(
      "unavailable",
    );
    expect(
      await recordGithubCiSourceRead(pool, {
        ...scope,
        source: "checks",
        generation: 1,
        access: "available",
        complete: true,
      }),
    ).toBe(false);
    expect((await loadGithubCiSourceAvailability(pool, scope)).checks.listingRequired).toBe(true);
    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    expect((await loadRenderableHeadCi(pool, OWNER, REPO, headSha, 9001)).summary.status).toBe(
      "none",
    );
    expect(fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).toContain(
      "No CI checks on this head",
    );
    const completeVersion = (await loadPrHeadCiState(pool, OWNER, REPO, headSha))?.version;
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 3,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    expect((await loadPrHeadCiState(pool, OWNER, REPO, headSha))?.version).toBe(completeVersion);
    expect(
      await recordGithubCapabilityDenial(pool, {
        ...scope,
        generation: 3,
        operation: "checksRead",
      }),
    ).toBe(true);
    expect((await loadGithubCiSourceAvailability(pool, scope)).checks.access).toBe("denied");
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 4,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    expect(
      await recordGithubCapabilityDenial(pool, {
        ...scope,
        generation: 3,
        operation: "checksRead",
      }),
    ).toBe(false);
    expect((await loadGithubCiSourceAvailability(pool, scope)).checks.access).toBe("available");
    const otherInstallation = await loadGithubCiSourceAvailability(pool, {
      ...scope,
      installationId: 9002,
    });
    expect(otherInstallation.checks.access).toBe("unknown");
  });

  it("bounds unknown source refreshes durably and reopens them on a fresh observation", async () => {
    const headSha = "capability-unknown";
    await insertSeededHead(headSha, {}, "none", 1);
    await insertReviewWorkItem(headSha);
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    const getCiStatus = vi.fn(async () => ({
      checkRuns: [],
      legacyStatuses: [],
      checkRunsComplete: true,
      legacyStatusesComplete: false,
      sources: {
        checks: { access: "available" as const, complete: true },
        statuses: { access: "unknown" as const, complete: false },
      },
    }));
    const options = { createSurface: async () => ({ ...fake.surface, getCiStatus }) };
    const job = { ...scope, kind: "ci_projection" as const };
    for (let attempt = 0; attempt < 5; attempt++) {
      await executeCiProjectionJob(cfg, pool, boss, job, options);
      await deleteQueueJobs(boss, CI_PROJECTION_QUEUE);
    }
    expect(getCiStatus).toHaveBeenCalledTimes(3);
    expect((await loadRenderableHeadCi(pool, OWNER, REPO, headSha, 9001)).summary.status).toBe(
      "unavailable",
    );
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 2,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatus).toHaveBeenCalledTimes(4);
  });

  it("repairs stale scoped generations outside an observation fanout batch", async () => {
    const headSha = "capability-fanout";
    await insertSeededHead(headSha, {}, "none", 1);
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    await loadGithubCiSourceAvailability(pool, scope);
    await pool.query(
      "UPDATE pr_head_ci_state SET projection_repair_pending = false WHERE owner = $1",
      [OWNER],
    );
    await pool.query("UPDATE github_repository_capabilities SET generation = 2 WHERE owner = $1", [
      OWNER,
    ]);
    expect(await listProjectionRepairPendingHeads(pool, 10)).toContainEqual(
      expect.objectContaining({ owner: OWNER, repo: REPO, headSha, installationId: 9001 }),
    );
    expect((await loadGithubCiSourceAvailability(pool, scope)).generation).toBe(2);
  });

  it("re-reads source availability after concurrent denial during PR discovery", async () => {
    const headSha = "capability-concurrent-denial";
    await insertSeededHead(headSha, { lint: ciStateFact({ conclusion: "success" }) }, "passing", 1);
    const workItemId = await insertReviewWorkItem(headSha);
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    for (const source of ["checks", "statuses"] as const) {
      await recordGithubCiSourceRead(pool, {
        ...scope,
        source,
        generation: 1,
        access: "available",
        complete: true,
      });
    }
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setHeadSha(headSha);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId),
      501,
    );
    let discoveryEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      discoveryEntered = resolve;
    });
    let finishDiscovery!: () => void;
    const discoveryGate = new Promise<void>((resolve) => {
      finishDiscovery = resolve;
    });
    vi.spyOn(fake.surface, "listPullsForHead").mockImplementationOnce(async () => {
      discoveryEntered();
      await discoveryGate;
      return [{ number: PR_NUMBER }];
    });

    const projection = executeCiProjectionJob(
      cfg,
      pool,
      boss,
      { ...scope, kind: "ci_projection" },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );
    await entered;
    await recordGithubCapabilityDenial(pool, {
      ...scope,
      generation: 1,
      operation: "checksRead",
    });
    finishDiscovery();
    await projection;

    expect(fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).toContain(
      "Partial CI view",
    );
    expect(
      parseCiSummaryMarkerVersion(
        fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body ?? "",
      ),
    ).toBeGreaterThanOrEqual(2);
  });

  it("skips listing source-read writes when both sources are unchanged", async () => {
    const headSha = "list-skip-noop";
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 41,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pending }, "pending", 1);
    await insertReviewWorkItem(headSha);
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    await loadGithubCiSourceAvailability(pool, scope);
    await recordGithubCiSourceReads(pool, {
      ...scope,
      generation: 1,
      reads: [
        { source: "checks", access: "available", complete: true },
        { source: "statuses", access: "available", complete: true },
      ],
    });
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 41,
          name: "lint",
          status: "in_progress",
          conclusion: null,
          startedAt: "2026-09-13T00:00:05.000Z",
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    });
    const before = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    const statements: QueryRecord[] = [];
    await executeCiProjectionJob(
      cfg,
      recordingPool(pool, statements),
      boss,
      { ...scope, kind: "ci_projection" },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    expect(sourceUpdateStatements(statements)).toHaveLength(0);
    expect(batchedVersionStatements(statements)).toHaveLength(0);
    const after = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(after?.version).toBe(before?.version);
    const availability = await loadGithubCiSourceAvailability(pool, scope);
    expect(availability.checks).toMatchObject({ access: "available", listingRequired: false });
    expect(availability.statuses).toMatchObject({ access: "available", listingRequired: false });
  });

  it("batches both changed listing source reads into one version bump", async () => {
    const headSha = "list-batch-both";
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 42,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pending }, "pending", 1);
    await insertReviewWorkItem(headSha);
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    const initial = await loadGithubCiSourceAvailability(pool, scope);
    expect(initial.checks.listingRequired).toBe(true);
    expect(initial.statuses.listingRequired).toBe(true);
    const before = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 42,
          name: "lint",
          status: "in_progress",
          conclusion: null,
          startedAt: "2026-09-13T00:00:05.000Z",
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    });
    const statements: QueryRecord[] = [];
    await executeCiProjectionJob(
      cfg,
      recordingPool(pool, statements),
      boss,
      { ...scope, kind: "ci_projection" },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );
    expect(sourceUpdateStatements(statements)).toHaveLength(2);
    const versionUpdates = batchedVersionStatements(statements);
    expect(versionUpdates).toHaveLength(1);
    expect(versionUpdates[0]?.values?.[3]).toBe(2);
    const after = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(after?.version).toBe((before?.version ?? 0) + 2);
    const availability = await loadGithubCiSourceAvailability(pool, scope);
    expect(availability.checks).toMatchObject({ access: "available", listingRequired: false });
    expect(availability.statuses).toMatchObject({ access: "available", listingRequired: false });
  });

  it("records cold batched source reads with one sync version bump", async () => {
    const headSha = "list-batch-cold";
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    await insertSeededHead(headSha, {}, "none", 1);
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    const statements: QueryRecord[] = [];
    expect(
      await recordGithubCiSourceReads(recordingPool(pool, statements), {
        ...scope,
        generation: 1,
        reads: [
          { source: "checks", access: "available", complete: true },
          { source: "statuses", access: "available", complete: true },
        ],
      }),
    ).toBe(true);
    expect(statements.filter((entry) => entry.text === "BEGIN")).toHaveLength(1);
    expect(statements.filter((entry) => entry.text === "COMMIT")).toHaveLength(1);
    expect(sourceUpdateStatements(statements)).toHaveLength(2);
    const versionUpdates = batchedVersionStatements(statements);
    expect(versionUpdates).toHaveLength(1);
    expect(versionUpdates[0]?.values?.[3]).toBe(2);
    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.version).toBe(4);
    expect(row?.projectionRepairPending).toBe(true);
    const availability = await loadGithubCiSourceAvailability(pool, scope);
    expect(availability.checks).toMatchObject({ access: "available", listingRequired: false });
    expect(availability.statuses).toMatchObject({ access: "available", listingRequired: false });
  });

  it("writes an unchanged unknown source read without bumping version", async () => {
    const headSha = "list-unknown-no-bump";
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    await insertSeededHead(headSha, {}, "none", 1);
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "unknown", statusesRead: "available" },
      },
    });
    await loadGithubCiSourceAvailability(pool, scope);
    await recordGithubCiSourceRead(pool, {
      ...scope,
      source: "statuses",
      generation: 1,
      access: "available",
      complete: true,
    });
    const before = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    const getCiStatus = vi.fn(async () => ({
      checkRuns: [],
      legacyStatuses: [],
      checkRunsComplete: true,
      legacyStatusesComplete: true,
      sources: {
        checks: { access: "unknown" as const, complete: false },
        statuses: { access: "available" as const, complete: true },
      },
    }));
    const statements: QueryRecord[] = [];
    await executeCiProjectionJob(
      cfg,
      recordingPool(pool, statements),
      boss,
      { ...scope, kind: "ci_projection" },
      {
        createSurface: async () => ({ ...fake.surface, getCiStatus }),
        author: stubCiAuthor([]),
      },
    );
    expect(getCiStatus).toHaveBeenCalledTimes(1);
    const updates = sourceUpdateStatements(statements);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.values?.[4]).toBe("checks");
    expect(updates[0]?.values?.[5]).toBe("unknown");
    expect(batchedVersionStatements(statements)).toHaveLength(0);
    const after = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(after?.version).toBe(before?.version);
    const availability = await loadGithubCiSourceAvailability(pool, scope);
    expect(availability.checks).toMatchObject({
      access: "unknown",
      listingRequired: true,
      unknownReadCount: 1,
    });
    expect(availability.statuses).toMatchObject({ access: "available", listingRequired: false });
  });

  it("still writes an incomplete available listing after a concurrent clear", async () => {
    const headSha = "list-incomplete-rearm";
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 51,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pending }, "pending", 1);
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    await loadGithubCiSourceAvailability(pool, scope);
    await pool.query(
      `UPDATE github_head_ci_sources SET listing_required = false
        WHERE owner = $1 AND repo = $2 AND head_sha = $3 AND source = 'statuses'`,
      [OWNER, REPO, headSha],
    );
    const before = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    const getCiStatus = vi.fn(async () => {
      await pool.query(
        `UPDATE github_head_ci_sources SET listing_required = false
          WHERE owner = $1 AND repo = $2 AND head_sha = $3 AND source = 'checks'`,
        [OWNER, REPO, headSha],
      );
      return {
        checkRuns: [
          checkRunSnapshot({
            id: 51,
            name: "lint",
            status: "in_progress",
            conclusion: null,
            startedAt: "2026-09-13T00:00:05.000Z",
          }),
        ],
        checkRunsComplete: false,
        legacyStatuses: [],
        legacyStatusesComplete: true,
        sources: {
          checks: { access: "available" as const, complete: false },
          statuses: { access: "available" as const, complete: true },
        },
      };
    });
    const statements: QueryRecord[] = [];
    await executeCiProjectionJob(
      cfg,
      recordingPool(pool, statements),
      boss,
      { ...scope, kind: "ci_projection" },
      {
        createSurface: async () => ({ ...fake.surface, getCiStatus }),
        author: stubCiAuthor([]),
      },
    );
    expect(getCiStatus).toHaveBeenCalledTimes(1);
    const updates = sourceUpdateStatements(statements);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.values?.[4]).toBe("checks");
    const versionUpdates = batchedVersionStatements(statements);
    expect(versionUpdates).toHaveLength(1);
    expect(versionUpdates[0]?.values?.[3]).toBe(1);
    const after = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(after?.version).toBe((before?.version ?? 0) + 1);
    const availability = await loadGithubCiSourceAvailability(pool, scope);
    expect(availability.checks).toMatchObject({
      access: "available",
      listingRequired: true,
    });
    expect(availability.statuses).toMatchObject({ access: "available", listingRequired: false });
  });

  it("returns false for denied and generation-mismatched batched source reads", async () => {
    const headSha = "list-batch-denied";
    const scope = { installationId: 9001, owner: OWNER, repo: REPO, headSha };
    await insertSeededHead(headSha, {}, "none", 1);
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: {
        generation: 1,
        capabilities: { checksRead: "denied", statusesRead: "available" },
      },
    });
    await loadGithubCiSourceAvailability(pool, scope);
    const before = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(
      await recordGithubCiSourceReads(pool, {
        ...scope,
        generation: 1,
        reads: [{ source: "checks", access: "available", complete: true }],
      }),
    ).toBe(false);
    expect(
      await recordGithubCiSourceReads(pool, {
        ...scope,
        generation: 99,
        reads: [{ source: "statuses", access: "available", complete: true }],
      }),
    ).toBe(false);
    const after = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(after?.version).toBe(before?.version);
    const availability = await loadGithubCiSourceAvailability(pool, scope);
    expect(availability.checks).toMatchObject({ access: "denied", listingRequired: true });
    expect(availability.statuses).toMatchObject({ access: "available", listingRequired: true });
  });

  function factIn(
    checks: Readonly<Record<string, CiCheckFact>> | undefined,
    name: string,
    source?: CiCheckFact["source"],
  ) {
    return Object.values(checks ?? {}).find(
      (fact) => fact.name === name && (source == null || fact.source === source),
    );
  }

  async function insertSeededHead(
    headSha: string,
    checks: Record<string, CiCheckFact>,
    rollup: string,
    version: number,
  ) {
    await pool.query(
      `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version, seeded_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, now())`,
      [OWNER, REPO, headSha, JSON.stringify(canonicalizeCiCheckFacts(checks)), rollup, version],
    );
  }

  async function insertReviewWorkItem(headSha: string): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO agent_work_items (
         id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, review_lens, resource_key, attempt_count, payload
       )
       VALUES ($1, 'review', 'auto', 'running', $2, $3, $4, 9001, $5, 'review', $6, 0, '{}'::jsonb)`,
      [id, OWNER, REPO, PR_NUMBER, headSha, `${OWNER}/${REPO}#${PR_NUMBER}`],
    );
    return id;
  }

  async function webhookDecision(delivery: string): Promise<string | undefined> {
    const { rows } = await pool.query<{ processing_decision: string }>(
      "SELECT processing_decision FROM webhook_events WHERE delivery_id = $1",
      [delivery],
    );
    return rows[0]?.processing_decision;
  }

  it("enqueues one projection from workflow_run intake", async () => {
    const delivery = `ci-run-${randomUUID().slice(0, 8)}`;
    const headSha = "abc123def456";

    await applyCompletedRunCiIntake(
      boss,
      pool,
      headers("workflow_run", delivery),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        prNumbers: [42],
      },
      intakeLog(),
    );

    const { rows: events } = await pool.query<{ processing_decision: string }>(
      "SELECT processing_decision FROM webhook_events WHERE event_name = $1 AND delivery_id = $2",
      ["workflow_run", delivery],
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.processing_decision).toBe("ci_projection_enqueued");

    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toMatchObject({
      kind: "ci_projection",
      owner: OWNER,
      repo: REPO,
      headSha,
    });
  });

  it("enqueues one projection when workflow_run has no PR numbers", async () => {
    const delivery = `ci-run-empty-${randomUUID().slice(0, 8)}`;
    const headSha = "deadbeef0123456789abcdef0123456789abcdef";

    await applyCompletedRunCiIntake(
      boss,
      pool,
      headers("workflow_run", delivery),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        prNumbers: [],
      },
      intakeLog(),
    );

    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toMatchObject({
      kind: "ci_projection",
      owner: OWNER,
      repo: REPO,
      headSha,
    });
  });

  it("enqueues a projection from pull_request opened when the head is unseeded", async () => {
    const delivery = `ci-pr-open-${randomUUID().slice(0, 8)}`;
    const headSha = "11".repeat(20);

    await applyAutomatedPullRequestIntake(
      boss,
      pool,
      headers("pull_request", delivery),
      {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        installationId: 9001,
        headSha,
      },
      "opened",
      intakeLog(),
      cfg,
    );

    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toMatchObject({
      kind: "ci_projection",
      owner: OWNER,
      repo: REPO,
      headSha,
      webhookEventId: expect.any(String),
    });
    await expect(webhookDecision(delivery)).resolves.toBe("automated_review_enqueued");
  });

  it("does not enqueue a projection from pull_request opened when the head is already seeded", async () => {
    const delivery = `ci-pr-seeded-${randomUUID().slice(0, 8)}`;
    const headSha = "0e".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version, seeded_at)
       VALUES ($1, $2, $3, '{}'::jsonb, 'none', 1, now())`,
      [OWNER, REPO, headSha],
    );

    await applyAutomatedPullRequestIntake(
      boss,
      pool,
      headers("pull_request", delivery),
      {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        installationId: 9001,
        headSha,
      },
      "opened",
      intakeLog(),
      cfg,
    );

    await expect(boss.findJobs(CI_PROJECTION_QUEUE, {})).resolves.toHaveLength(0);
    await expect(webhookDecision(delivery)).resolves.toBe("automated_review_enqueued");
  });

  it.each(["trusted", "awaiting_approval", "awaiting_maintainer_approval"] as const)(
    "records approval-mode opened work for %s authors",
    async (authorTrust) => {
      const delivery = `ci-pr-approval-open-${randomUUID().slice(0, 8)}`;
      const approvalCfg = makeTestConfig({
        features: { ...cfg.features, review: "approval" },
      });

      await applyAutomatedPullRequestIntake(
        boss,
        pool,
        headers("pull_request", delivery),
        {
          owner: OWNER,
          repo: REPO,
          prNumber: PR_NUMBER,
          installationId: 9001,
          headSha: "a1".repeat(20),
        },
        "opened",
        intakeLog(),
        approvalCfg,
        { authorTrust },
      );

      await expect(webhookDecision(delivery)).resolves.toBe(
        authorTrust === "trusted" ? "automated_review_enqueued" : "review_awaiting_approval",
      );
      const { rows } = await pool.query<{ type: string }>(
        "SELECT type FROM agent_work_items WHERE owner = $1",
        [OWNER],
      );
      expect(rows.map((row) => row.type).toSorted()).toEqual(
        authorTrust === "trusted" ? ["description", "review"] : [],
      );
    },
  );

  it("records a review supersede request on synchronize in approval mode", async () => {
    const delivery = `ci-pr-approval-sync-${randomUUID().slice(0, 8)}`;
    const approvalCfg = makeTestConfig({
      features: { ...cfg.features, review: "approval" },
    });

    await applyAutomatedPullRequestIntake(
      boss,
      pool,
      headers("pull_request", delivery),
      {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        installationId: 9001,
        headSha: "a2".repeat(20),
      },
      "synchronize",
      intakeLog(),
      approvalCfg,
      { authorTrust: "trusted" },
    );

    await expect(webhookDecision(delivery)).resolves.toBe("automated_review_supersede_requested");
    const { rows } = await pool.query<{ type: string }>(
      "SELECT type FROM agent_work_items WHERE owner = $1",
      [OWNER],
    );
    expect(rows.map((row) => row.type)).toEqual(["verification"]);
  });

  it("enqueues a projection from pull_request opened when review is manual and the head is unseeded", async () => {
    const delivery = `ci-pr-manual-${randomUUID().slice(0, 8)}`;
    const headSha = "55".repeat(20);
    const manualCfg = makeTestConfig({
      features: { ...cfg.features, review: "manual", describe: "off", verification: "off" },
    });

    await applyAutomatedPullRequestIntake(
      boss,
      pool,
      headers("pull_request", delivery),
      {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        installationId: 9001,
        headSha,
      },
      "opened",
      intakeLog(),
      manualCfg,
    );

    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toMatchObject({
      kind: "ci_projection",
      owner: OWNER,
      repo: REPO,
      headSha,
      webhookEventId: expect.any(String),
    });
    await expect(webhookDecision(delivery)).resolves.toBe("ci_projection_enqueued");
  });

  it("records ignored_pull_request_opened when review is manual and the head is already seeded", async () => {
    const delivery = `ci-pr-manual-seeded-${randomUUID().slice(0, 8)}`;
    const headSha = "66".repeat(20);
    const manualCfg = makeTestConfig({
      features: { ...cfg.features, review: "manual", describe: "off", verification: "off" },
    });
    await pool.query(
      `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version, seeded_at)
       VALUES ($1, $2, $3, '{}'::jsonb, 'none', 1, now())`,
      [OWNER, REPO, headSha],
    );

    await applyAutomatedPullRequestIntake(
      boss,
      pool,
      headers("pull_request", delivery),
      {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        installationId: 9001,
        headSha,
      },
      "opened",
      intakeLog(),
      manualCfg,
    );

    await expect(boss.findJobs(CI_PROJECTION_QUEUE, {})).resolves.toHaveLength(0);
    await expect(webhookDecision(delivery)).resolves.toBe("ignored_pull_request_opened");
  });

  it("does not enqueue a projection from pull_request labeled", async () => {
    const delivery = `ci-pr-label-${randomUUID().slice(0, 8)}`;
    const headSha = "22".repeat(20);

    await applyAutomatedPullRequestIntake(
      boss,
      pool,
      headers("pull_request", delivery),
      {
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        installationId: 9001,
        headSha,
      },
      "labeled",
      intakeLog(),
      cfg,
    );

    await expect(boss.findJobs(CI_PROJECTION_QUEUE, {})).resolves.toHaveLength(0);
    await expect(webhookDecision(delivery)).resolves.toBe("ignored_pull_request_labeled");
  });

  it("enqueues a projection after a claim-time write when the head is unseeded", async () => {
    const headSha = "33".repeat(20);

    await requestHeadCiProjection(
      boss,
      { installationId: 9001, owner: OWNER, repo: REPO, headSha },
      { kind: "when_due", pool, renderedVersion: 0 },
    );

    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toMatchObject({
      kind: "ci_projection",
      owner: OWNER,
      repo: REPO,
      headSha,
    });
  });

  it("enqueues a projection after a claim-time write when the row exists and seeded_at is null", async () => {
    const headSha = "0f".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version)
       VALUES ($1, $2, $3, '{}'::jsonb, 'none', 0)`,
      [OWNER, REPO, headSha],
    );

    await requestHeadCiProjection(
      boss,
      { installationId: 9001, owner: OWNER, repo: REPO, headSha },
      { kind: "when_due", pool, renderedVersion: 0 },
    );

    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toMatchObject({
      kind: "ci_projection",
      owner: OWNER,
      repo: REPO,
      headSha,
    });
  });

  it("does not enqueue after a claim-time write when the head is seeded and the version matches", async () => {
    const headSha = "44".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version, seeded_at)
       VALUES ($1, $2, $3, '{}'::jsonb, 'none', 2, now())`,
      [OWNER, REPO, headSha],
    );

    await requestHeadCiProjection(
      boss,
      { installationId: 9001, owner: OWNER, repo: REPO, headSha },
      { kind: "when_due", pool, renderedVersion: 2 },
    );

    await expect(boss.findJobs(CI_PROJECTION_QUEUE, {})).resolves.toHaveLength(0);
  });

  it("writes pr_head_ci_state and enqueues a debounced projection", async () => {
    const delivery = `ci-state-${randomUUID().slice(0, 8)}`;
    const headSha = "cafebabe0123456789abcdef0123456789abcdef";
    const fact = ciStateFact();

    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", delivery),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact,
      },
      intakeLog(),
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row).not.toBeNull();
    expect(row?.version).toBe(1);
    expect(row?.rollup).toBe("failing");
    expect(factIn(row?.checks, "lint")?.conclusion).toBe("failure");

    const { rows: events } = await pool.query<{ id: string; processing_decision: string }>(
      "SELECT id, processing_decision FROM webhook_events WHERE delivery_id = $1",
      [delivery],
    );
    expect(events[0]?.processing_decision).toBe("ci_state_applied");

    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.data).toMatchObject({
      kind: "ci_projection",
      owner: OWNER,
      repo: REPO,
      headSha,
      webhookEventId: events[0]!.id,
      delivery,
      correlations: [{ webhookEventId: events[0]!.id, delivery }],
    });
  });

  it.each([
    ["check_run", "status"],
    ["status", "check_run"],
  ] as const)("retains same-named facts when %s arrives before %s", async (first, second) => {
    const headSha = randomUUID().replaceAll("-", "");
    const facts = {
      check_run: ciStateFact({
        name: "lint",
        conclusion: "success",
        observed_at: "2026-09-13T00:00:02.000Z",
      }),
      status: ciStateFact({
        name: "lint",
        source: "status",
        status: "failure",
        conclusion: null,
        url: null,
        external_id: null,
        app_id: null,
        check_run_id: null,
        observed_at: "2026-09-13T00:00:01.000Z",
      }),
    };
    for (const source of [first, second]) {
      await applyCiStateIntake(
        boss,
        pool,
        headers(source, `ci-collision-${source}-${randomUUID().slice(0, 8)}`),
        {
          installationId: 9001,
          owner: OWNER,
          repo: REPO,
          headSha,
          fact: facts[source],
        },
        intakeLog(),
      );
    }

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    const lintFacts = Object.values(row?.checks ?? {}).filter((fact) => fact.name === "lint");
    expect(lintFacts).toHaveLength(2);
    expect(factIn(row?.checks, "lint", "check_run")?.conclusion).toBe("success");
    expect(factIn(row?.checks, "lint", "status")?.status).toBe("failure");
    expect(row?.rollup).toBe("failing");
  });

  it("retains both coalesced fact deliveries and renders the actual absorbing job", async () => {
    const headSha = randomUUID().replaceAll("-", "");
    const deliveries = [randomUUID(), randomUUID()];
    const data = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };
    const observer = await pool.connect();
    const originalSend = boss.sendDebounced.bind(boss);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstPid: number | undefined;
    const sends: Array<{ delivery?: string; id: string | null; slot: number }> = [];
    const spy = vi
      .spyOn(boss, "sendDebounced")
      .mockImplementation(
        async (
          name: string,
          payload: object | null,
          options: SendOptions | null,
          seconds: number,
          key?: string,
        ) => {
          const id = await originalSend(name, payload, options, seconds, key);
          if (name === CI_PROJECTION_QUEUE && options?.db) {
            const meta = await options.db.executeSql(
              "SELECT pg_backend_pid() AS pid, floor(extract(epoch FROM now()) / 5)::int AS slot",
            );
            const identity = payload as CiProjectionJobData;
            sends.push({ delivery: identity.delivery, id, slot: meta.rows[0].slot });
            if (identity.delivery === deliveries[0]) {
              firstPid = meta.rows[0].pid;
              await firstGate;
            }
          }
          return id;
        },
      );
    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    let workItemId: string | undefined;
    try {
      await alignToDebounceSlotStart(observer);
      await requestHeadCiProjection(boss, data, { kind: "debounced" });
      const setup = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
      expect(setup).toHaveLength(1);
      const setupJob = setup[0];
      first = applyCiStateIntake(
        boss,
        pool,
        headers("check_run", deliveries[0]!),
        { ...data, fact: ciStateFact() },
        intakeLog(),
      );
      void first.catch(() => undefined);
      await expect.poll(() => firstPid, { timeout: 2000 }).toBeDefined();
      second = applyCiStateIntake(
        boss,
        pool,
        headers("check_run", deliveries[1]!),
        { ...data, fact: ciStateFact({ name: "test", check_run_id: 88, conclusion: "success" }) },
        intakeLog(),
      );
      void second.catch(() => undefined);
      await expect
        .poll(
          async () =>
            (
              await observer.query<{ blocked: boolean }>(
                "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked",
                [firstPid],
              )
            ).rows[0]!.blocked,
          { timeout: 2000 },
        )
        .toBe(true);
      releaseFirst();
      await Promise.all([first, second]);
      expect(sends).toHaveLength(2);
      expect(sends[0]!.id).not.toBeNull();
      expect(sends[1]!.id).toBeNull();
      expect(sends[1]!.slot).toBe(sends[0]!.slot);
      const jobs = await boss.findJobs<CiProjectionJobData & { correlations: JobCorrelation[] }>(
        CI_PROJECTION_QUEUE,
        {},
      );
      expect(jobs).toHaveLength(2);
      const absorbing = jobs.find((job) => job.id === sends[0]!.id)!;
      expect(jobs.find((job) => job.id === setupJob!.id)?.data).toEqual(setupJob!.data);
      const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
      expect(row?.version).toBe(2);
      expect(factIn(row?.checks, "lint")?.conclusion).toBe("failure");
      expect(factIn(row?.checks, "test")?.conclusion).toBe("success");
      const events = await pool.query<{ id: string; delivery_id: string }>(
        "SELECT id, delivery_id FROM webhook_events WHERE delivery_id = ANY($1::text[])",
        [deliveries],
      );
      expect(events.rows).toHaveLength(2);
      expect(absorbing.data.correlations).toHaveLength(2);
      expect(absorbing.data.correlations).toEqual(
        expect.arrayContaining(
          events.rows.map((event) => ({ webhookEventId: event.id, delivery: event.delivery_id })),
        ),
      );
      expect(absorbing.data.delivery).toBe(deliveries[0]);

      workItemId = await insertReviewWorkItem(headSha);
      const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
      fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
      fake.controls.setProgressComment(
        REVIEW_SUMMARY_SENTINEL,
        reviewCommentBody(headSha, 0, workItemId),
        653,
      );
      const authored: unknown[] = [];
      await executeCiProjectionJob(cfg, pool, boss, absorbing.data, {
        createSurface: async () => fake.surface,
        author: stubCiAuthor(authored),
      });
      const projected = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
      expect(projected?.version).toBe(3);
      expect(factIn(projected?.checks, "lint")?.conclusion).toBe("failure");
      expect(factIn(projected?.checks, "test")?.conclusion).toBe("success");
      expect(authored).toHaveLength(1);
      const body = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body ?? "";
      expect(parseCiSummaryMarkerVersion(body)).toBe(3);
      expect(body).toContain("authored lint");
      expect(body).toContain(`head=${headSha}`);
    } finally {
      releaseFirst();
      await Promise.allSettled([first, second].filter((run) => run !== undefined));
      spy.mockRestore();
      observer.release();
      const jobs = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
      const ids = jobs
        .filter(
          (job) =>
            job.data.owner === OWNER && job.data.repo === REPO && job.data.headSha === headSha,
        )
        .map((job) => job.id);
      if (ids.length) await boss.deleteJob(CI_PROJECTION_QUEUE, ids);
      if (workItemId) await pool.query("DELETE FROM agent_work_items WHERE id = $1", [workItemId]);
      await pool.query("DELETE FROM webhook_events WHERE delivery_id = ANY($1::text[])", [
        deliveries,
      ]);
      await pool.query(
        "DELETE FROM pr_head_ci_state WHERE owner = $1 AND repo = $2 AND head_sha = $3",
        [OWNER, REPO, headSha],
      );
    }
  });

  it("atomically retains two overlapping completed-run appenders after both real sends return null", async () => {
    const headSha = randomUUID().replaceAll("-", "");
    const deliveries: string[] = [randomUUID(), randomUUID(), randomUUID()];
    const data = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
      prNumbers: [],
    };
    const observer = await pool.connect();
    const bClient = await pool.connect();
    const cClient = await pool.connect();
    const originalSend = boss.sendDebounced.bind(boss);
    let releaseB!: () => void;
    let releaseC!: () => void;
    let releaseCommit!: () => void;
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const gateC = new Promise<void>((resolve) => {
      releaseC = resolve;
    });
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const arrivals: Array<{ delivery?: string; id: string | null; pid: number; slot: number }> = [];
    const bothArrived = (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    })();
    let bAtCommit = false;
    let querySpy: { mockRestore(): void } | undefined;
    let connectSpy: { mockRestore(): void } | undefined;
    const sendSpy = vi
      .spyOn(boss, "sendDebounced")
      .mockImplementation(
        async (
          name: string,
          payload: object | null,
          options: SendOptions | null,
          seconds: number,
          key?: string,
        ) => {
          const id = await originalSend(name, payload, options, seconds, key);
          const identity = payload as CiProjectionJobData;
          if (options?.db && deliveries.slice(1).includes(identity.delivery ?? "")) {
            const result = await options.db.executeSql(
              "SELECT pg_backend_pid() AS pid, floor(extract(epoch FROM now()) / 5)::int AS slot",
            );
            arrivals.push({ delivery: identity.delivery, id, ...result.rows[0] });
            if (arrivals.length === 2) bothArrived.resolve();
            await (identity.delivery === deliveries[1] ? gateB : gateC);
          }
          return id;
        },
      );
    let b: Promise<void> | undefined;
    let c: Promise<void> | undefined;
    try {
      await alignToDebounceSlotStart(observer);
      await requestHeadCiProjection(boss, data, { kind: "debounced" });
      await applyCompletedRunCiIntake(
        boss,
        pool,
        headers("workflow_run", deliveries[0]!),
        data,
        intakeLog(),
      );
      const before = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
      expect(before).toHaveLength(2);
      const absorbingId = before.find((job) => job.data.delivery === deliveries[0])!.id;
      const query = bClient.query.bind(bClient);
      querySpy = vi
        .spyOn(bClient, "query")
        .mockImplementation(async (...args: Parameters<typeof bClient.query>) => {
          if (args[0] === "COMMIT") {
            bAtCommit = true;
            await commitGate;
          }
          return query(...args);
        });
      connectSpy = vi
        .spyOn(pool, "connect")
        .mockImplementationOnce(async () => bClient)
        .mockImplementationOnce(async () => cClient);
      b = applyCompletedRunCiIntake(
        boss,
        pool,
        headers("workflow_run", deliveries[1]!),
        data,
        intakeLog(),
      );
      c = applyCompletedRunCiIntake(
        boss,
        pool,
        headers("check_suite", deliveries[2]!),
        data,
        intakeLog(),
      );
      void b.catch(() => undefined);
      void c.catch(() => undefined);
      await bothArrived.promise;
      expect(arrivals.map((arrival) => arrival.id)).toEqual([null, null]);
      expect(arrivals[0]!.slot).toBe(arrivals[1]!.slot);
      releaseB();
      await expect.poll(() => bAtCommit, { timeout: 2000 }).toBe(true);
      releaseC();
      const bPid = arrivals.find((arrival) => arrival.delivery === deliveries[1])!.pid;
      const cPid = arrivals.find((arrival) => arrival.delivery === deliveries[2])!.pid;
      await expect
        .poll(
          async () =>
            (
              await observer.query<{ blocked: boolean }>(
                "SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked",
                [bPid, cPid],
              )
            ).rows[0]!.blocked,
          { timeout: 2000 },
        )
        .toBe(true);
      releaseCommit();
      await Promise.all([b, c]);
      const jobs = await boss.findJobs<CiProjectionJobData & { correlations: JobCorrelation[] }>(
        CI_PROJECTION_QUEUE,
        {},
      );
      expect(jobs).toHaveLength(2);
      const absorbing = jobs.find((job) => job.id === absorbingId)!;
      const events = await pool.query<{ id: string; delivery_id: string }>(
        "SELECT id, delivery_id FROM webhook_events WHERE delivery_id = ANY($1::text[])",
        [deliveries],
      );
      expect(events.rows).toHaveLength(3);
      expect(absorbing.data.correlations).toHaveLength(3);
      expect(absorbing.data.correlations).toEqual(
        expect.arrayContaining(
          events.rows.map((event) => ({ webhookEventId: event.id, delivery: event.delivery_id })),
        ),
      );
      expect(absorbing.data.delivery).toBe(deliveries[0]);
    } finally {
      releaseB();
      releaseC();
      releaseCommit();
      await Promise.allSettled([b, c].filter((run) => run !== undefined));
      sendSpy.mockRestore();
      querySpy?.mockRestore();
      connectSpy?.mockRestore();
      if (!b) bClient.release();
      if (!c) cClient.release();
      observer.release();
      const jobs = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
      const ids = jobs
        .filter(
          (job) =>
            job.data.owner === OWNER && job.data.repo === REPO && job.data.headSha === headSha,
        )
        .map((job) => job.id);
      if (ids.length) await boss.deleteJob(CI_PROJECTION_QUEUE, ids);
      await pool.query("DELETE FROM webhook_events WHERE delivery_id = ANY($1::text[])", [
        deliveries,
      ]);
      await pool.query(
        "DELETE FROM pr_head_ci_state WHERE owner = $1 AND repo = $2 AND head_sha = $3",
        [OWNER, REPO, headSha],
      );
    }
  });

  it.each(["legacy", "uncorrelated", "active", "completed", "failed"] as const)(
    "attributes absorption on a %s target without changing unrelated jobs or repeating identities",
    async (variant) => {
      const headSha = randomUUID().replaceAll("-", "");
      const delivery = randomUUID();
      const prior = { webhookEventId: randomUUID(), delivery: randomUUID() };
      const data = {
        kind: "ci_projection" as const,
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      };
      const client = await pool.connect();
      const ids: string[] = [];
      const send = boss.sendDebounced.bind(boss);
      const results: Array<string | null> = [];
      const spy = vi
        .spyOn(boss, "sendDebounced")
        .mockImplementation(
          async (
            name: string,
            payload: object | null,
            options: SendOptions | null,
            seconds: number,
            key?: string,
          ) => {
            const id = await send(name, payload, options, seconds, key);
            if ((payload as CiProjectionJobData).delivery === delivery) results.push(id);
            return id;
          },
        );
      let committed = false;
      try {
        await alignToDebounceSlotStart(client);
        await client.query("BEGIN");
        const key = `${OWNER}/${REPO}:${headSha}`;
        ids.push(
          (await boss.sendDebounced(CI_PROJECTION_QUEUE, data, { db: pgBossDb(client) }, 5, key))!,
        );
        const targetId = (await boss.sendDebounced(
          CI_PROJECTION_QUEUE,
          { ...data, ...(variant === "uncorrelated" ? {} : prior) },
          { db: pgBossDb(client), retryLimit: 0 },
          5,
          key,
        ))!;
        ids.push(targetId);
        for (const other of [
          { ...data, headSha: `${headSha}-other` },
          { ...data, repo: `${REPO}-other` },
          { ...data, installationId: 9002, headSha: `${headSha}-installation` },
        ]) {
          ids.push(
            (await boss.sendDebounced(
              CI_PROJECTION_QUEUE,
              other,
              { db: pgBossDb(client) },
              5,
              `${other.owner}/${other.repo}:${other.headSha}`,
            ))!,
          );
        }
        ids.push(
          (await boss.send(CI_PROJECTION_QUEUE, data, {
            db: pgBossDb(client),
            singletonKey: `${key}:deferred`,
            singletonSeconds: 5,
          }))!,
        );
        await client.query("COMMIT");
        committed = true;
        if (variant === "active" || variant === "completed" || variant === "failed") {
          await client.query(
            "UPDATE pgboss.job SET start_after = now(), priority = 1000 WHERE id = $1 AND name = $2",
            [targetId, CI_PROJECTION_QUEUE],
          );
          const fetched = await boss.fetch(CI_PROJECTION_QUEUE, { batchSize: 1 });
          expect(fetched[0]?.id).toBe(targetId);
          if (variant === "completed") await boss.complete(CI_PROJECTION_QUEUE, targetId);
          if (variant === "failed")
            await boss.fail(CI_PROJECTION_QUEUE, targetId, { message: "test terminal target" });
        }
        const before = (
          await client.query<{
            id: string;
            data: unknown;
            state: string;
            start_after: Date;
            singleton_on: Date;
          }>(
            "SELECT id, data, state, start_after, singleton_on FROM pgboss.job WHERE id = ANY($1::uuid[]) ORDER BY id",
            [ids],
          )
        ).rows;
        expect(before.find((job) => job.id === targetId)?.state).toBe(
          variant === "legacy" || variant === "uncorrelated" ? "created" : variant,
        );
        await applyCompletedRunCiIntake(
          boss,
          pool,
          headers("check_suite", delivery),
          { ...data, prNumbers: [] },
          intakeLog(),
        );
        expect(results).toEqual([null]);
        const event = (
          await client.query<{ id: string }>(
            "SELECT id FROM webhook_events WHERE delivery_id = $1",
            [delivery],
          )
        ).rows[0];
        const correlation = { webhookEventId: event!.id, delivery };
        await client.query("BEGIN");
        await expect(
          requestHeadCiProjection(boss, { ...data, ...correlation }, { kind: "intake", client }),
        ).resolves.toBe("already_present");
        await client.query("COMMIT");
        await applyCompletedRunCiIntake(
          boss,
          pool,
          headers("check_suite", delivery),
          { ...data, prNumbers: [] },
          intakeLog(),
        );
        const expected = variant === "uncorrelated" ? [correlation] : [prior, correlation];
        if (variant === "legacy") {
          const sameDelivery = { webhookEventId: randomUUID(), delivery };
          const forwarded = { ...data, ...correlation, correlations: [sameDelivery, {}, prior] };
          await client.query("BEGIN");
          await expect(
            requestHeadCiProjection(boss, forwarded, { kind: "intake", client }),
          ).resolves.toBe("already_present");
          await client.query("COMMIT");
          expected.push(sameDelivery);
        }
        const after = (
          await client.query<{
            id: string;
            data: CiProjectionJobData & { correlations: JobCorrelation[] };
            state: string;
            start_after: Date;
            singleton_on: Date;
          }>(
            "SELECT id, data, state, start_after, singleton_on FROM pgboss.job WHERE id = ANY($1::uuid[]) ORDER BY id",
            [ids],
          )
        ).rows;
        expect(after).toHaveLength(ids.length);
        expect(after.filter((job) => job.id !== targetId)).toEqual(
          before.filter((job) => job.id !== targetId),
        );
        const target = after.find((job) => job.id === targetId)!;
        const oldTarget = before.find((job) => job.id === targetId)!;
        expect({ ...target, data: oldTarget.data }).toEqual(oldTarget);
        expect(target.data.correlations).toHaveLength(expected.length);
        expect(target.data.correlations).toEqual(expect.arrayContaining(expected));
        expect(target.data.delivery).toBe(variant === "uncorrelated" ? undefined : prior.delivery);
      } finally {
        spy.mockRestore();
        await client.query("ROLLBACK");
        client.release();
        if (ids.length && committed) await boss.deleteJob(CI_PROJECTION_QUEUE, ids);
        await pool.query("DELETE FROM webhook_delivery_duplicates WHERE delivery_id = $1", [
          delivery,
        ]);
        await pool.query("DELETE FROM webhook_events WHERE delivery_id = $1", [delivery]);
        await pool.query(
          "DELETE FROM pr_head_ci_state WHERE owner = $1 AND repo = $2 AND head_sha = $3",
          [OWNER, REPO, headSha],
        );
      }
    },
  );

  it.each(["update_failure", "missing_target", "foreign_installation"] as const)(
    "rolls back fact, event and replay reservation on %s and accepts a retry",
    async (variant) => {
      const headSha = randomUUID().replaceAll("-", "");
      const deliveries = [randomUUID(), randomUUID()];
      const data = {
        kind: "ci_projection" as const,
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      };
      const request = headers("check_run", deliveries[1]!);
      const fingerprint = createHash("sha256").update(request.rawBody).digest("hex");
      const client = await pool.connect();
      const query = client.query.bind(client);
      const send = boss.sendDebounced.bind(boss);
      let querySpy: { mockRestore(): void } | undefined;
      let connectSpy: { mockRestore(): void } | undefined;
      let deletedTarget: string | undefined;
      const sendSpy = vi
        .spyOn(boss, "sendDebounced")
        .mockImplementation(
          async (
            name: string,
            payload: object | null,
            options: SendOptions | null,
            seconds: number,
            key?: string,
          ) => {
            const id = await send(name, payload, options, seconds, key);
            if ((payload as CiProjectionJobData).delivery === deliveries[1]) {
              expect(id).toBeNull();
              if (variant === "missing_target") {
                const target = (
                  await query<{ id: string }>(
                    "SELECT id FROM pgboss.job WHERE name = $1 AND data->>'delivery' = $2",
                    [CI_PROJECTION_QUEUE, deliveries[0]],
                  )
                ).rows[0];
                deletedTarget = target!.id;
                await query("DELETE FROM pgboss.job WHERE name = $1 AND id = $2", [
                  CI_PROJECTION_QUEUE,
                  target!.id,
                ]);
              }
            }
            return id;
          },
        );
      try {
        await alignToDebounceSlotStart(client);
        await requestHeadCiProjection(boss, data, { kind: "debounced" });
        await applyCiStateIntake(
          boss,
          pool,
          headers("check_run", deliveries[0]!),
          { ...data, fact: ciStateFact() },
          intakeLog(),
        );
        if (variant === "foreign_installation") {
          await client.query(
            "UPDATE pgboss.job SET data = jsonb_set(data, '{installationId}', '9002'::jsonb) WHERE name = $1 AND data->>'delivery' = $2",
            [CI_PROJECTION_QUEUE, deliveries[0]],
          );
        }
        const before = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
        const priorJobs = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
        connectSpy = vi.spyOn(pool, "connect").mockImplementationOnce(async () => client);
        if (variant === "update_failure") {
          querySpy = vi
            .spyOn(client, "query")
            .mockImplementation((...args: Parameters<typeof client.query>) => {
              if (typeof args[0] === "string" && /UPDATE\s+pgboss\.job/i.test(args[0])) {
                return Promise.reject(new Error("injected attribution update failure"));
              }
              return query(...args);
            });
        }
        await expect(
          applyCiStateIntake(
            boss,
            pool,
            request,
            {
              ...data,
              fact: ciStateFact({ name: "test", check_run_id: 88, conclusion: "success" }),
            },
            intakeLog(),
          ),
        ).rejects.toThrow(
          variant === "update_failure" ? "injected attribution update failure" : "correlation",
        );
        querySpy?.mockRestore();
        connectSpy.mockRestore();
        sendSpy.mockRestore();
        expect(await loadPrHeadCiState(pool, OWNER, REPO, headSha)).toEqual(before);
        expect(
          (
            await pool.query("SELECT id FROM webhook_events WHERE delivery_id = $1", [
              deliveries[1],
            ])
          ).rows,
        ).toEqual([]);
        expect(
          (
            await pool.query(
              "SELECT body_sha256 FROM webhook_event_replays WHERE body_sha256 = $1",
              [fingerprint],
            )
          ).rows,
        ).toEqual([]);
        expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual(priorJobs);
        if (variant === "missing_target") expect(deletedTarget).toBeDefined();
        if (variant === "foreign_installation") {
          await pool.query(
            "UPDATE pgboss.job SET data = jsonb_set(data, '{installationId}', '9001'::jsonb) WHERE name = $1 AND data->>'delivery' = $2",
            [CI_PROJECTION_QUEUE, deliveries[0]],
          );
        }
        await applyCiStateIntake(
          boss,
          pool,
          request,
          { ...data, fact: ciStateFact({ name: "test", check_run_id: 88, conclusion: "success" }) },
          intakeLog(),
        );
        expect((await loadPrHeadCiState(pool, OWNER, REPO, headSha))?.version).toBe(2);
        const jobs = await boss.findJobs<CiProjectionJobData & { correlations: JobCorrelation[] }>(
          CI_PROJECTION_QUEUE,
          {},
        );
        const absorbing = jobs.find((job) => job.data.delivery === deliveries[0])!;
        expect(absorbing.data.correlations).toHaveLength(2);
        expect(absorbing.data.correlations.map((identity) => identity.delivery)).toEqual(
          expect.arrayContaining(deliveries),
        );
      } finally {
        querySpy?.mockRestore();
        connectSpy?.mockRestore();
        sendSpy.mockRestore();
        if (!connectSpy) client.release();
        const jobs = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
        const ids = jobs
          .filter(
            (job) =>
              job.data.owner === OWNER && job.data.repo === REPO && job.data.headSha === headSha,
          )
          .map((job) => job.id);
        if (ids.length) await boss.deleteJob(CI_PROJECTION_QUEUE, ids);
        await pool.query("DELETE FROM webhook_events WHERE delivery_id = ANY($1::text[])", [
          deliveries,
        ]);
        await pool.query(
          "DELETE FROM pr_head_ci_state WHERE owner = $1 AND repo = $2 AND head_sha = $3",
          [OWNER, REPO, headSha],
        );
      }
    },
  );

  it("rejects an older observation and does not enqueue another projection", async () => {
    const headSha = "feedbeef0123456789abcdef0123456789abcdef";
    const newer = ciStateFact({
      conclusion: "failure",
      observed_at: "2026-09-13T00:00:05.000Z",
    });
    const older = ciStateFact({
      conclusion: "success",
      observed_at: "2026-09-13T00:00:01.000Z",
    });

    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-state-new-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: newer,
      },
      intakeLog(),
    );
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-state-old-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: older,
      },
      intakeLog(),
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.version).toBe(1);
    expect(factIn(row?.checks, "lint")?.conclusion).toBe("failure");
    await expect(boss.findJobs(CI_PROJECTION_QUEUE, {})).resolves.toHaveLength(1);
  });

  it("interleaves a tick and a projection and keeps the newest v", async () => {
    const headSha = "aa".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-state-tick-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: ciStateFact({
          conclusion: "failure",
          observed_at: "2026-09-13T00:00:10.000Z",
        }),
      },
      intakeLog(),
    );
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-state-tick2-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: ciStateFact({
          name: "test",
          check_run_id: 88,
          conclusion: "success",
          observed_at: "2026-09-13T00:00:11.000Z",
        }),
      },
      intakeLog(),
    );
    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.version).toBeGreaterThanOrEqual(2);

    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId),
      88,
    );

    const job = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };

    await Promise.all([
      tickProgressComment({
        pool,
        workItemId,
        resourceKey: `${OWNER}/${REPO}#${PR_NUMBER}`,
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        mode: "review",
        headSha,
        source: "auto",
        progressRevision: 2,
        prSurface: fake.surface,
        installationId: 9001,
        boss,
        tickState: {
          kind: "specialists",
          recon: "done",
          specialists: {
            correctness: { phase: "done", findingsAccepted: 0 },
            security: { phase: "running" },
            quality: { phase: "running" },
            tests: { phase: "running" },
          },
        },
      }),
      executeCiProjectionJob(cfg, pool, boss, job, {
        createSurface: async () => fake.surface,
        author: stubCiAuthor([]),
      }),
    ]);

    await executeCiProjectionJob(cfg, pool, boss, job, {
      createSurface: async () => fake.surface,
      author: stubCiAuthor([]),
    });

    const latest = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    const projected = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(latest).not.toBeNull();
    expect(parseCiSummaryMarkerVersion(latest?.body ?? "")).toBe(projected?.version);
    expect(latest?.body).toContain(`v=${projected?.version}`);
    expect(latest?.body).toContain(`head=${headSha}`);
  });

  it("authors a failing rollup once per facts hash and does not bump version", async () => {
    const headSha = "cc".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-state-author-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: ciStateFact({
          observed_at: "2026-09-13T00:00:20.000Z",
        }),
      },
      intakeLog(),
    );
    const afterIntake = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterIntake?.version).toBe(1);
    expect(afterIntake?.rollup).toBe("failing");
    expect(parseCiAuthoredCache(afterIntake?.authored)).toBeNull();

    const calls: unknown[] = [];
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 0, workItemId),
      91,
    );
    fake.controls.setJobLogs(
      77,
      ["Format issues found in above 1 files.", "Error: Process completed with exit code 1."].join(
        "\n",
      ),
    );

    const job = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };
    const options = {
      createSurface: async () => fake.surface,
      author: stubCiAuthor(calls),
    };

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(calls).toHaveLength(1);
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    const afterFirst = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterFirst?.version).toBe(2);
    expect(afterFirst?.seededAt).not.toBeNull();
    const authored = parseCiAuthoredCache(afterFirst?.authored);
    expect(authored?.headline).toBe("❌ authored lint");
    expect(authored?.factsHash).toBe(hashCiFacts(afterFirst?.checks ?? {}));

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(calls).toHaveLength(1);
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    const afterSecond = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterSecond?.version).toBe(2);
    expect(parseCiAuthoredCache(afterSecond?.authored)?.factsHash).toBe(authored?.factsHash);

    const latest = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(latest?.body).toContain("authored lint");
    expect(latest?.body).toContain("v=2");
  });

  it("keeps an older-head cell when a later head is published and projected", async () => {
    const resourceKey = `${OWNER}/${REPO}#${PR_NUMBER}`;
    const headA = "33".repeat(20);
    const headB = "44".repeat(20);
    const workA = await insertReviewWorkItem(headA);
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-e2e-a-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: headA,
        fact: ciStateFact({
          name: "lint-a",
          check_run_id: 201,
          observed_at: "2026-09-13T00:01:00.000Z",
        }),
      },
      intakeLog(),
    );

    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headA, [{ number: PR_NUMBER }]);
    fake.controls.setPullsForHead(headB, [{ number: PR_NUMBER }]);

    const postAckStub = async (workItemId: string, headSha: string) => {
      const rendered = await loadRenderableHeadCi(pool, OWNER, REPO, headSha);
      const body = renderReviewProgressComment({
        mode: "review",
        headSha,
        source: "auto",
        ciSummary: rendered.summary,
        ciVersion: rendered.version,
        progressRevision: 0,
        progressWorkItemId: workItemId,
      });
      await createReviewSummaryComment({
        prSurface: fake.surface,
        reviewLens: "review",
        coordination: { pool, resourceKey, workItemId },
      }).tick({
        body,
        progressRevision: 0,
        ciHeadSha: headSha,
        ciVersion: rendered.version,
      });
    };
    const tickReview = async (workItemId: string, headSha: string) => {
      await tickProgressComment({
        pool,
        workItemId,
        resourceKey,
        owner: OWNER,
        repo: REPO,
        prNumber: PR_NUMBER,
        mode: "review",
        headSha,
        source: "auto",
        progressRevision: 2,
        prSurface: fake.surface,
        installationId: 9001,
        boss,
        tickState: {
          kind: "specialists",
          recon: "done",
          specialists: {
            correctness: { phase: "done", findingsAccepted: 0 },
            security: { phase: "running" },
            quality: { phase: "running" },
            tests: { phase: "running" },
          },
        },
      });
    };
    const publishReview = async (workItemId: string, headSha: string) => {
      const result = await publishSummaryForTest({
        cfg,
        ctx: {
          owner: OWNER,
          repo: REPO,
          prNumber: PR_NUMBER,
          headSha,
          hasDescriptionReviewMap: false,
        },
        prSurface: fake.surface,
        payload: makeReviewPayload({ size: "XS" }),
        ledger: createFindingLedger(),
        pool,
        workItemId,
        resourceKey,
        boss,
        installationId: 9001,
      });
      expect(result.kind).toBe("published");
    };
    const projectHead = async (headSha: string) => {
      await executeCiProjectionJob(
        cfg,
        pool,
        boss,
        {
          kind: "ci_projection",
          installationId: 9001,
          owner: OWNER,
          repo: REPO,
          headSha,
        },
        {
          createSurface: async () => fake.surface,
          author: stubCiAuthor([]),
        },
      );
    };

    await postAckStub(workA, headA);
    await tickReview(workA, headA);
    await publishReview(workA, headA);
    await pool.query(
      `UPDATE agent_work_items
          SET status = 'completed', completed_at = now()
        WHERE id = $1`,
      [workA],
    );
    const afterHeadA = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(afterHeadA?.body).toContain(`head=${headA}`);

    const workB = await insertReviewWorkItem(headB);
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-e2e-b-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: headB,
        fact: ciStateFact({
          name: "lint-b",
          check_run_id: 202,
          observed_at: "2026-09-13T00:02:00.000Z",
        }),
      },
      intakeLog(),
    );
    await applyCompletedRunCiIntake(
      boss,
      pool,
      headers("workflow_run", `ci-e2e-b-run-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: headB,
        prNumbers: [PR_NUMBER],
      },
      intakeLog(),
    );

    await postAckStub(workB, headB);
    await tickReview(workB, headB);
    await publishReview(workB, headB);
    const afterHeadB = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(afterHeadB?.body).toContain(`head=${headB}`);
    expect(afterHeadB?.body).not.toContain(`head=${headA}`);

    await pool.query(
      `UPDATE pr_head_ci_state
          SET projection_repair_pending = true
        WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
      [OWNER, REPO, headA],
    );
    await projectHead(headA);
    const afterOldProjection = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(afterOldProjection?.body).toContain(`head=${headB}`);
    expect(afterOldProjection?.body).not.toContain(`head=${headA}`);
    const repairedOldHead = await loadPrHeadCiState(pool, OWNER, REPO, headA);
    expect(repairedOldHead?.projectionRepairPending).toBe(false);

    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-e2e-b2-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: headB,
        fact: ciStateFact({
          name: "test-b",
          check_run_id: 203,
          conclusion: "success",
          observed_at: "2026-09-13T00:03:00.000Z",
        }),
      },
      intakeLog(),
    );
    const rowB = await loadPrHeadCiState(pool, OWNER, REPO, headB);
    expect(rowB?.version).toBeGreaterThanOrEqual(2);

    await projectHead(headB);
    const projectedB = await loadPrHeadCiState(pool, OWNER, REPO, headB);
    const afterNewProjection = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(afterNewProjection?.body).toContain(`head=${headB}`);
    expect(parseCiSummaryMarkerVersion(afterNewProjection?.body ?? "")).toBe(projectedB?.version);
    expect(afterNewProjection?.body).toContain(`v=${projectedB?.version}`);
  });

  it("moves a completed review gate to a pushed head that planned no review", async () => {
    const reviewedHead = "a3".repeat(20);
    const pushedHead = "83".repeat(20);
    const workId = await insertReviewWorkItem(reviewedHead);
    await insertSeededHead(
      reviewedHead,
      { lint: ciStateFact({ status: "in_progress", conclusion: null }) },
      "pending",
      1,
    );
    await insertSeededHead(
      pushedHead,
      { lint: ciStateFact({ conclusion: "success" }) },
      "passing",
      2,
    );

    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(reviewedHead, [{ number: PR_NUMBER }]);
    fake.controls.setPullsForHead(pushedHead, [{ number: PR_NUMBER }]);
    fake.controls.setHeadSha(pushedHead);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(reviewedHead, 1, workId, { actionPhrase: "CI is pending" }),
      93,
    );
    const projectHead = (headSha: string) =>
      executeCiProjectionJob(
        cfg,
        pool,
        boss,
        { kind: "ci_projection", installationId: 9001, owner: OWNER, repo: REPO, headSha },
        { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
      );

    await projectHead(pushedHead);
    const whileRunning = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body ?? "";
    expect(whileRunning).toContain(`head=${reviewedHead}`);

    await pool.query(
      `UPDATE agent_work_items SET status = 'completed', completed_at = now() WHERE id = $1`,
      [workId],
    );
    await projectHead(pushedHead);
    const advanced = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body ?? "";
    expect(advanced).toContain(`head=${pushedHead}`);
    expect(parseCiSummaryMarkerVersion(advanced)).toBe(2);
    expect(advanced).toContain("-->CI is passing<!--");
    expect(advanced).not.toContain("CI is pending");
    expect(advanced).toContain(`review-meta headSha=${reviewedHead}`);

    await projectHead(reviewedHead);
    expect(fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).toBe(advanced);
  });

  it("renders an incomplete seed as unavailable on the cell and the rollup", async () => {
    const headSha = "55".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        {
          id: 1,
          name: "lint",
          status: "completed",
          conclusion: "success",
          htmlUrl: null,
          outputTitle: null,
          outputSummary: null,
          outputText: null,
        },
      ],
      checkRunsComplete: false,
      legacyStatuses: [],
    });
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 0, workItemId),
      55,
    );

    const job = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };
    const options = { createSurface: async () => fake.surface, author: stubCiAuthor([]) };

    await executeCiProjectionJob(cfg, pool, boss, job, options);

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.rollup).toBe("unknown");
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    const review = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(review?.body).toContain(REVIEW_CI_SUMMARY_INCOMPLETE);
    expect(review?.body).not.toContain("<!-- pr-agent:ci-rollup");
    expect(review?.body).not.toMatch(/All CI is passing/i);

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatusCount(fake.controls.events)).toBe(2);
    const afterSecond = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterSecond?.rollup).toBe("unknown");
  });

  it("projects a second PR after the stored list already held the first", async () => {
    const headSha = "66".repeat(20);
    const secondPr = 8;
    const firstWork = await insertReviewWorkItem(headSha);
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-state-prs-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: ciStateFact({
          observed_at: "2026-09-13T00:04:00.000Z",
        }),
      },
      intakeLog(),
    );
    await storePrNumbersForHead(pool, OWNER, REPO, headSha, [PR_NUMBER]);

    const fakeFirst = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    const fakeSecond = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: secondPr });
    fakeFirst.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }, { number: secondPr }]);
    fakeSecond.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }, { number: secondPr }]);
    fakeFirst.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 0, firstWork),
      66,
    );
    fakeSecond.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 0, firstWork),
      67,
    );

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      {
        createSurface: async (prNumber) =>
          prNumber === secondPr ? fakeSecond.surface : fakeFirst.surface,
        author: stubCiAuthor([]),
      },
    );

    const stored = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(stored?.prNumbers).toEqual(expect.arrayContaining([PR_NUMBER, secondPr]));
    expect(fakeFirst.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).toContain(
      `v=${stored?.version}`,
    );
    expect(fakeSecond.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).toContain(
      `v=${stored?.version}`,
    );
  });

  it("closes a started check after the review fails", async () => {
    const headSha = "77".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await pool.query(
      `UPDATE agent_work_items SET status = 'failed', completed_at = now() WHERE id = $1`,
      [workItemId],
    );
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-state-started-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: ciStateFact({
          observed_at: "2026-09-13T00:05:00.000Z",
        }),
      },
      intakeLog(),
    );
    await recordReviewCheckRun(pool, {
      workItemId,
      resourceKey: `${OWNER}/${REPO}#${PR_NUMBER}`,
      reviewLens: "review",
      githubId: 11,
      detail: { status: "in_progress", headSha, name: "PR Agent Review" },
    });
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    expect(fake.controls.events).toContainEqual(
      expect.objectContaining({ kind: "finishReviewCheck", conclusion: "action_required" }),
    );
    const { rows } = await pool.query<{ detail: { status?: string; conclusion?: string } }>(
      `SELECT detail FROM publish_records
        WHERE work_item_id = $1 AND step = 'check_run'`,
      [workItemId],
    );
    expect(rows[0]?.detail.status).toBe("completed");
    expect(rows[0]?.detail.conclusion).toBe("action_required");
  });

  it("does not close a published review as unpublished", async () => {
    const headSha = "88".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await pool.query(
      `UPDATE agent_work_items SET status = 'completed', completed_at = now() WHERE id = $1`,
      [workItemId],
    );
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-state-published-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: ciStateFact({
          observed_at: "2026-09-13T00:06:00.000Z",
        }),
      },
      intakeLog(),
    );
    const resourceKey = `${OWNER}/${REPO}#${PR_NUMBER}`;
    await recordReviewCheckRun(pool, {
      workItemId,
      resourceKey,
      reviewLens: "review",
      githubId: 22,
      detail: { status: "in_progress", headSha, name: "PR Agent Review" },
    });
    await createPublishContext(pool, {
      workItemId,
      resourceKey,
      reviewLens: "review",
      step: "summary_comment",
      githubId: 99,
      leaseEpoch: null,
      detail: { ownVerdictKind: "published", ownCheckFailing: true },
    }).record();
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    expect(fake.controls.events).toContainEqual(
      expect.objectContaining({ kind: "finishReviewCheck", conclusion: "failure" }),
    );
    const { rows } = await pool.query<{ detail: { status?: string; conclusion?: string } }>(
      `SELECT detail FROM publish_records
        WHERE work_item_id = $1 AND step = 'check_run'`,
      [workItemId],
    );
    expect(rows[0]?.detail.status).toBe("completed");
    expect(rows[0]?.detail.conclusion).toBe("failure");
    expect(rows[0]?.detail.conclusion).not.toBe("action_required");
  });

  it("seeds after a failed first getCiStatus once the row exists", async () => {
    const headSha = "99".repeat(20);
    await insertReviewWorkItem(headSha);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatusError(new Error("github unavailable"));

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const afterFail = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterFail?.seededAt).toBeNull();
    expect(afterFail?.version).toBe(0);
    const afterFailJobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(afterFailJobs.map((job) => job.data)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ headSha })]),
    );

    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        {
          id: 7,
          name: "lint",
          status: "completed",
          conclusion: "success",
          htmlUrl: null,
          outputTitle: null,
          outputSummary: null,
          outputText: null,
        },
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    });

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const afterSeed = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterSeed?.seededAt).not.toBeNull();
    expect(afterSeed?.rollup).toBe("passing");
    expect(afterSeed?.version).toBe(1);
  });

  it("seeds an empty head as none, advances version, and repairs waiting comments", async () => {
    const headSha = "bb".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [],
      checkRunsComplete: true,
      legacyStatuses: [],
    });
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      [
        REVIEW_SUMMARY_SENTINEL,
        "",
        "> [!NOTE]",
        "> No findings, ready to merge. CI is pending. All specialists ran with full coverage.",
        "",
        `<table><tr><td><strong>CI</strong></td><td>${renderCiSummaryCell(
          { status: "pending", headline: "⏳ Waiting for CI", failures: [] },
          headSha,
          0,
        )}</td></tr></table>`,
        "",
        `<!-- pr-agent:review-meta headSha=${headSha} lens=review stale=false -->`,
        `<!-- pr-agent:progress-revision workItemId=${workItemId} value=1 -->`,
      ].join("\n"),
      501,
    );

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.seededAt).not.toBeNull();
    expect(row?.rollup).toBe("none");
    expect(row?.version).toBe(1);
    const claim = await loadRenderableHeadCi(pool, OWNER, REPO, headSha);
    expect(claim.summary.status).toBe("none");
    expect(claim.summary.headline).toBe("No CI checks on this head");

    const latest = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(latest?.body).toContain("No CI checks on this head");
    expect(latest?.body).toContain("No CI checks ran on this head");
    expect(latest?.body).not.toContain("Waiting for CI");
    expect(latest?.body).not.toContain("CI is pending");
    expect(parseCiSummaryMarkerVersion(latest?.body ?? "")).toBe(1);

    const again = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );
    const afterRepeat = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterRepeat?.version).toBe(again?.version);
  });

  it("repairs a migrated unknown head by refreshing both namespaces", async () => {
    const headSha = "bd".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await insertSeededHead(
      headSha,
      {
        lint: ciStateFact({
          conclusion: "success",
          observed_at: "2026-09-13T00:00:02.000Z",
        }),
      },
      "unknown",
      1,
    );
    await pool.query(
      `UPDATE pr_head_ci_state
          SET projection_repair_pending = true
        WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
      [OWNER, REPO, headSha],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 92,
          name: "lint",
          startedAt: "2026-09-13T00:00:01.000Z",
          completedAt: "2026-09-13T00:00:10.000Z",
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [
        {
          context: "lint",
          state: "failure",
          description: null,
          targetUrl: "https://example.com/status",
          updatedAt: "2026-09-13T00:00:09.000Z",
        },
      ],
    });
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId, { actionPhrase: "CI is pending" }),
      502,
    );

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(factIn(row?.checks, "lint", "check_run")?.conclusion).toBe("success");
    expect(factIn(row?.checks, "lint", "status")?.status).toBe("failure");
    expect(row?.rollup).toBe("failing");
    expect(row?.projectionRepairPending).toBe(false);
  });

  it("seeds same-named check-run and legacy-status facts as one failing rollup", async () => {
    const headSha = "bc".repeat(20);
    await insertReviewWorkItem(headSha);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 91,
          name: "lint",
          startedAt: "2026-09-13T00:00:01.000Z",
          completedAt: "2026-09-13T00:00:10.000Z",
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [
        {
          context: "lint",
          state: "failure",
          description: null,
          targetUrl: "https://example.com/status",
          updatedAt: "2026-09-13T00:00:09.000Z",
        },
      ],
    });

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(Object.values(row?.checks ?? {}).filter((fact) => fact.name === "lint")).toHaveLength(2);
    expect(factIn(row?.checks, "lint", "check_run")?.conclusion).toBe("success");
    expect(factIn(row?.checks, "lint", "status")?.status).toBe("failure");
    expect(row?.rollup).toBe("failing");
    const claim = await loadRenderableHeadCi(pool, OWNER, REPO, headSha);
    expect(claim.summary.status).toBe("failing");
    expect(claim.summary.headline).toContain("commit status");
  });

  it("advances version on first seed even when pre-seed facts are identical", async () => {
    const headSha = "cc".repeat(20);
    await insertReviewWorkItem(headSha);
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-preseed-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: ciStateFact({
          name: "lint",
          conclusion: "success",
          observed_at: "2026-09-13T00:00:01.000Z",
        }),
      },
      intakeLog(),
    );
    const before = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(before?.seededAt).toBeNull();
    expect(before?.version).toBe(1);

    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        {
          id: 9,
          name: "lint",
          status: "completed",
          conclusion: "success",
          htmlUrl: null,
          outputTitle: null,
          outputSummary: null,
          outputText: null,
        },
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    });

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const after = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(after?.seededAt).not.toBeNull();
    expect(after?.version).toBe((before?.version ?? 0) + 1);
  });

  it.each([
    { source: "auto", scenario: "stale" },
    { source: "slash", scenario: "stale" },
    { source: "auto", scenario: "race" },
    { source: "slash", scenario: "race" },
    { source: "auto", scenario: "resolved-stale" },
    { source: "slash", scenario: "resolved-stale" },
    { source: "auto", scenario: "fresh" },
    { source: "slash", scenario: "fresh" },
    { source: "auto", scenario: "resolved-fresh" },
    { source: "slash", scenario: "resolved-fresh" },
    { source: "auto", scenario: "cancel" },
    { source: "slash", scenario: "cancel" },
    { source: "auto", scenario: "head-error" },
    { source: "slash", scenario: "head-error" },
  ] as const)("empty verification $source $scenario", async ({ source, scenario }) => {
    const headSha = "a".repeat(40);
    const latestHeadSha = "b".repeat(40);
    const stale = scenario === "stale" || scenario === "resolved-stale" || scenario === "race";
    const fresh = scenario === "fresh" || scenario === "resolved-fresh";
    const item = makeVerificationWorkItem({
      id: randomUUID(),
      webhookEventId: null,
      status: "queued",
      source,
      owner: OWNER,
      repo: REPO,
      prNumber: PR_NUMBER,
      installationId: 9001,
      headSha,
      resourceKey: `${OWNER}/${REPO}#${PR_NUMBER}`,
    });
    const priorWorkItemId = randomUUID();
    await pool.query(
      `INSERT INTO agent_work_items (
         id, type, source, status, owner, repo, pr_number, installation_id,
         head_sha, resource_key, attempt_count, payload
       ) VALUES
         ($1, 'verification', $3, 'failed', $4, $5, $6, $7, $8, $9, 1, $10::jsonb),
         ($2, 'verification', $3, 'queued', $4, $5, $6, $7, $8, $9, 0, $10::jsonb)`,
      [
        priorWorkItemId,
        item.id,
        source,
        OWNER,
        REPO,
        PR_NUMBER,
        item.installationId,
        headSha,
        item.resourceKey,
        JSON.stringify(item.payload),
      ],
    );
    const fake = createFakePrSurface(
      { owner: OWNER, repo: REPO, prNumber: PR_NUMBER },
      { headSha: scenario === "stale" || scenario === "resolved-stale" ? latestHeadSha : headSha },
    );
    if (scenario.startsWith("resolved-")) {
      seedBotFindingThreads(
        [
          {
            rootCommentId: 71,
            lens: "review",
            path: "src/app.ts",
            line: 1,
            severity: "P1",
            titleSnippet: "P1 · Bug",
            humanReplies: [],
            threadUrl: "https://github.test/thread/71",
          },
        ],
        fake.controls,
      );
      const seeded = await fake.surface.listReviewComments();
      fake.controls.setReviewComments([
        ...seeded.comments,
        {
          id: 72,
          inReplyToId: 71,
          pullRequestReviewId: null,
          userId: 999,
          authorType: "Bot",
          authorLogin: "pr-agent[bot]",
          authorAssociation: "NONE",
          createdAt: "2026-01-01T00:01:00Z",
          updatedAt: "2026-01-01T00:01:00Z",
          body: renderReceipt({ id: legacyFindingId("thread-71"), kind: "fixed" }),
          path: "src/app.ts",
          line: 1,
          originalLine: 1,
          htmlUrl: "https://github.test/thread/71#r72",
        },
      ]);
      fake.controls.setThreads(new Map([[71, { threadNodeId: "thread-71", isResolved: true }]]));
    }
    await publishVerificationFailure({
      pool,
      workItemId: priorWorkItemId,
      resourceKey: item.resourceKey,
      prSurface: fake.surface,
      headSha,
      leaseEpoch: null,
      boss,
      installationId: item.installationId,
    });
    const priorLedger = await loadVerificationThreadLedger(pool, item);
    const priorCi = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    const priorSignal = await createPublishContext(pool, {
      resourceKey: item.resourceKey,
      reviewLens: VERIFICATION_PUBLISH_LENS,
    }).latest("verification_failure");
    try {
      vi.spyOn(installationToken, "mintInstallationToken").mockResolvedValue({
        token: "test-installation-token",
        expiresAtTs: Date.now() + 3_600_000,
        ttlMs: 3_600_000,
      });
      vi.spyOn(appAuth, "getAppBotIdentity").mockResolvedValue({
        userId: 999,
        login: "pr-agent[bot]",
      });
      vi.spyOn(prSurface, "createPrSurface").mockImplementation((params) =>
        isUnfencedSurface(params.mutationBoundary)
          ? fake.surface
          : prSurface.withPrSurfaceMutationBoundary(fake.surface, params.mutationBoundary),
      );
      const workspace = vi
        .spyOn(prWorkspace, "withPrRepositoryView")
        .mockRejectedValue(new Error("Unexpected empty verification checkout"));
      const agent = vi
        .spyOn(verificationRun, "runVerification")
        .mockRejectedValue(new Error("Unexpected empty verification agent"));
      const log = vi.spyOn(evlog, "logInfo").mockImplementation(() => {});
      if (scenario === "race" || scenario === "cancel") {
        const listComments = fake.surface.listConversationComments.bind(fake.surface);
        vi.spyOn(fake.surface, "listConversationComments").mockImplementationOnce(async () => {
          const listed = await listComments();
          fake.controls.setHeadSha(latestHeadSha);
          if (scenario === "cancel") {
            await pool.query(
              "UPDATE agent_work_items SET cancel_requested_at = now() WHERE id = $1",
              [item.id],
            );
          }
          return listed;
        });
      }
      if (scenario === "head-error") {
        vi.spyOn(fake.surface, "getHeadSha").mockRejectedValue(new Error("test_head_unavailable"));
      }
      await saveGithubCapabilityObservation(pool, {
        installationId: item.installationId,
        owner: OWNER,
        repo: REPO,
        observation: availableInstallationCapabilities(
          {
            appId: cfg.github.appId,
            installationId: item.installationId,
            owner: OWNER,
            repo: REPO,
          },
          "1",
        ),
      });
      const job = {
        ...makeDurableJobMetadata(item.id),
        data: { kind: "verification" as const, workItemId: item.id },
      };
      const run = createWorkDefinitions({
        cfg: cfg,
        pool: pool,
        boss: boss,
        installationSurface: openInstallationSurface(),
      }).verification.dispatch(job);
      if (scenario === "head-error") {
        await expect(run).rejects.toThrow("test_head_unavailable");
      } else {
        await run;
      }
      const completed = await getWorkItem(pool, item.id);
      expect(completed?.status).toBe(
        scenario === "cancel" ? "cancelled" : scenario === "head-error" ? "queued" : "completed",
      );
      expect(completed?.attemptCount).toBe(0);
      expect(completed?.payload).toMatchObject(item.payload);
      if (stale) {
        expect(completed?.payload).toHaveProperty("publishDegraded", true);
        expect(log).toHaveBeenCalledWith(
          "verification_publish_skipped",
          expect.objectContaining({
            workItemId: item.id,
            reason: "stale_head",
            boundHeadSha: headSha,
            latestHeadSha,
          }),
        );
      } else {
        expect(completed?.payload).not.toHaveProperty("publishDegraded");
      }
      const ledger = await loadVerificationThreadLedger(pool, item);
      const ci = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
      const signal = await createPublishContext(pool, {
        resourceKey: item.resourceKey,
        reviewLens: VERIFICATION_PUBLISH_LENS,
      }).latest("verification_failure");
      if (fresh) {
        expect(ledger.failureSignal).toBeUndefined();
        expect(signal).toMatchObject({ active: false, headSha });
        expect(ci?.version).toBe((priorCi?.version ?? 0) + 1);
      } else {
        expect(ledger).toEqual(priorLedger);
        expect(signal).toEqual(priorSignal);
        expect(ci?.version).toBe(priorCi?.version);
      }
      expect(workspace).not.toHaveBeenCalled();
      expect(agent).not.toHaveBeenCalled();
      expect(fake.controls.events.filter((event) => event.kind === "replyAt")).toEqual([]);
      expect(fake.controls.events.filter((event) => event.kind === "editReviewComment")).toEqual(
        [],
      );
      expect(
        fake.controls.events.filter((event) => event.kind === "resolveInlineReviewThread"),
      ).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("bumps projection revision when verification activates or clears", async () => {
    const headSha = "dd".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await pool.query(
      `INSERT INTO pr_head_ci_state (owner, repo, head_sha, checks, rollup, version, seeded_at)
       VALUES ($1, $2, $3, '{}'::jsonb, 'none', 2, now())`,
      [OWNER, REPO, headSha],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 2, workItemId),
      601,
    );

    const { publishVerificationFailure, clearVerificationFailureSignal } =
      await import("../../src/agent/verification/publishVerification.ts");
    await publishVerificationFailure({
      pool,
      workItemId,
      resourceKey: `${OWNER}/${REPO}#${PR_NUMBER}`,
      prSurface: fake.surface,
      headSha,
      leaseEpoch: null,
      boss,
      installationId: 9001,
    });
    const afterActivate = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterActivate?.version).toBe(3);

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );
    const withFailure = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(withFailure?.body).toContain("Verification did not complete");

    await publishVerificationFailure({
      pool,
      workItemId,
      resourceKey: `${OWNER}/${REPO}#${PR_NUMBER}`,
      prSurface: fake.surface,
      headSha,
      leaseEpoch: null,
      boss,
      installationId: 9001,
    });
    const afterDuplicate = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterDuplicate?.version).toBe(3);

    await clearVerificationFailureSignal({
      pool,
      workItemId,
      resourceKey: `${OWNER}/${REPO}#${PR_NUMBER}`,
      prSurface: fake.surface,
      headSha,
      leaseEpoch: null,
      boss,
      installationId: 9001,
    });
    const afterClear = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterClear?.version).toBe(4);

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );
    const cleared = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(cleared?.body).not.toContain("Verification did not complete");
  });

  it("skips a no-op verification clear and clears an active failure once", async () => {
    const headSha = "fa".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    const resourceKey = `${OWNER}/${REPO}#${PR_NUMBER}`;
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId),
      601,
    );
    const clear = () =>
      clearVerificationFailureSignal({
        pool,
        workItemId,
        resourceKey,
        prSurface: fake.surface,
        headSha,
        leaseEpoch: null,
        boss,
        installationId: 9001,
      });
    const failureRows = async () => {
      const { rows } = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM publish_records
          WHERE resource_key = $1 AND step = 'verification_failure'`,
        [resourceKey],
      );
      return Number(rows[0]?.count);
    };

    await clear();
    await clear();
    expect(await failureRows()).toBe(0);
    expect(await loadPrHeadCiState(pool, OWNER, REPO, headSha)).toBeNull();
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toHaveLength(0);

    await publishVerificationFailure({
      pool,
      workItemId,
      resourceKey,
      prSurface: fake.surface,
      headSha,
      leaseEpoch: null,
      boss,
      installationId: 9001,
    });
    const afterActivate = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterActivate?.version).toBe(1);
    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      { kind: "ci_projection", installationId: 9001, owner: OWNER, repo: REPO, headSha },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );
    expect(fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).toContain(
      "Verification did not complete",
    );

    await deleteQueueJobs(boss, CI_PROJECTION_QUEUE);
    const beforeClear = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    await clear();
    const afterClear = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterClear?.version).toBe((beforeClear?.version ?? 0) + 1);
    expect(fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).not.toContain(
      "Verification did not complete",
    );
    expect(await failureRows()).toBe(1);
    expect((await boss.findJobs(CI_PROJECTION_QUEUE, {})).length).toBeGreaterThan(0);
    const { rows: beforeSecond } = await pool.query<{ updated_at: string }>(
      `SELECT updated_at::text AS updated_at FROM publish_records
        WHERE resource_key = $1 AND step = 'verification_failure'`,
      [resourceKey],
    );

    await deleteQueueJobs(boss, CI_PROJECTION_QUEUE);
    await clear();
    expect((await loadPrHeadCiState(pool, OWNER, REPO, headSha))?.version).toBe(
      afterClear?.version,
    );
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toHaveLength(0);
    expect(await failureRows()).toBe(1);
    const { rows: afterSecond } = await pool.query<{ updated_at: string }>(
      `SELECT updated_at::text AS updated_at FROM publish_records
        WHERE resource_key = $1 AND step = 'verification_failure'`,
      [resourceKey],
    );
    expect(afterSecond).toEqual(beforeSecond);
  });

  it("keeps projection_repair_pending when a comment edit fails, then clears after success", async () => {
    const headSha = "ee".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, '{}'::jsonb, 'none', 1, now(), true)`,
      [OWNER, REPO, headSha],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      [
        REVIEW_SUMMARY_SENTINEL,
        "",
        "> [!NOTE]",
        "> No findings, ready to merge. CI is pending. All specialists ran with full coverage.",
        "",
        `<table><tr><td><strong>CI</strong></td><td><!-- pr-agent:ci-summary head=${headSha} v=1 -->⏳ Waiting for CI<!-- /pr-agent:ci-summary --></td></tr></table>`,
        "",
        `<!-- pr-agent:review-meta headSha=${headSha} lens=review stale=false -->`,
        `<!-- pr-agent:progress-revision workItemId=${workItemId} value=1 -->`,
      ].join("\n"),
      701,
    );

    let failEdit = true;
    const surface = {
      ...fake.surface,
      editComment: async (commentId: number, body: string) => {
        if (failEdit) throw new Error("github edit failed");
        return fake.surface.editComment(commentId, body);
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => surface, author: stubCiAuthor([]) },
    );
    const stillPending = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(stillPending?.projectionRepairPending).toBe(true);

    failEdit = false;
    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => surface, author: stubCiAuthor([]) },
    );
    const cleared = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(cleared?.projectionRepairPending).toBe(false);
    const body = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body ?? "";
    expect(body).toContain("No CI checks on this head");
    expect(body).toContain(`fmt=`);
  });

  it("lists a failed review whose recorded check is still open", async () => {
    const headSha = "aa".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await pool.query(
      `UPDATE agent_work_items SET status = 'failed', completed_at = now() WHERE id = $1`,
      [workItemId],
    );
    await recordReviewCheckRun(pool, {
      workItemId,
      resourceKey: `${OWNER}/${REPO}#${PR_NUMBER}`,
      reviewLens: "review",
      githubId: 33,
      detail: { status: "in_progress", headSha, name: "PR Agent Review" },
    });

    const open = await listTerminalReviewsWithOpenOwnChecks(pool);
    expect(open.map((item) => item.workItemId)).toContain(workItemId);
  });

  it("pending-refreshes a sticky pending webhook fact to passing from a completed snapshot", async () => {
    const headSha = "f1".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    const pending = ciStateFact({
      name: "GitGuardian",
      status: "in_progress",
      conclusion: null,
      check_run_id: 105778514181,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { GitGuardian: pending }, "pending", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    const startedAt = "2026-09-13T00:00:01.000Z";
    const completedAt = "2026-09-13T00:00:10.000Z";
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 105778514181,
          name: "GitGuardian",
          startedAt,
          completedAt,
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    });
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId, { actionPhrase: "CI is pending" }),
      801,
    );

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.rollup).toBe("passing");
    expect(row?.version).toBe(2);
    expect(factIn(row?.checks, "GitGuardian")?.status).toBe("completed");
    expect(factIn(row?.checks, "GitGuardian")?.conclusion).toBe("success");
    expect(factIn(row?.checks, "GitGuardian")?.observed_at).toBe(
      observedAtFromGithub(completedAt, startedAt),
    );
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    const body = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body ?? "";
    expect(body).not.toMatch(/CI is pending/i);
    expect(body).not.toMatch(/CI still running/i);
    expect(body).not.toContain("Waiting for CI");
    expect(body).toContain("CI is passing");
  });

  it("pending-refreshes a new failing check while completing a pending fact", async () => {
    const headSha = "f2".repeat(20);
    await insertReviewWorkItem(headSha);
    const pendingA = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 11,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pendingA }, "pending", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 11,
          name: "lint",
          startedAt: "2026-09-13T00:00:01.000Z",
          completedAt: "2026-09-13T00:00:10.000Z",
        }),
        checkRunSnapshot({
          id: 12,
          name: "test",
          conclusion: "failure",
          startedAt: "2026-09-13T00:00:01.000Z",
          completedAt: "2026-09-13T00:00:11.000Z",
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    });

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(factIn(row?.checks, "lint")?.status).toBe("completed");
    expect(factIn(row?.checks, "test")?.conclusion).toBe("failure");
    expect(row?.rollup).toBe("failing");
    expect(row?.version).toBe(2);
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
  });

  it("keeps an identical pending snapshot revision-neutral and stops listing after terminal", async () => {
    const headSha = "f3".repeat(20);
    await insertReviewWorkItem(headSha);
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 21,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pending }, "pending", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    const pendingSnapshot = {
      checkRuns: [
        checkRunSnapshot({
          id: 21,
          name: "lint",
          status: "in_progress",
          conclusion: null,
          startedAt: "2026-09-13T00:00:05.000Z",
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    };
    fake.controls.setCiStatus(headSha, pendingSnapshot);
    const job = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };
    const options = { createSurface: async () => fake.surface, author: stubCiAuthor([]) };

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    const afterFirst = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterFirst?.version).toBe(1);
    expect(afterFirst?.rollup).toBe("pending");
    expect(getCiStatusCount(fake.controls.events)).toBe(1);

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    const afterSecond = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterSecond?.version).toBe(1);
    expect(afterSecond?.rollup).toBe("pending");
    expect(getCiStatusCount(fake.controls.events)).toBe(2);

    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 21,
          name: "lint",
          startedAt: "2026-09-13T00:00:05.000Z",
          completedAt: "2026-09-13T00:00:20.000Z",
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    });
    await executeCiProjectionJob(cfg, pool, boss, job, options);
    const afterComplete = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterComplete?.rollup).toBe("passing");
    expect(afterComplete?.version).toBe(2);
    expect(getCiStatusCount(fake.controls.events)).toBe(3);

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    const afterTerminal = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterTerminal?.version).toBe(2);
    expect(getCiStatusCount(fake.controls.events)).toBe(3);
  });

  it("refreshes same-named namespaces independently and excludes the own check", async () => {
    const headSha = "f4".repeat(20);
    await insertReviewWorkItem(headSha);
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 31,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pending }, "pending", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 99,
          name: "PR Agent Review",
          appId: Number(cfg.github.appId),
          startedAt: "2026-09-13T00:00:01.000Z",
          completedAt: "2026-09-13T00:00:10.000Z",
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [
        {
          context: "lint",
          state: "success",
          description: null,
          targetUrl: null,
        },
        {
          context: "pr-agent/review",
          state: "success",
          description: null,
          targetUrl: null,
        },
      ],
    });

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.version).toBe(2);
    expect(factIn(row?.checks, "lint", "check_run")?.status).toBe("in_progress");
    expect(factIn(row?.checks, "lint", "status")?.status).toBe("success");
    expect(factIn(row?.checks, "PR Agent Review")).toBeUndefined();
    expect(factIn(row?.checks, "pr-agent/review")).toBeUndefined();
    expect(row?.rollup).toBe("pending");
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
  });

  it("keeps an incomplete pending-refresh snapshot unknown and still lists later", async () => {
    const headSha = "f5".repeat(20);
    await insertReviewWorkItem(headSha);
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 41,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pending }, "pending", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 41,
          name: "lint",
          startedAt: "2026-09-13T00:00:01.000Z",
          completedAt: "2026-09-13T00:00:10.000Z",
        }),
      ],
      checkRunsComplete: false,
      legacyStatuses: [],
    });
    const job = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };
    const options = { createSurface: async () => fake.surface, author: stubCiAuthor([]) };

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    const afterFirst = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(factIn(afterFirst?.checks, "lint")?.status).toBe("completed");
    expect(afterFirst?.rollup).toBe("unknown");
    expect(getCiStatusCount(fake.controls.events)).toBe(1);

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatusCount(fake.controls.events)).toBe(2);
    const afterSecond = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterSecond?.rollup).toBe("unknown");
    expect(afterSecond?.version).toBe(afterFirst?.version);
  });

  it("keeps an incomplete head unknown when a passing check_run fact arrives", async () => {
    const headSha = "f6".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await insertSeededHead(
      headSha,
      {
        lint: ciStateFact({
          name: "lint",
          status: "completed",
          conclusion: "success",
          check_run_id: 51,
          observed_at: "2026-09-13T00:00:01.000Z",
        }),
      },
      "unknown",
      1,
    );

    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-incomplete-fact-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: ciStateFact({
          name: "build",
          status: "completed",
          conclusion: "success",
          check_run_id: 52,
          observed_at: "2026-09-13T00:00:05.000Z",
        }),
      },
      intakeLog(),
    );

    const afterFact = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterFact?.rollup).toBe("unknown");
    expect(afterFact?.version).toBe(2);

    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 0, workItemId),
      90,
    );
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({ id: 51, name: "lint", completedAt: "2026-09-13T00:00:01.000Z" }),
        checkRunSnapshot({ id: 52, name: "build", completedAt: "2026-09-13T00:00:05.000Z" }),
      ],
      checkRunsComplete: false,
      legacyStatuses: [],
    });
    const job = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };
    const options = { createSurface: async () => fake.surface, author: stubCiAuthor([]) };

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    const afterIncompleteList = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterIncompleteList?.rollup).toBe("unknown");
    expect(fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body).toContain(
      REVIEW_CI_SUMMARY_INCOMPLETE,
    );

    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({ id: 51, name: "lint", completedAt: "2026-09-13T00:00:01.000Z" }),
        checkRunSnapshot({ id: 52, name: "build", completedAt: "2026-09-13T00:00:05.000Z" }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    });
    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatusCount(fake.controls.events)).toBe(2);
    const afterCompleteList = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterCompleteList?.rollup).toBe("passing");
  });

  it("persists a complete listing that only lifts unknown rollup to none", async () => {
    const headSha = "fa".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    await insertSeededHead(headSha, {}, "unknown", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [],
      checkRunsComplete: true,
      legacyStatuses: [],
    });
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId),
      91,
    );
    const job = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };
    const options = { createSurface: async () => fake.surface, author: stubCiAuthor([]) };

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    const afterFirst = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterFirst?.rollup).toBe("none");
    expect(afterFirst?.version).toBe(2);
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    const review = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL);
    expect(review?.body).toContain("No CI checks on this head");

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
    const afterSecond = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterSecond?.rollup).toBe("none");
    expect(afterSecond?.version).toBe(2);
  });

  it("leaves the row unchanged and re-enqueues when pending-refresh getCiStatus throws", async () => {
    const headSha = "f6".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 51,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pending }, "pending", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatusError(new Error("github unavailable"));
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId, { actionPhrase: "CI is pending" }),
      806,
    );

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.version).toBe(1);
    expect(row?.rollup).toBe("pending");
    expect(factIn(row?.checks, "lint")?.status).toBe("in_progress");
    const body = fake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body ?? "";
    expect(body).toContain("<!-- pr-agent:ci-summary");
    expect(body).toContain("CI is pending");
    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    expect(jobs.map((job) => job.data)).toEqual(
      expect.arrayContaining([expect.objectContaining({ headSha })]),
    );
  });

  it("rejects a snapshot older than a concurrent terminal webhook observation", async () => {
    const headSha = "f7".repeat(20);
    await insertReviewWorkItem(headSha);
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 61,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pending }, "pending", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    const terminal = ciStateFact({
      name: "lint",
      status: "completed",
      conclusion: "success",
      check_run_id: 61,
      observed_at: "2026-09-13T00:00:30.000Z",
    });
    const surface = {
      ...fake.surface,
      getCiStatus: async () => {
        await pool.query(
          `UPDATE pr_head_ci_state
              SET checks = $4::jsonb,
                  rollup = 'passing'
            WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
          [OWNER, REPO, headSha, JSON.stringify(canonicalizeCiCheckFacts({ lint: terminal }))],
        );
        return {
          checkRuns: [
            checkRunSnapshot({
              id: 61,
              name: "lint",
              startedAt: "2026-09-13T00:00:01.000Z",
              completedAt: "2026-09-13T00:00:10.000Z",
            }),
          ],
          checkRunsComplete: true,
          legacyStatuses: [],
        };
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => surface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.version).toBe(1);
    expect(factIn(row?.checks, "lint")?.status).toBe("completed");
    expect(factIn(row?.checks, "lint")?.observed_at).toBe("2026-09-13T00:00:30.000Z");
    expect(row?.rollup).toBe("passing");
  });

  it("keeps names absent from a pending-refresh snapshot", async () => {
    const headSha = "f8".repeat(20);
    await insertReviewWorkItem(headSha);
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 71,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    const keeper = ciStateFact({
      name: "keeper",
      status: "completed",
      conclusion: "success",
      check_run_id: 72,
      observed_at: "2026-09-13T00:00:01.000Z",
    });
    await insertSeededHead(headSha, { lint: pending, keeper }, "pending", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [
        checkRunSnapshot({
          id: 71,
          name: "lint",
          startedAt: "2026-09-13T00:00:01.000Z",
          completedAt: "2026-09-13T00:00:10.000Z",
        }),
      ],
      checkRunsComplete: true,
      legacyStatuses: [],
    });

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(factIn(row?.checks, "lint")?.status).toBe("completed");
    expect(factIn(row?.checks, "keeper")?.conclusion).toBe("success");
    expect(factIn(row?.checks, "keeper")?.observed_at).toBe("2026-09-13T00:00:01.000Z");
    expect(row?.version).toBe(2);
    expect(getCiStatusCount(fake.controls.events)).toBe(1);
  });

  it("does not list GitHub again for a seeded none head", async () => {
    const headSha = "f9".repeat(20);
    await insertReviewWorkItem(headSha);
    await insertSeededHead(headSha, {}, "none", 1);
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [checkRunSnapshot({ id: 81, name: "late" })],
      checkRunsComplete: true,
      legacyStatuses: [],
    });
    const job = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };
    const options = { createSurface: async () => fake.surface, author: stubCiAuthor([]) };

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatusCount(fake.controls.events)).toBe(0);
    const afterFirst = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterFirst?.rollup).toBe("none");
    expect(afterFirst?.version).toBe(1);

    await executeCiProjectionJob(cfg, pool, boss, job, options);
    expect(getCiStatusCount(fake.controls.events)).toBe(0);
    const afterSecond = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(afterSecond?.version).toBe(1);
    expect(factIn(afterSecond?.checks, "late")).toBeUndefined();
  });

  function httpError(status: number, message: string): Error & { readonly status: number } {
    return Object.assign(new Error(message), { status });
  }

  it("prunes all-404 pr_numbers to [] without retrying and clears projection_repair_pending", async () => {
    const headSha = "a1".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, '{}'::jsonb, 'passing', 1, $4::jsonb, now(), true)`,
      [OWNER, REPO, headSha, JSON.stringify([901, 902])],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: 901 });
    fake.controls.setPullsForHead(headSha, []);
    const missingSurface = {
      ...fake.surface,
      listConversationComments: async () => {
        throw httpError(404, "Not Found");
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => missingSurface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(asPrNumbers(row?.prNumbers)).toEqual([]);
    expect(row?.projectionRepairPending).toBe(false);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);
  });

  it("patches valid PRs while pruning 404 PRs with no retry job", async () => {
    const headSha = "a2".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    const passing = ciStateFact({ name: "lint", conclusion: "success" });
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, $4::jsonb, 'passing', 2, $5::jsonb, now(), true)`,
      [
        OWNER,
        REPO,
        headSha,
        JSON.stringify(canonicalizeCiCheckFacts({ lint: passing })),
        JSON.stringify([PR_NUMBER, 999]),
      ],
    );
    const validFake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    validFake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    validFake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId, { actionPhrase: "CI is pending" }),
      811,
    );
    const missingFake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: 999 });
    const missingSurface = {
      ...missingFake.surface,
      listConversationComments: async () => {
        throw httpError(404, "Not Found");
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      {
        createSurface: async (prNumber) => (prNumber === 999 ? missingSurface : validFake.surface),
        author: stubCiAuthor([]),
      },
    );

    const body = validFake.controls.getProgressComment(REVIEW_SUMMARY_SENTINEL)?.body ?? "";
    expect(parseCiSummaryMarkerVersion(body)).toBe(2);
    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(asPrNumbers(row?.prNumbers)).toEqual([PR_NUMBER]);
    expect(row?.projectionRepairPending).toBe(false);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);
  });

  it("prunes pr_numbers on 404 from getHeadSha (superseded summary) and summary reread", async () => {
    const oldSha = "a3".repeat(20);
    const newSha = "a4".repeat(20);
    const completedWorkItemId = await insertReviewWorkItem(oldSha);
    await pool.query(
      `UPDATE agent_work_items SET status = 'completed', completed_at = now() WHERE id = $1`,
      [completedWorkItemId],
    );
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, '{}'::jsonb, 'passing', 2, $4::jsonb, now(), true)`,
      [OWNER, REPO, newSha, JSON.stringify([PR_NUMBER])],
    );
    const fakeGetHead = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fakeGetHead.controls.setPullsForHead(newSha, []);
    fakeGetHead.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(oldSha, 1, completedWorkItemId),
      812,
    );
    const getHead404Surface = {
      ...fakeGetHead.surface,
      getHeadSha: async () => {
        throw httpError(404, "Not Found");
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: newSha,
      },
      { createSurface: async () => getHead404Surface, author: stubCiAuthor([]) },
    );

    const afterGetHead = await loadPrHeadCiState(pool, OWNER, REPO, newSha);
    expect(asPrNumbers(afterGetHead?.prNumbers)).toEqual([]);
    expect(afterGetHead?.projectionRepairPending).toBe(false);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);

    const rereadSha = "a5".repeat(20);
    const rereadWorkItemId = await insertReviewWorkItem(rereadSha);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, '{}'::jsonb, 'passing', 2, $4::jsonb, now(), true)`,
      [OWNER, REPO, rereadSha, JSON.stringify([PR_NUMBER])],
    );
    const fakeReread = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fakeReread.controls.setPullsForHead(rereadSha, []);
    fakeReread.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(rereadSha, 1, rereadWorkItemId),
      813,
    );
    const reread404Surface = {
      ...fakeReread.surface,
      resolveProgressComment: async () => {
        throw httpError(404, "Not Found");
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: rereadSha,
      },
      { createSurface: async () => reread404Surface, author: stubCiAuthor([]) },
    );

    const afterReread = await loadPrHeadCiState(pool, OWNER, REPO, rereadSha);
    expect(asPrNumbers(afterReread?.prNumbers)).toEqual([]);
    expect(afterReread?.projectionRepairPending).toBe(false);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);
  });

  it("handles 404 on listPullsForHead without throwing and clears projection_repair_pending", async () => {
    const headSha = "a6".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, '{}'::jsonb, 'none', 1, '[]'::jsonb, now(), true)`,
      [OWNER, REPO, headSha],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: 0 });
    const listPulls404Surface = {
      ...fake.surface,
      listPullsForHead: async () => {
        throw httpError(404, "Not Found");
      },
    };

    await expect(
      executeCiProjectionJob(
        cfg,
        pool,
        boss,
        {
          kind: "ci_projection",
          installationId: 9001,
          owner: OWNER,
          repo: REPO,
          headSha,
        },
        { createSurface: async () => listPulls404Surface, author: stubCiAuthor([]) },
      ),
    ).resolves.toBeUndefined();

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.projectionRepairPending).toBe(false);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);
  });

  it("skips CI listing and authoring for a head with no PR and clears projection_repair_pending", async () => {
    const headSha = "b8".repeat(20);
    const scope = { installationId: 9001, owner: OWNER, repo: REPO };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: availableInstallationCapabilities({ appId: cfg.github.appId, ...scope }, "1"),
    });
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-state-no-pr-${randomUUID().slice(0, 8)}`),
      {
        ...scope,
        headSha,
        fact: ciStateFact({
          observed_at: "2026-09-13T00:00:20.000Z",
        }),
      },
      intakeLog(),
    );
    await deleteQueueJobs(boss, CI_PROJECTION_QUEUE);
    await pool.query(
      `UPDATE pr_head_ci_state SET projection_repair_pending = true
        WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
      [OWNER, REPO, headSha],
    );

    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: 0 });
    fake.controls.setPullsForHead(headSha, []);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [checkRunSnapshot({ id: 77, name: "lint", conclusion: "failure" })],
      legacyStatuses: [],
      checkRunsComplete: true,
    });
    fake.controls.setJobLogs(77, "Error: oxfmt failed");

    const authored: unknown[] = [];
    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      { kind: "ci_projection", ...scope, headSha },
      { createSurface: async () => fake.surface, author: stubCiAuthor(authored) },
    );

    const eventCount = (kind: string) =>
      fake.controls.events.filter((event) => event.kind === kind).length;
    expect(eventCount("listPullsForHead")).toBe(1);
    expect(eventCount("getCiStatus")).toBe(0);
    expect(eventCount("downloadActionsJobLogs")).toBe(0);
    expect(eventCount("listFailingActionsJobs")).toBe(0);
    expect(authored).toHaveLength(0);
    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.projectionRepairPending).toBe(false);
    expect(row?.seededAt).toBeNull();
    expect(parseCiAuthoredCache(row?.authored)).toBeNull();
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);
  });

  it("skips CI listing and authoring when the no-PR head has no pr_head_ci_state row", async () => {
    const headSha = "ba".repeat(20);
    const scope = { installationId: 9001, owner: OWNER, repo: REPO };
    await saveGithubCapabilityObservation(pool, {
      ...scope,
      observation: availableInstallationCapabilities({ appId: cfg.github.appId, ...scope }, "1"),
    });

    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: 0 });
    fake.controls.setPullsForHead(headSha, []);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [checkRunSnapshot({ id: 79, name: "lint", conclusion: "failure" })],
      legacyStatuses: [],
      checkRunsComplete: true,
    });
    fake.controls.setJobLogs(79, "Error: oxfmt failed");

    const authored: unknown[] = [];
    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      { kind: "ci_projection", ...scope, headSha },
      { createSurface: async () => fake.surface, author: stubCiAuthor(authored) },
    );

    const eventCount = (kind: string) =>
      fake.controls.events.filter((event) => event.kind === kind).length;
    expect(eventCount("listPullsForHead")).toBe(1);
    expect(eventCount("getCiStatus")).toBe(0);
    expect(eventCount("downloadActionsJobLogs")).toBe(0);
    expect(eventCount("listFailingActionsJobs")).toBe(0);
    expect(authored).toHaveLength(0);
    expect(await loadPrHeadCiState(pool, OWNER, REPO, headSha)).toBeNull();
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);
  });

  it("still refreshes a seeded no-PR head and clears projection_repair_pending after listing", async () => {
    const headSha = "b9".repeat(20);
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 78,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await insertSeededHead(headSha, { lint: pending }, "pending", 1);
    await pool.query(
      `UPDATE pr_head_ci_state
          SET pr_numbers = '[]'::jsonb, projection_repair_pending = true
        WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
      [OWNER, REPO, headSha],
    );

    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: 0 });
    fake.controls.setPullsForHead(headSha, []);
    fake.controls.setCiStatus(headSha, {
      checkRuns: [checkRunSnapshot({ id: 78, name: "lint", conclusion: "success" })],
      legacyStatuses: [],
      checkRunsComplete: true,
    });

    const authored: unknown[] = [];
    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => fake.surface, author: stubCiAuthor(authored) },
    );

    const eventCount = (kind: string) =>
      fake.controls.events.filter((event) => event.kind === kind).length;
    expect(eventCount("listPullsForHead")).toBe(1);
    expect(eventCount("getCiStatus")).toBe(1);
    expect(eventCount("downloadActionsJobLogs")).toBe(0);
    expect(eventCount("listFailingActionsJobs")).toBe(0);
    expect(authored).toHaveLength(0);
    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.projectionRepairPending).toBe(false);
    expect(row?.rollup).toBe("passing");
    expect(row?.version).toBe(2);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);
  });

  it("skips deleted comments on editComment 404 without pruning the PR or scheduling a retry", async () => {
    const headSha = "a7".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    const passing = ciStateFact({ name: "lint", conclusion: "success" });
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, $4::jsonb, 'passing', 2, $5::jsonb, now(), true)`,
      [
        OWNER,
        REPO,
        headSha,
        JSON.stringify(canonicalizeCiCheckFacts({ lint: passing })),
        JSON.stringify([PR_NUMBER]),
      ],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId),
      815,
    );
    let editAttempts = 0;
    const deletedCommentSurface = {
      ...fake.surface,
      editComment: async () => {
        editAttempts += 1;
        throw httpError(404, "Not Found");
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => deletedCommentSurface, author: stubCiAuthor([]) },
    );

    expect(editAttempts).toBe(1);
    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(asPrNumbers(row?.prNumbers)).toEqual([PR_NUMBER]);
    expect(row?.projectionRepairPending).toBe(false);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);
  });

  it("retries a 403 rate-limited editComment and keeps projectionRepairPending", async () => {
    const headSha = "d1".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    const passing = ciStateFact({ name: "lint", conclusion: "success" });
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, $4::jsonb, 'passing', 2, $5::jsonb, now(), true)`,
      [
        OWNER,
        REPO,
        headSha,
        JSON.stringify(canonicalizeCiCheckFacts({ lint: passing })),
        JSON.stringify([PR_NUMBER]),
      ],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId),
      816,
    );
    let editAttempts = 0;
    const rateLimitedSurface = {
      ...fake.surface,
      editComment: async () => {
        editAttempts += 1;
        throw Object.assign(new Error("API rate limit exceeded"), { status: 403 });
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => rateLimitedSurface, author: stubCiAuthor([]) },
    );

    expect(editAttempts).toBeGreaterThan(0);
    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.projectionRepairPending).toBe(true);
    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toMatchObject({ headSha, retryAttempt: 1 });
  });

  it("skips a forbidden editComment 403 without scheduling a retry", async () => {
    const headSha = "d2".repeat(20);
    const workItemId = await insertReviewWorkItem(headSha);
    const passing = ciStateFact({ name: "lint", conclusion: "success" });
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, $4::jsonb, 'passing', 2, $5::jsonb, now(), true)`,
      [
        OWNER,
        REPO,
        headSha,
        JSON.stringify(canonicalizeCiCheckFacts({ lint: passing })),
        JSON.stringify([PR_NUMBER]),
      ],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headSha, 1, workItemId),
      817,
    );
    let editAttempts = 0;
    const forbiddenSurface = {
      ...fake.surface,
      editComment: async () => {
        editAttempts += 1;
        throw httpError(403, "Resource not accessible by integration");
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => forbiddenSurface, author: stubCiAuthor([]) },
    );

    expect(editAttempts).toBeGreaterThan(0);
    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.projectionRepairPending).toBe(false);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toEqual([]);
  });

  it("retries message-only not found errors without numeric status 404 instead of pruning", async () => {
    const headSha = "a8".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, '{}'::jsonb, 'passing', 2, $4::jsonb, now(), true)`,
      [OWNER, REPO, headSha, JSON.stringify([PR_NUMBER])],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, []);
    const messageOnlySurface = {
      ...fake.surface,
      listConversationComments: async () => {
        throw new Error("pull request not found");
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
      },
      { createSurface: async () => messageOnlySurface, author: stubCiAuthor([]) },
    );

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(asPrNumbers(row?.prNumbers)).toEqual([PR_NUMBER]);
    expect(row?.projectionRepairPending).toBe(true);
    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toMatchObject({ headSha, retryAttempt: 1 });
  });

  it("caps transient 500 retries with collision-free exponential backoff and clears repair on exhaustion", async () => {
    const headSha = "a9".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, '{}'::jsonb, 'passing', 2, $4::jsonb, now(), true)`,
      [OWNER, REPO, headSha, JSON.stringify([PR_NUMBER])],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, []);
    const failingSurface = {
      ...fake.surface,
      listConversationComments: async () => {
        throw httpError(500, "internal error");
      },
    };
    const warnSpy = vi.spyOn(evlog, "logWarn");
    try {
      const expectedDelays = Array.from({ length: CI_PROJECTION_MAX_RETRIES }, (_, index) =>
        Math.min(
          CI_PROJECTION_RETRY_MAX_DELAY_SECONDS,
          CI_PROJECTION_DEBOUNCE_SECONDS * 2 ** index,
        ),
      );
      expect(expectedDelays).toEqual([5, 10, 20, 40, 60]);

      for (let attempt = 0; attempt <= CI_PROJECTION_MAX_RETRIES; attempt += 1) {
        await executeCiProjectionJob(
          cfg,
          pool,
          boss,
          {
            kind: "ci_projection",
            installationId: 9001,
            owner: OWNER,
            repo: REPO,
            headSha,
            ...(attempt > 0 ? { retryAttempt: attempt } : {}),
          },
          { createSurface: async () => failingSurface, author: stubCiAuthor([]) },
        );

        const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
        if (attempt < CI_PROJECTION_MAX_RETRIES) {
          const nextAttempt = attempt + 1;
          expect(row?.projectionRepairPending).toBe(true);
          const { rows } = await pool.query<{
            data: CiProjectionJobData;
            delay_seconds: string;
          }>(
            `SELECT data, EXTRACT(EPOCH FROM (start_after - created_on)) AS delay_seconds
               FROM pgboss.job
              WHERE name = $1 AND singleton_key = $2`,
            [CI_PROJECTION_QUEUE, `${OWNER}/${REPO}:${headSha}:retry:v2:a${nextAttempt}`],
          );
          expect(rows).toHaveLength(1);
          expect(rows[0]?.data.retryAttempt).toBe(nextAttempt);
          expect(Math.round(Number(rows[0]?.delay_seconds))).toBe(expectedDelays[attempt]);
        } else {
          expect(row?.projectionRepairPending).toBe(false);
        }
      }

      const allJobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
      expect(allJobs).toHaveLength(CI_PROJECTION_MAX_RETRIES);
      expect(warnSpy).toHaveBeenCalledWith(
        "ci_projection_retries_exhausted",
        expect.objectContaining({
          owner: OWNER,
          repo: REPO,
          headSha,
          attempts: CI_PROJECTION_MAX_RETRIES,
          reason: "pr_projection",
        }),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "ci_projection_repair_unreachable",
        expect.objectContaining({
          owner: OWNER,
          repo: REPO,
          headSha,
          reason: "retries_exhausted",
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("coordinates pending-refresh failure retries without double-enqueue or premature repair clear", async () => {
    const headShaCurrent = "b1".repeat(20);
    const workItemId = await insertReviewWorkItem(headShaCurrent);
    const pending = ciStateFact({
      name: "lint",
      status: "in_progress",
      conclusion: null,
      check_run_id: 91,
      observed_at: "2026-09-13T00:00:02.000Z",
    });
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, $4::jsonb, 'pending', 1, $5::jsonb, now(), true)`,
      [
        OWNER,
        REPO,
        headShaCurrent,
        JSON.stringify(canonicalizeCiCheckFacts({ lint: pending })),
        JSON.stringify([PR_NUMBER]),
      ],
    );
    const fakeCurrent = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fakeCurrent.controls.setPullsForHead(headShaCurrent, [{ number: PR_NUMBER }]);
    fakeCurrent.controls.setCiStatusError(httpError(500, "github unavailable"));
    fakeCurrent.controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      reviewCommentBody(headShaCurrent, 1, workItemId, { actionPhrase: "CI is pending" }),
      816,
    );

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: headShaCurrent,
      },
      { createSurface: async () => fakeCurrent.surface, author: stubCiAuthor([]) },
    );

    const afterCurrent = await loadPrHeadCiState(pool, OWNER, REPO, headShaCurrent);
    expect(afterCurrent?.projectionRepairPending).toBe(true);
    const jobsAfterCurrent = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobsAfterCurrent).toHaveLength(1);
    expect(jobsAfterCurrent[0]?.data).toMatchObject({ headSha: headShaCurrent, retryAttempt: 1 });

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: headShaCurrent,
        retryAttempt: CI_PROJECTION_MAX_RETRIES,
      },
      { createSurface: async () => fakeCurrent.surface, author: stubCiAuthor([]) },
    );

    const afterExhausted = await loadPrHeadCiState(pool, OWNER, REPO, headShaCurrent);
    expect(afterExhausted?.projectionRepairPending).toBe(false);
    expect(await boss.findJobs(CI_PROJECTION_QUEUE, {})).toHaveLength(1);

    await deleteQueueJobs(boss, CI_PROJECTION_QUEUE);
    const headShaBothFail = "b2".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, $4::jsonb, 'pending', 1, $5::jsonb, now(), true)`,
      [
        OWNER,
        REPO,
        headShaBothFail,
        JSON.stringify(canonicalizeCiCheckFacts({ lint: pending })),
        JSON.stringify([PR_NUMBER]),
      ],
    );
    const fakeBothFail = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fakeBothFail.controls.setPullsForHead(headShaBothFail, [{ number: PR_NUMBER }]);
    fakeBothFail.controls.setCiStatusError(httpError(500, "github unavailable"));
    const bothFailSurface = {
      ...fakeBothFail.surface,
      listConversationComments: async () => {
        throw httpError(500, "comments unavailable");
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: headShaBothFail,
      },
      { createSurface: async () => bothFailSurface, author: stubCiAuthor([]) },
    );

    const bothFailJobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(bothFailJobs).toHaveLength(1);
    expect(bothFailJobs[0]?.data).toMatchObject({ headSha: headShaBothFail, retryAttempt: 1 });
  });

  it("resets retryAttempt when version moves during projection", async () => {
    const headSha = "b3".repeat(20);
    await insertReviewWorkItem(headSha);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at)
       VALUES ($1, $2, $3, '{}'::jsonb, 'passing', 1, $4::jsonb, now())`,
      [OWNER, REPO, headSha, JSON.stringify([PR_NUMBER])],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    const surface = {
      ...fake.surface,
      listConversationComments: async () => {
        await pool.query(
          `UPDATE pr_head_ci_state SET version = 2 WHERE owner = $1 AND repo = $2 AND head_sha = $3`,
          [OWNER, REPO, headSha],
        );
        return fake.surface.listConversationComments();
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        retryAttempt: 3,
      },
      { createSurface: async () => surface, author: stubCiAuthor([]) },
    );

    const jobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
    expect(jobs).toHaveLength(1);
    const jobData = jobs[0]?.data as CiProjectionJobData | undefined;
    expect(jobData?.headSha).toBe(headSha);
    expect(jobData?.retryAttempt).toBeUndefined();
  });

  it("preserves concurrent pr_numbers additions and never resurrects pruned PR numbers", async () => {
    const headSha = "b4".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at)
       VALUES ($1, $2, $3, '{}'::jsonb, 'passing', 1, $4::jsonb, now())`,
      [OWNER, REPO, headSha, JSON.stringify([10, 20])],
    );

    await Promise.all([
      storePrNumbersForHead(pool, OWNER, REPO, headSha, [30]),
      removePrNumbersForHead(pool, OWNER, REPO, headSha, [10]),
    ]);
    const afterConcurrent = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(asPrNumbers(afterConcurrent?.prNumbers).toSorted((a, b) => a - b)).toEqual([20, 30]);

    const headShaNoResurrect = "b5".repeat(20);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at)
       VALUES ($1, $2, $3, '{}'::jsonb, 'passing', 1, $4::jsonb, now())`,
      [OWNER, REPO, headShaNoResurrect, JSON.stringify([10, 20])],
    );
    const fake20 = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: 20 });
    const fake10 = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: 10 });
    let listPullsCalls = 0;
    const listPullsForHead = async () => {
      listPullsCalls += 1;
      await removePrNumbersForHead(pool, OWNER, REPO, headShaNoResurrect, [10]);
      return [{ number: 20 }, { number: 30 }];
    };
    const concurrentSurface = {
      ...fake20.surface,
      listPullsForHead,
    };
    let prNumbersBeforePrune: number[] = [];
    const missing10Surface = {
      ...fake10.surface,
      listPullsForHead,
      listConversationComments: async () => {
        const current = await loadPrHeadCiState(pool, OWNER, REPO, headShaNoResurrect);
        prNumbersBeforePrune = asPrNumbers(current?.prNumbers).toSorted((a, b) => a - b);
        throw httpError(404, "Not Found");
      },
    };

    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      {
        kind: "ci_projection",
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha: headShaNoResurrect,
      },
      {
        createSurface: async (prNumber) => (prNumber === 10 ? missing10Surface : concurrentSurface),
        author: stubCiAuthor([]),
      },
    );

    expect(listPullsCalls).toBe(1);
    expect(prNumbersBeforePrune).toEqual([20, 30]);
    const afterRun = await loadPrHeadCiState(pool, OWNER, REPO, headShaNoResurrect);
    expect(asPrNumbers(afterRun?.prNumbers).toSorted((a, b) => a - b)).toEqual([20, 30]);
  });

  it("does not restart retryAttempt when scanProjectionRepairPending or a zero-attempt job runs mid-backoff", async () => {
    const headSha = "b6".repeat(20);
    await insertReviewWorkItem(headSha);
    await pool.query(
      `INSERT INTO pr_head_ci_state
         (owner, repo, head_sha, checks, rollup, version, pr_numbers, seeded_at, projection_repair_pending)
       VALUES ($1, $2, $3, '{}'::jsonb, 'passing', 2, $4::jsonb, now(), true)`,
      [OWNER, REPO, headSha, JSON.stringify([PR_NUMBER])],
    );
    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, []);
    const failingSurface = {
      ...fake.surface,
      listConversationComments: async () => {
        throw httpError(500, "internal error");
      },
    };
    const baseJob = {
      kind: "ci_projection" as const,
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      headSha,
    };

    await executeCiProjectionJob(cfg, pool, boss, baseJob, {
      createSurface: async () => failingSurface,
      author: stubCiAuthor([]),
    });
    const afterAttempt0 = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
    expect(afterAttempt0).toHaveLength(1);
    expect(afterAttempt0[0]?.data.retryAttempt).toBe(1);

    await boss.deleteJob(CI_PROJECTION_QUEUE, afterAttempt0[0]!.id);
    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      { ...baseJob, retryAttempt: 1 },
      { createSurface: async () => failingSurface, author: stubCiAuthor([]) },
    );
    const afterAttempt1 = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
    expect(afterAttempt1).toHaveLength(1);
    expect(afterAttempt1[0]?.data.retryAttempt).toBe(2);

    const scanReport = await scanProjectionRepairPending({ pool, boss });
    expect(scanReport.enqueued).toBe(0);

    await executeCiProjectionJob(cfg, pool, boss, baseJob, {
      createSurface: async () => failingSurface,
      author: stubCiAuthor([]),
    });

    const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
    expect(row?.projectionRepairPending).toBe(true);
    const queuedAfterMidBackoff = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
    const attempts = queuedAfterMidBackoff
      .filter((job) => job.data.headSha === headSha)
      .map((job) => job.data.retryAttempt ?? 0);
    expect(attempts).not.toContain(1);
    expect(Math.max(...attempts)).toBe(2);

    await boss.deleteJob(CI_PROJECTION_QUEUE, afterAttempt1[0]!.id);
    await executeCiProjectionJob(
      cfg,
      pool,
      boss,
      { ...baseJob, retryAttempt: 2 },
      { createSurface: async () => failingSurface, author: stubCiAuthor([]) },
    );
    const afterAttempt2 = await boss.findJobs<CiProjectionJobData>(CI_PROJECTION_QUEUE, {});
    expect(afterAttempt2).toHaveLength(1);
    expect(afterAttempt2[0]?.data.retryAttempt).toBe(3);
  });

  it("caps seed getCiStatus retries when projection_repair_pending is set and clears repair on exhaustion", async () => {
    const headSha = "b7".repeat(20);
    await insertReviewWorkItem(headSha);
    await saveGithubCapabilityObservation(pool, {
      installationId: 9001,
      owner: OWNER,
      repo: REPO,
      observation: {
        generation: 1,
        capabilities: { checksRead: "available", statusesRead: "available" },
      },
    });
    await applyCiStateIntake(
      boss,
      pool,
      headers("check_run", `ci-seed-retry-${randomUUID().slice(0, 8)}`),
      {
        installationId: 9001,
        owner: OWNER,
        repo: REPO,
        headSha,
        fact: ciStateFact({
          name: "lint",
          status: "completed",
          conclusion: "success",
          observed_at: "2026-09-13T00:00:05.000Z",
        }),
      },
      intakeLog(),
    );
    await deleteQueueJobs(boss, CI_PROJECTION_QUEUE);

    const fake = createFakePrSurface({ owner: OWNER, repo: REPO, prNumber: PR_NUMBER });
    fake.controls.setPullsForHead(headSha, [{ number: PR_NUMBER }]);
    fake.controls.setCiStatusError(httpError(500, "checks unavailable"));
    const warnSpy = vi.spyOn(evlog, "logWarn");
    try {
      let versionAfterSync = 0;
      for (let attempt = 0; attempt <= CI_PROJECTION_MAX_RETRIES; attempt += 1) {
        await executeCiProjectionJob(
          cfg,
          pool,
          boss,
          {
            kind: "ci_projection",
            installationId: 9001,
            owner: OWNER,
            repo: REPO,
            headSha,
            ...(attempt > 0 ? { retryAttempt: attempt } : {}),
          },
          { createSurface: async () => fake.surface, author: stubCiAuthor([]) },
        );

        const row = await loadPrHeadCiState(pool, OWNER, REPO, headSha);
        expect(row?.seededAt).toBeNull();
        if (attempt === 0) versionAfterSync = row?.version ?? 0;
        expect(row?.version).toBe(versionAfterSync);

        if (attempt < CI_PROJECTION_MAX_RETRIES) {
          const nextAttempt = attempt + 1;
          expect(row?.projectionRepairPending).toBe(true);
          const { rows } = await pool.query<{ data: CiProjectionJobData }>(
            `SELECT data FROM pgboss.job WHERE name = $1 AND singleton_key = $2`,
            [
              CI_PROJECTION_QUEUE,
              `${OWNER}/${REPO}:${headSha}:retry:v${versionAfterSync}:a${nextAttempt}`,
            ],
          );
          expect(rows).toHaveLength(1);
          expect(rows[0]?.data.retryAttempt).toBe(nextAttempt);
        } else {
          expect(row?.projectionRepairPending).toBe(false);
        }
      }

      const allJobs = await boss.findJobs(CI_PROJECTION_QUEUE, {});
      expect(allJobs).toHaveLength(CI_PROJECTION_MAX_RETRIES);
      expect(
        (await listProjectionRepairPendingHeads(pool, 100)).map((head) => head.headSha),
      ).not.toContain(headSha);
      expect(warnSpy).toHaveBeenCalledWith(
        "ci_projection_retries_exhausted",
        expect.objectContaining({
          owner: OWNER,
          repo: REPO,
          headSha,
          attempts: CI_PROJECTION_MAX_RETRIES,
          reason: "seed",
        }),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "ci_projection_repair_unreachable",
        expect.objectContaining({
          owner: OWNER,
          repo: REPO,
          headSha,
          reason: "retries_exhausted",
        }),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

function applyAutomatedPullRequestIntake(
  boss: PgBoss,
  pool: Pool,
  headers: WebhookHeaders,
  ref: PrRef,
  action: string,
  log: RequestLogger,
  cfg: Pick<Config, "features">,
  opts?: AutomatedPullRequestIntakeOpts,
) {
  return runDelivery(pool, boss, cfg, { kind: "pull_request", headers, ref, action, opts }, log);
}
function applyCompletedRunCiIntake(
  boss: PgBoss,
  pool: Pool,
  headers: WebhookHeaders,
  data: Extract<
    import("../../src/agentWork/intake/delivery.ts").IntakeCommand,
    { kind: "ci_refresh" }
  >["data"],
  log: RequestLogger,
) {
  return runDelivery(
    pool,
    boss,
    { features: makeTestConfig().features },
    { kind: "ci_refresh", headers, data },
    log,
  );
}
function applyCiStateIntake(
  boss: PgBoss,
  pool: Pool,
  headers: WebhookHeaders,
  data: CiStateFactInput,
  log: RequestLogger,
) {
  return runDelivery(
    pool,
    boss,
    { features: makeTestConfig().features },
    { kind: "ci_state", headers, data },
    log,
  );
}
