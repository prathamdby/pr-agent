import { createDurableExecutionContext } from "../src/agentWork/durableJob.ts";
import { isRecord } from "../src/util/typeGuards.ts";
import { makeDurableJobMetadata } from "./helpers/executorDurableHarness.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { mockWorkClaim } from "./helpers/executorDurableHarness.ts";
import type { PgBoss } from "pg-boss";
import { publishOnce, verificationFailureReplyOperationKey } from "../src/agentWork/publishOnce.ts";
import { AppError } from "../src/errors/appError.ts";
import * as evlog from "../src/evlog.ts";
import {
  VERIFICATION_AUTH_FAILURE_TEXT,
  VERIFICATION_BILLING_FAILURE_TEXT,
} from "../src/settings/index.ts";
import { makeTestConfig } from "./helpers/config.ts";
import {
  durablePrSurfaceControls,
  fakeDurablePrSurface,
  resetDurablePrSurface,
  seedBotFindingThreads,
} from "./helpers/executorDurableHarness.ts";

const mocks = vi.hoisted(() => ({
  getAppBotIdentity: vi.fn(),
  withPrRepositoryView: vi.fn(),
  runVerification: vi.fn(),
  publishVerification: vi.fn(),
  publishVerificationFailure: vi.fn(),
  clearVerificationFailureSignal: vi.fn(),
  loadRepoPolicy: vi.fn(),
  listVerificationEligibleInlineReviews: vi.fn(),
  getLatestReviewVerdictState: vi.fn(),
  shouldSkipWork: vi.fn(),
  getActiveReviewWorkItem: vi.fn(),
}));

vi.mock("../src/github/appAuth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/appAuth.ts")>()),
  getAppBotIdentity: mocks.getAppBotIdentity,
}));

vi.mock("../src/prWorkspace/localPrWorkspace.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/prWorkspace/localPrWorkspace.ts")>()),
  withPrRepositoryView: mocks.withPrRepositoryView,
}));

vi.mock("../src/agent/verification/verificationRun.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/verification/verificationRun.ts")>()),
  runVerification: mocks.runVerification,
}));

vi.mock("../src/agent/verification/publishVerification.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/verification/publishVerification.ts")>()),
  publishVerification: mocks.publishVerification,
  publishVerificationFailure: mocks.publishVerificationFailure,
  clearVerificationFailureSignal: mocks.clearVerificationFailureSignal,
}));

vi.mock("../src/review/repoPolicy.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/review/repoPolicy.ts")>()),
  loadRepoPolicy: mocks.loadRepoPolicy,
}));

vi.mock("../src/db/postgres.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/db/postgres.ts")>()),
  inTransaction: async (
    client: PoolClient,
    fn: (client: PoolClient) => Promise<unknown>,
  ): Promise<unknown> => fn(client),
}));

vi.mock("../src/agentWork/prActorLease.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agentWork/prActorLease.ts")>();
  return {
    ...actual,
    isPrActorLeaseHeld: vi.fn().mockResolvedValue(true),
    lockPrActorLeaseForUpdate: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../src/agentWork/publishRecordRepository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/publishRecordRepository.ts")>()),
  listVerificationEligibleInlineReviews: mocks.listVerificationEligibleInlineReviews,
  getLatestReviewVerdictState: mocks.getLatestReviewVerdictState,
}));

vi.mock("../src/agentWork/workItemStateRepository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/workItemStateRepository.ts")>()),
  shouldSkipWork: mocks.shouldSkipWork,
  getActiveReviewWorkItem: mocks.getActiveReviewWorkItem,
}));

vi.mock("../src/agentWork/publishOnce.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/publishOnce.ts")>()),
  publishOnce: vi.fn(async (params: { mutate: () => Promise<unknown> }) => params.mutate()),
}));

vi.mock("../src/review/findingMarker.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/review/findingMarker.ts")>()),
  threadMutationLock: () => (apply: () => Promise<unknown>) => apply(),
}));

vi.mock("../src/agentWork/workOutputArtifactRepository.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/agentWork/workOutputArtifactRepository.ts")>();
  return {
    ...actual,
    saveWorkOutputArtifact: vi.fn().mockResolvedValue(null),
    getWorkOutputArtifact: vi.fn().mockResolvedValue(null),
    incrementWorkOutputArtifactAttempt: vi.fn().mockResolvedValue(1),
    deleteWorkOutputArtifact: vi.fn().mockResolvedValue(false),
  };
});
vi.mock("../src/agentWork/verdictProjectionRepository.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/agentWork/verdictProjectionRepository.ts")>();
  const upsertVerdictProjection = vi.fn(async (_client, params) => ({
    workItemId: params.workItemId,
    projectionKind: params.projectionKind,
    resourceKey: params.resourceKey,
    reviewLens: params.reviewLens,
    headSha: params.headSha,
    payload: params.payload,
    payloadHash: params.payloadHash,
    verdictStatus: "pending" as const,
    attemptCount: 0,
    lastError: null,
    projectedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  const getVerdictProjection = vi.fn().mockResolvedValue(null);
  const recordVerdictProjectionAttempt = vi.fn().mockResolvedValue(1);
  const markVerdictProjectionProjected = vi.fn().mockResolvedValue(true);
  const markVerdictProjectionSuperseded = vi.fn().mockResolvedValue(true);
  const markVerdictProjectionFailed = vi.fn().mockResolvedValue(true);
  return {
    ...actual,
    upsertVerdictProjection,
    getVerdictProjection,
    recordVerdictProjectionAttempt,
    markVerdictProjectionProjected,
    markVerdictProjectionSuperseded,
    markVerdictProjectionFailed,
    postgresVerdictProjectionStore: {
      upsertVerdictProjection,
      getVerdictProjection,
      recordVerdictProjectionAttempt,
      markVerdictProjectionProjected,
      markVerdictProjectionSuperseded,
      markVerdictProjectionFailed,
    },
  };
});
vi.mock("../src/agentWork/verificationThreadLedger.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/agentWork/verificationThreadLedger.ts")>();
  return {
    ...actual,
    loadVerificationThreadLedger: vi.fn(async () => ({ threads: {} })),
  };
});

import {
  legacyFindingId,
  loadFindingInventoryFromThreads,
  mintFindingId,
  parseOwnedFindingMarker,
  renderFindingMarker,
  renderFindingRowMarker,
  renderReceipt,
} from "../src/review/findingMarker.ts";
import { REVIEW_SUMMARY_SENTINEL } from "../src/review/reviewSchema.ts";
import type { BotFindingThread } from "../src/review/run/reviewPriorFeedback.ts";
import { createWorkDefinitions } from "../src/agentWork/worker.ts";
import { openInstallationSurface } from "../src/agentWork/installationSurface.ts";
import {
  STALE_VERIFICATION_RESULT,
  verificationHeadFreshness,
} from "../src/agentWork/verificationThreadLedger.ts";
import { makeVerificationWorkItem } from "./helpers/agentWorkItems.ts";
import { isPrActorLeaseHeld } from "../src/agentWork/prActorLease.ts";

let runExecution: () => Promise<unknown>;
function configureExecution(
  run: (definition: ReturnType<typeof createWorkDefinitions>["verification"]) => Promise<unknown>,
) {
  runExecution = () =>
    run(
      createWorkDefinitions({ cfg, pool, boss, installationSurface: openInstallationSurface() })
        .verification,
    );
}

const cfg = makeTestConfig();
const pool = {} as Pool;
const boss = {} as PgBoss;
const verificationWorkspace = {
  agentCwd: "/tmp/view",
  policySnapshot: { kind: "unavailable" as const, reason: "missing_base_sha" as const },
};

function item(overrides: Parameters<typeof makeVerificationWorkItem>[0] = {}) {
  return makeVerificationWorkItem({
    headSha: "a".repeat(40),
    payload: { repositorySizeKb: 100 },
    ...overrides,
  });
}

function mockDurableExecution(workItem = item()) {
  configureExecution(async (spec) =>
    spec.execute(
      workItem,
      createDurableExecutionContext({
        pool,
        item: workItem,
        prSurface: fakeDurablePrSurface(),
        headSha: "a".repeat(40),
        leaseEpoch: 1,
        job: makeDurableJobMetadata(),
        beginAttempt: async () => mockWorkClaim(),
        signal: new AbortController().signal,
        getClaim: () => undefined,
        getEscalation: () => undefined,
      }),
    ),
  );
}

function findingThread(
  rootCommentId: number,
  overrides: Partial<{
    path: string;
    line: number;
    severity: BotFindingThread["severity"];
    titleSnippet: string;
    humanReplies: string[];
    hasTriageReply: boolean;
  }> = {},
): BotFindingThread {
  return {
    rootCommentId,
    lens: "review" as const,
    path: "src/app.ts",
    line: 1,
    severity: "P1" as const,
    titleSnippet: "P1 · Bug",
    humanReplies: [] as string[],
    threadUrl: "https://github.test/thread",
    ...overrides,
  };
}

function callArgument(fn: {
  mock: { calls: readonly (readonly unknown[])[] };
}): Record<string, unknown> {
  const value = fn.mock.calls[0]?.[0];
  if (!isRecord(value)) throw new Error("expected an object argument");
  return value;
}

function inventoryThreads(argument: Record<string, unknown>): readonly Record<string, unknown>[] {
  if (!Array.isArray(argument.inventory)) throw new Error("expected an inventory");
  return argument.inventory.map((thread) => {
    if (!isRecord(thread)) throw new Error("expected a thread");
    return thread;
  });
}

function objectionCommentIds(thread: Record<string, unknown> | undefined): number[] | undefined {
  if (thread == null || thread.objections == null) return undefined;
  if (!Array.isArray(thread.objections)) throw new Error("expected objections");
  return thread.objections.map((objection) => {
    if (!isRecord(objection) || typeof objection.commentId !== "number") {
      throw new Error("expected an objection");
    }
    return objection.commentId;
  });
}

function rootCommentIds(threads: readonly Record<string, unknown>[]): number[] {
  return threads.map((thread) => {
    if (typeof thread.rootCommentId !== "number") throw new Error("expected a root comment id");
    return thread.rootCommentId;
  });
}

async function addUserObjections(
  rootCommentId: number,
  replies: readonly { readonly id: number; readonly createdAt: string }[],
) {
  const listed = await fakeDurablePrSurface().listReviewComments();
  const rootAt = "2026-01-01T13:00:00Z";
  durablePrSurfaceControls().setReviewComments([
    ...listed.comments.map((comment) =>
      comment.id === rootCommentId
        ? { ...comment, authorType: "Bot", createdAt: rootAt, updatedAt: rootAt }
        : comment,
    ),
    ...replies.map((reply) => ({
      id: reply.id,
      inReplyToId: rootCommentId,
      pullRequestReviewId: null,
      userId: 7,
      authorLogin: "alice",
      authorAssociation: "NONE",
      authorType: "User",
      createdAt: reply.createdAt,
      updatedAt: reply.createdAt,
      body: `Objection ${reply.id}`,
      path: null,
      line: null,
      originalLine: null,
      htmlUrl: "",
    })),
  ]);
}

async function appendReceiptToReviewComment(rootCommentId: number, threadNodeId: string) {
  const listed = await fakeDurablePrSurface().listReviewComments();
  durablePrSurfaceControls().setReviewComments(
    listed.comments.map((comment) => {
      if (comment.id !== rootCommentId) return comment;
      const marker = parseOwnedFindingMarker(
        {
          body: comment.body,
          authorLogin: comment.authorLogin,
          authorType: comment.authorType ?? "Bot",
          userId: comment.userId ?? 999,
          isRoot: true,
        },
        999,
      );
      const id = marker?.id ?? legacyFindingId(threadNodeId);
      const receipt = renderReceipt({ kind: "fixed", id });
      return comment.body.includes(receipt)
        ? comment
        : { ...comment, body: `${comment.body}\n${receipt}` };
    }),
  );
}

function configureVerificationThreads(
  entries: ReadonlyArray<readonly [number, { threadNodeId: string; isResolved: boolean }]>,
) {
  durablePrSurfaceControls().setThreads(new Map(entries));
}

function configureDefaultPrFiles() {
  durablePrSurfaceControls().setChangedFilesResult({
    files: [{ filename: "src/app.ts", status: "modified", additions: 1, deletions: 1, changes: 2 }],
    truncated: false,
    omittedCountLowerBound: 0,
    totalChanges: 10,
    headSha: "a".repeat(40),
  });
  durablePrSurfaceControls().setPushedCommits([
    { sha: "b".repeat(40), subject: "fix: guard user" },
  ]);
  durablePrSurfaceControls().setCommitCompareFilesResult({
    files: ["src/app.ts"],
    fileDiffs: [{ path: "src/app.ts", patch: "@@ -1,1 +1,2 @@\n+const guard = true;" }],
    truncated: false,
  });
}

function setDefaultBaseSha(baseSha = "0".repeat(40)) {
  durablePrSurfaceControls().setPullRequest({
    title: "",
    body: null,
    additions: 0,
    deletions: 0,
    changed_files: 0,
    state: "open",
    merged: false,
    merged_at: null,
    head: { sha: "a".repeat(40), ref: "branch", repo: { full_name: "o/r" } },
    base: { sha: baseSha, repo: { full_name: "o/r" } },
  });
}

function completionGateCounts() {
  return {
    getHeadSha: durablePrSurfaceControls().events.filter((event) => event.kind === "getHeadSha")
      .length,
    shouldSkipWork: mocks.shouldSkipWork.mock.calls.length,
    isPrActorLeaseHeld: vi.mocked(isPrActorLeaseHeld).mock.calls.length,
  };
}

function logEvents(spy: { mock: { calls: readonly unknown[][] } }, name: string) {
  return spy.mock.calls.filter((call) => call[0] === name);
}

describe("verificationHeadFreshness", () => {
  it("is stale and keeps both SHAs when heads differ", () => {
    expect(verificationHeadFreshness("a".repeat(40), "f".repeat(40))).toEqual({
      kind: "stale",
      boundHeadSha: "a".repeat(40),
      latestHeadSha: "f".repeat(40),
    });
  });

  it("uses completed with stale_head as the stale terminal", () => {
    expect(STALE_VERIFICATION_RESULT).toMatchObject({
      kind: "completed",
      degradation: ["stale_head"],
    });
  });
});

describe("verification work definition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDurablePrSurface({ headSha: "a".repeat(40) });
    mockDurableExecution();
    configureDefaultPrFiles();
    configureVerificationThreads([[1, { threadNodeId: "node", isResolved: false }]]);
    mocks.getAppBotIdentity.mockResolvedValue({ userId: 999, login: "pr-agent[bot]" });
    seedBotFindingThreads([]);
    mocks.withPrRepositoryView.mockImplementation(
      async (_params: unknown, run: (view: unknown) => Promise<unknown>) =>
        run({
          agentCwd: verificationWorkspace.agentCwd,
          workspace: verificationWorkspace,
          preflight: {},
        }),
    );
    mocks.runVerification.mockImplementation(
      async (params: { readonly inventory: readonly BotFindingThread[] }) => ({
        submitted: true,
        payload: {
          verdicts: params.inventory.map((thread) => ({
            verdict: "skipped" as const,
            threadRootCommentId: thread.rootCommentId,
            reason: "still open",
          })),
          objectionDecisions: params.inventory.flatMap((thread) =>
            (thread.objections ?? []).map((objection) => ({
              decision: "not_objection" as const,
              commentId: objection.commentId,
              updatedAt: objection.updatedAt,
              reason: "not an objection",
            })),
          ),
        },
      }),
    );
    mocks.publishVerification.mockReset().mockResolvedValue({ degradation: [] });
    mocks.publishVerificationFailure.mockResolvedValue({
      headSha: "a".repeat(40),
      commentId: 1,
      surface: "ci_cell",
    });
    mocks.clearVerificationFailureSignal.mockResolvedValue(undefined);
    mocks.loadRepoPolicy.mockResolvedValue({ kind: "absent" });
    mocks.listVerificationEligibleInlineReviews.mockResolvedValue(new Map());
    mocks.getLatestReviewVerdictState.mockResolvedValue({
      checkRunIdForHead: null,
      outcome: "complete_published",
      carriedFromHeadSha: null,
    });
    mocks.shouldSkipWork.mockResolvedValue(false);
    mocks.getActiveReviewWorkItem.mockReset().mockResolvedValue(null);
  });

  it.each([
    { scenario: "last blocker fixed", standing: "CHANGES_REQUESTED", event: "APPROVE" },
    { scenario: "already resolved shortcut", standing: "CHANGES_REQUESTED", event: "APPROVE" },
    { scenario: "skipped blocker", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "denied resolution", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "incomplete inventory", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "degraded resolution", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "stale after clear", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "cancelled after clear", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "stale during refresh", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "cancelled during refresh", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "reopened blocker", standing: "APPROVED", event: "REQUEST_CHANGES" },
    {
      scenario: "denied resolution request changes",
      standing: "APPROVED",
      event: "REQUEST_CHANGES",
    },
    { scenario: "matching approval", standing: "APPROVED", event: undefined },
    { scenario: "no standing verdict", standing: "COMMENTED", event: undefined },
    { scenario: "active full review", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "publisher failure", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "nonblocking finding", standing: "CHANGES_REQUESTED", event: "APPROVE" },
    { scenario: "narrowed inventory", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "review starts during refresh", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "latest approval", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "latest changes requested", standing: "APPROVED", event: "APPROVE" },
    { scenario: "self review", standing: "CHANGES_REQUESTED", event: "COMMENT" },
    { scenario: "truncated objections", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "capped objections", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "truncated compare", standing: "CHANGES_REQUESTED", event: undefined },
    { scenario: "degraded publisher", standing: "APPROVED", event: undefined },
    { scenario: "partial inventory blocker", standing: "APPROVED", event: "REQUEST_CHANGES" },
    { scenario: "partial inventory clear", standing: "CHANGES_REQUESTED", event: undefined },
    {
      scenario: "partial inventory truncated",
      standing: "APPROVED",
      event: undefined,
    },
    { scenario: "partial inventory no standing", standing: "COMMENTED", event: undefined },
  ] as const)(
    "refreshes the standing verdict safely: $scenario",
    async ({ scenario, standing, event }) => {
      const surface = fakeDurablePrSurface();
      const controls = durablePrSurfaceControls();
      seedBotFindingThreads([
        findingThread(1, {
          severity: scenario === "nonblocking finding" ? "P3" : "P1",
          titleSnippet: scenario === "nonblocking finding" ? "P3 · Minor bug" : "P1 · Bug",
        }),
      ]);
      if (scenario === "narrowed inventory") {
        seedBotFindingThreads(Array.from({ length: 11 }, (_, index) => findingThread(index + 1)));
        configureVerificationThreads(
          Array.from({ length: 11 }, (_, index) => [
            index + 1,
            { threadNodeId: index === 0 ? "node" : `node-${index + 1}`, isResolved: false },
          ]),
        );
        configureExecution(async (spec) =>
          spec.execute(
            item(),
            createDurableExecutionContext({
              pool,
              item: item(),
              prSurface: surface,
              headSha: "a".repeat(40),
              leaseEpoch: 1,
              job: makeDurableJobMetadata(),
              beginAttempt: async () => mockWorkClaim(),
              signal: new AbortController().signal,
              getClaim: () => undefined,
              getEscalation: () => ({ attempt: 2, kinds: ["tool_rounds"] }),
            }),
          ),
        );
      }
      const existingReviews = await surface.listPullRequestReviews();
      controls.setPullRequestReviews([
        ...existingReviews,
        {
          id: 20_000,
          userId: 999,
          authorLogin: "pr-agent[bot]",
          body: "",
          commitId: "old-head",
          htmlUrl: "",
          state: standing,
        },
        ...(scenario === "latest approval" || scenario === "latest changes requested"
          ? [
              {
                id: 20_003,
                userId: 999,
                authorLogin: "pr-agent[bot]",
                body: "",
                commitId: "old-head",
                htmlUrl: "",
                state:
                  scenario === "latest approval"
                    ? ("APPROVED" as const)
                    : ("CHANGES_REQUESTED" as const),
              },
            ]
          : []),
        {
          id: 20_001,
          userId: 7,
          authorLogin: "alice",
          body: "",
          commitId: "old-head",
          htmlUrl: "",
          state: "CHANGES_REQUESTED",
        },
        {
          id: 20_002,
          userId: 999,
          authorLogin: "pr-agent[bot]",
          body: "",
          commitId: "old-head",
          htmlUrl: "",
          state: "DISMISSED",
        },
      ]);
      if (scenario === "already resolved shortcut") {
        configureVerificationThreads([[1, { threadNodeId: "node", isResolved: true }]]);
        await appendReceiptToReviewComment(1, "node");
      }
      if (scenario === "truncated objections") {
        await addUserObjections(1, [{ id: 50, createdAt: "2026-01-01T14:32:47Z" }]);
        controls.setReviewCommentsTruncated(true);
      }
      if (scenario === "capped objections") {
        await addUserObjections(
          1,
          Array.from({ length: 9 }, (_, index) => ({
            id: 50 + index,
            createdAt: `2026-01-01T14:${String(index).padStart(2, "0")}:00Z`,
          })),
        );
      }
      if (scenario === "truncated compare") {
        mockDurableExecution(
          item({ payload: { repositorySizeKb: 100, pushBeforeSha: "b".repeat(40) } }),
        );
        vi.spyOn(surface, "listCommitCompareFiles").mockResolvedValue({
          files: [],
          truncated: true,
        });
      }
      if (
        scenario === "partial inventory blocker" ||
        scenario === "partial inventory clear" ||
        scenario === "partial inventory truncated" ||
        scenario === "partial inventory no standing"
      ) {
        controls.setThreadResolutionStatus("partial");
      }
      if (scenario === "partial inventory truncated") {
        controls.setReviewCommentsTruncated(true);
      }
      if (scenario === "partial inventory clear") {
        configureVerificationThreads([[1, { threadNodeId: "node", isResolved: true }]]);
        await appendReceiptToReviewComment(1, "node");
      }
      mocks.publishVerification.mockImplementationOnce(async () => {
        if (
          scenario !== "skipped blocker" &&
          scenario !== "denied resolution" &&
          scenario !== "denied resolution request changes" &&
          scenario !== "reopened blocker" &&
          scenario !== "nonblocking finding" &&
          scenario !== "degraded publisher" &&
          scenario !== "partial inventory blocker" &&
          scenario !== "partial inventory truncated" &&
          scenario !== "partial inventory no standing"
        ) {
          await surface.resolveInlineReviewThread("node");
          await appendReceiptToReviewComment(1, "node");
          if (scenario === "narrowed inventory") {
            for (let id = 2; id <= 11; id++) {
              await surface.resolveInlineReviewThread(`node-${id}`);
              await appendReceiptToReviewComment(id, `node-${id}`);
            }
          }
        }
        if (scenario === "incomplete inventory" || scenario === "degraded resolution") {
          controls.setThreadResolutionStatus("partial");
        }
        if (scenario === "degraded resolution") {
          return { degradation: ["thread_resolution_degraded"] };
        }
        if (scenario === "denied resolution request changes") {
          return { degradation: ["thread_resolution_denied"] };
        }
        if (scenario === "degraded publisher") {
          return { degradation: ["verdict_mapping_incomplete"] };
        }
        return { degradation: [] };
      });
      mocks.clearVerificationFailureSignal.mockImplementationOnce(async () => {
        if (scenario === "stale after clear") controls.setHeadSha("f".repeat(40));
        if (scenario === "cancelled after clear") mocks.shouldSkipWork.mockResolvedValue(true);
      });
      if (scenario === "stale during refresh" || scenario === "cancelled during refresh") {
        const listThreads = surface.listInlineReviewThreads.bind(surface);
        vi.spyOn(surface, "listInlineReviewThreads").mockImplementation(async () => {
          const result = await listThreads();
          if (
            controls.events.filter((entry) => entry.kind === "listInlineReviewThreads").length > 1
          ) {
            if (scenario === "stale during refresh") controls.setHeadSha("f".repeat(40));
            else mocks.shouldSkipWork.mockResolvedValue(true);
          }
          return result;
        });
      }
      if (scenario === "active full review") {
        mocks.getActiveReviewWorkItem.mockResolvedValue({ id: "review-running" });
      }
      if (scenario === "review starts during refresh") {
        mocks.getActiveReviewWorkItem
          .mockResolvedValueOnce(null)
          .mockResolvedValue({ id: "review-queued" });
      }
      if (scenario === "publisher failure") {
        vi.spyOn(surface, "publishThreadBatch").mockRejectedValueOnce(
          new Error("GitHub unavailable"),
        );
      }
      const publish = vi.spyOn(surface, "publishThreadBatch");
      if (scenario === "self review") {
        publish.mockRejectedValueOnce(
          Object.assign(new Error("Can not approve your own pull request"), { status: 422 }),
        );
      }

      const result = await runExecution();
      expect(result).toMatchObject({ kind: "completed" });
      if (scenario === "partial inventory blocker" || scenario === "partial inventory truncated") {
        expect(result).toMatchObject({
          degradation: expect.arrayContaining(["thread_resolution_degraded"]),
        });
      }
      if (scenario === "partial inventory truncated") {
        expect(result).toMatchObject({
          degradation: expect.arrayContaining(["objection_detection_incomplete"]),
        });
      }

      expect(controls.threadBatches).toEqual(
        event == null
          ? []
          : [
              expect.objectContaining({
                event,
                commitId: "a".repeat(40),
                body: expect.stringContaining("pr-agent:operation-intent"),
              }),
            ],
      );
      expect(controls.events.filter((entry) => entry.kind === "dismissPullRequestReview")).toEqual(
        scenario === "self review" ? [expect.objectContaining({ reviewId: 20_000 })] : [],
      );
      if (scenario === "self review") {
        expect(publish).toHaveBeenCalledTimes(2);
        expect(publish.mock.calls.map(([review]) => review.event)).toEqual(["APPROVE", "COMMENT"]);
      }
      if (scenario === "already resolved shortcut")
        expect(mocks.runVerification).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      standing: "CHANGES_REQUESTED" as const,
      severity: "P1" as const,
      copyResolved: false,
      event: undefined,
    },
    {
      standing: "APPROVED" as const,
      severity: "P1" as const,
      copyResolved: false,
      event: "REQUEST_CHANGES" as const,
    },
    {
      standing: "CHANGES_REQUESTED" as const,
      severity: "P3" as const,
      copyResolved: false,
      event: "APPROVE" as const,
    },
    {
      standing: "APPROVED" as const,
      severity: "P2" as const,
      copyResolved: false,
      event: "REQUEST_CHANGES" as const,
    },
    {
      standing: "APPROVED" as const,
      severity: "P1" as const,
      copyResolved: true,
      event: undefined,
    },
  ])(
    "counts an open same-id copy when the oldest thread is resolved ($severity, $standing, copyResolved=$copyResolved)",
    async ({ standing, severity, copyResolved, event }) => {
      const findingId = mintFindingId();
      const body = `${renderFindingMarker({ id: findingId, lens: "review", severity })}\n**${severity}** · **Bug**`;
      seedBotFindingThreads([
        findingThread(1, { titleSnippet: body, severity }),
        findingThread(2, { titleSnippet: body, severity }),
      ]);
      configureVerificationThreads([
        [1, { threadNodeId: "older", isResolved: true }],
        [2, { threadNodeId: "newer", isResolved: copyResolved }],
      ]);
      await appendReceiptToReviewComment(1, "older");
      if (copyResolved) await appendReceiptToReviewComment(2, "newer");
      const surface = fakeDurablePrSurface();
      const controls = durablePrSurfaceControls();
      const existingReviews = await surface.listPullRequestReviews();
      controls.setPullRequestReviews([
        ...existingReviews,
        {
          id: 20_000,
          userId: 999,
          authorLogin: "pr-agent[bot]",
          body: "",
          commitId: "old-head",
          htmlUrl: "",
          state: standing,
        },
      ]);

      await runExecution();

      expect(controls.threadBatches).toEqual(
        event == null
          ? []
          : [
              expect.objectContaining({
                event,
                commitId: "a".repeat(40),
              }),
            ],
      );
    },
  );

  it("requests changes when the oldest thread is open below the threshold and a copy blocks", async () => {
    const findingId = mintFindingId();
    const canonicalBody = `${renderFindingMarker({ id: findingId, lens: "review", severity: "P3" })}\n**P3** · **Bug**`;
    const copyBody = `${renderFindingMarker({ id: findingId, lens: "review", severity: "P1" })}\n**P1** · **Bug**`;
    seedBotFindingThreads([
      findingThread(1, { titleSnippet: canonicalBody, severity: "P3" }),
      findingThread(2, { titleSnippet: copyBody, severity: "P1" }),
    ]);
    configureVerificationThreads([
      [1, { threadNodeId: "older", isResolved: false }],
      [2, { threadNodeId: "newer", isResolved: false }],
    ]);
    const surface = fakeDurablePrSurface();
    const controls = durablePrSurfaceControls();
    const existingReviews = await surface.listPullRequestReviews();
    controls.setPullRequestReviews([
      ...existingReviews,
      {
        id: 20_000,
        userId: 999,
        authorLogin: "pr-agent[bot]",
        body: "",
        commitId: "old-head",
        htmlUrl: "",
        state: "APPROVED",
      },
    ]);

    await runExecution();

    expect(controls.threadBatches).toEqual([
      expect.objectContaining({
        event: "REQUEST_CHANGES",
        commitId: "a".repeat(40),
      }),
    ]);
  });

  it("requests changes when an open same-id copy has a human reply", async () => {
    const findingId = mintFindingId();
    const body = `${renderFindingMarker({ id: findingId, lens: "review", severity: "P1" })}\n**P1** · **Bug**`;
    seedBotFindingThreads([
      findingThread(1, { titleSnippet: body, severity: "P1" }),
      findingThread(2, {
        titleSnippet: body,
        severity: "P1",
        humanReplies: ["not fixed"],
      }),
    ]);
    configureVerificationThreads([
      [1, { threadNodeId: "older", isResolved: true }],
      [2, { threadNodeId: "newer", isResolved: false }],
    ]);
    const surface = fakeDurablePrSurface();
    const controls = durablePrSurfaceControls();
    const existingReviews = await surface.listPullRequestReviews();
    controls.setPullRequestReviews([
      ...existingReviews,
      {
        id: 20_000,
        userId: 999,
        authorLogin: "pr-agent[bot]",
        body: "",
        commitId: "old-head",
        htmlUrl: "",
        state: "APPROVED",
      },
    ]);

    await runExecution();

    expect(controls.threadBatches).toEqual([
      expect.objectContaining({
        event: "REQUEST_CHANGES",
        commitId: "a".repeat(40),
      }),
    ]);
  });

  it("builds finding threads from the loaded snapshot without REST review lists", async () => {
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    const surface = fakeDurablePrSurface();
    const controls = durablePrSurfaceControls();
    const metadataAt = "2026-01-01T12:00:00Z";
    controls.setReviewComments(
      (await surface.listReviewComments()).comments.map((comment) => ({
        ...comment,
        authorAssociation: comment.authorAssociation ?? "NONE",
        authorType: comment.authorType ?? (comment.userId === 999 ? "Bot" : "User"),
        createdAt: comment.createdAt ?? metadataAt,
        updatedAt: comment.updatedAt ?? metadataAt,
      })),
    );
    mocks.listVerificationEligibleInlineReviews.mockResolvedValue(new Map([[10001, "review"]]));
    let priorListCalls: string[] = [];
    mocks.runVerification.mockImplementationOnce(async () => {
      priorListCalls = controls.events
        .filter(
          (event) => event.kind === "listReviewComments" || event.kind === "listPullRequestReviews",
        )
        .map((event) => event.kind);
      return {
        submitted: true,
        payload: {
          verdicts: [{ verdict: "skipped", threadRootCommentId: 1, reason: "still open" }],
        },
      };
    });
    controls.events.length = 0;

    await runExecution();

    expect(priorListCalls).toEqual([]);
    expect(mocks.runVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        inventory: [expect.objectContaining({ rootCommentId: 1, lens: "review" })],
      }),
    );
  });

  it("short-circuits quietly when there are no open findings", async () => {
    seedBotFindingThreads([]);

    await runExecution();

    expect(mocks.withPrRepositoryView).not.toHaveBeenCalled();
    expect(mocks.runVerification).not.toHaveBeenCalled();
    expect(mocks.publishVerification).not.toHaveBeenCalled();
    expect(mocks.publishVerificationFailure).not.toHaveBeenCalled();
    expect(mocks.clearVerificationFailureSignal).toHaveBeenCalledTimes(1);
  });

  it("short-circuits fresh without invoking the verification clear guard", async () => {
    seedBotFindingThreads([]);
    const infoSpy = vi.spyOn(evlog, "logInfo");
    mocks.clearVerificationFailureSignal.mockImplementationOnce(
      async (_params: unknown, beforeWrite?: () => Promise<unknown>) => {
        expect(typeof beforeWrite).toBe("function");
        return undefined;
      },
    );

    const result = await runExecution();

    expect(result).toMatchObject({
      kind: "completed",
      completion: { kind: "verification", outcome: "published", inventoryNarrowed: false },
    });
    expect(mocks.clearVerificationFailureSignal).toHaveBeenCalledTimes(1);
    expect(completionGateCounts()).toEqual({
      getHeadSha: 2,
      shouldSkipWork: 2,
      isPrActorLeaseHeld: 2,
    });
    expect(logEvents(infoSpy, "verification_short_circuit_no_open_findings")).toHaveLength(1);
    expect(logEvents(infoSpy, "verification_publish_skipped")).toHaveLength(0);
    infoSpy.mockRestore();
  });

  it("short-circuits when all findings are already resolved with own receipts", async () => {
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    configureVerificationThreads([[1, { threadNodeId: "node", isResolved: true }]]);
    await appendReceiptToReviewComment(1, "node");

    const result = await runExecution();

    expect(mocks.withPrRepositoryView).not.toHaveBeenCalled();
    expect(mocks.runVerification).not.toHaveBeenCalled();
    expect(mocks.publishVerification).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      kind: "completed",
      completion: { kind: "verification", outcome: "published", inventoryNarrowed: false },
    });
  });

  it("does NOT short-circuit when a thread was resolved externally without a PR Agent receipt", async () => {
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    configureVerificationThreads([[1, { threadNodeId: "node", isResolved: true }]]);
    mocks.runVerification.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [{ verdict: "skipped", threadRootCommentId: 1, reason: "still reproduces" }],
      },
    });
    mocks.publishVerification.mockResolvedValue({ degradation: [] });

    await runExecution();

    expect(mocks.withPrRepositoryView).toHaveBeenCalledTimes(1);
    expect(mocks.withPrRepositoryView).toHaveBeenCalledWith(
      expect.objectContaining({ includeSymbolIndex: false }),
      expect.any(Function),
    );
    expect(mocks.runVerification).toHaveBeenCalledTimes(1);
    expect(mocks.publishVerification).toHaveBeenCalledTimes(1);
  });

  it("refreshes the PR Agent Review check run and summary banner when verification approves", async () => {
    const surface = fakeDurablePrSurface();
    const controls = durablePrSurfaceControls();
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts", severity: "P1" })]);
    configureVerificationThreads([[1, { threadNodeId: "node", isResolved: true }]]);
    await appendReceiptToReviewComment(1, "node");
    const existingReviews = await surface.listPullRequestReviews();
    controls.setPullRequestReviews([
      ...existingReviews,
      {
        id: 20_000,
        userId: 999,
        authorLogin: "pr-agent[bot]",
        body: "",
        commitId: "old-head",
        htmlUrl: "",
        state: "CHANGES_REQUESTED",
      },
    ]);
    await surface.upsertProgressComment(
      "## PR Agent Review\n\n> [!NOTE]\n> 1 finding blocks merge. CI is passing.\n",
      "## PR Agent Review",
    );

    await runExecution();

    expect(controls.threadBatches).toEqual([
      expect.objectContaining({ event: "APPROVE", commitId: "a".repeat(40) }),
    ]);
    expect(controls.events).toContainEqual(
      expect.objectContaining({ kind: "finishReviewCheck", conclusion: "success" }),
    );
    expect(controls.events).toContainEqual(
      expect.objectContaining({
        kind: "editComment",
        body: expect.stringContaining("> No findings, ready to merge."),
      }),
    );
  });

  it("does not overwrite an incomplete full review check run with success on empty verification", async () => {
    const surface = fakeDurablePrSurface();
    const controls = durablePrSurfaceControls();
    mocks.getLatestReviewVerdictState.mockResolvedValue({
      checkRunIdForHead: 55,
      outcome: "incomplete",
      carriedFromHeadSha: null,
    });
    const existingReviews = await surface.listPullRequestReviews();
    controls.setPullRequestReviews([
      ...existingReviews,
      {
        id: 20_001,
        userId: 999,
        authorLogin: "pr-agent[bot]",
        body: "",
        commitId: "old-head",
        htmlUrl: "",
        state: "CHANGES_REQUESTED",
      },
    ]);

    await runExecution();

    expect(controls.threadBatches).toEqual([]);
    expect(controls.events.some((e) => e.kind === "finishReviewCheck")).toBe(false);
  });

  it("runs the verification agent and publishes when there are open findings", async () => {
    setDefaultBaseSha();
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    mocks.runVerification.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: "b".repeat(40),
            evidence: "fixed",
          },
        ],
      },
    });

    await runExecution();

    expect(mocks.withPrRepositoryView).toHaveBeenCalled();
    expect(mocks.runVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: verificationWorkspace,
        inventory: [expect.objectContaining({ rootCommentId: 1 })],
        pushedCommits: expect.arrayContaining([expect.objectContaining({ sha: "b".repeat(40) })]),
      }),
    );
    expect(mocks.runVerification.mock.calls[0]?.[0]).not.toHaveProperty("rootDir");
    expect(mocks.loadRepoPolicy).not.toHaveBeenCalled();
    expect(mocks.publishVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          verdicts: expect.arrayContaining([expect.objectContaining({ verdict: "fixed" })]),
        }),
        changedFilePaths: [],
        policyResult: { kind: "absent" },
      }),
    );
    expect(
      durablePrSurfaceControls().events.some((event) => event.kind === "listCommitCompareFiles"),
    ).toBe(true);
  });

  it("passes an ok base snapshot through to verification publish", async () => {
    const baseSha = "c".repeat(40);
    durablePrSurfaceControls().setPullRequest({
      title: "",
      body: null,
      additions: 0,
      deletions: 0,
      changed_files: 0,
      state: "open",
      merged: false,
      merged_at: null,
      head: { sha: "a".repeat(40), ref: "branch", repo: { full_name: "o/r" } },
      base: { sha: baseSha, repo: { full_name: "fork/o/r" } },
    });
    const policy = {
      kind: "ok" as const,
      policy: {
        rules: [
          {
            filename: "src.mdc",
            relativePath: ".pr-agent/src.mdc",
            alwaysApply: false,
            globs: ["src/**"],
            body: "existing",
          },
        ],
      },
    };
    mocks.loadRepoPolicy.mockResolvedValue(policy);
    mocks.withPrRepositoryView.mockImplementation(
      async (params: unknown, run: (view: unknown) => Promise<unknown>) => {
        expect(params).toMatchObject({ baseSha });
        return run({
          agentCwd: verificationWorkspace.agentCwd,
          workspace: {
            ...verificationWorkspace,
            policySnapshot: {
              kind: "ok",
              baseSha,
              files: [{ path: ".pr-agent/src.mdc", blobSha: "d".repeat(40), body: "existing\n" }],
              drops: [],
            },
          },
          preflight: {},
        });
      },
    );
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);

    await runExecution();

    expect(mocks.loadRepoPolicy).toHaveBeenCalledWith(
      [{ path: ".pr-agent/src.mdc", body: "existing\n" }],
      expect.any(Number),
    );
    expect(mocks.publishVerification).toHaveBeenCalledWith(
      expect.objectContaining({ policyResult: policy }),
    );
  });

  it("publishes a starter path when the base sha is missing and keeps the prior degradation set", async () => {
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation(() => undefined);
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    mocks.publishVerification.mockResolvedValue({ degradation: ["compare_files_truncated"] });

    await expect(runExecution()).resolves.toMatchObject({
      kind: "completed",
      degradation: ["compare_files_truncated"],
    });

    expect(mocks.withPrRepositoryView.mock.calls[0]?.[0]).not.toHaveProperty("baseSha");
    expect(mocks.loadRepoPolicy).not.toHaveBeenCalled();
    expect(mocks.publishVerification).toHaveBeenCalledWith(
      expect.objectContaining({ policyResult: { kind: "absent" } }),
    );
    expect(warn).toHaveBeenCalledWith(
      "verification_repo_policy_unavailable",
      expect.objectContaining({ reason: "missing_base_sha" }),
    );
  });

  it("fails the run when the freshness head read throws", async () => {
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    vi.spyOn(fakeDurablePrSurface(), "getHead").mockRejectedValueOnce(
      new Error("head unavailable"),
    );

    await expect(runExecution()).rejects.toThrow("head unavailable");

    expect(mocks.withPrRepositoryView).not.toHaveBeenCalled();
    expect(mocks.publishVerification).not.toHaveBeenCalled();
  });

  it("gates skipped-reply paths on the push-delta compare when pushBeforeSha is present", async () => {
    const beforeSha = "c".repeat(40);
    mockDurableExecution(
      item({
        payload: { repositorySizeKb: 100, pushBeforeSha: beforeSha },
      }),
    );
    seedBotFindingThreads([
      findingThread(1, { path: "src/app.ts" }),
      findingThread(2, { path: "src/other.ts" }),
    ]);
    configureVerificationThreads([
      [1, { threadNodeId: "node-1", isResolved: false }],
      [2, { threadNodeId: "node-2", isResolved: false }],
    ]);
    durablePrSurfaceControls().setChangedFilesResult({
      files: [
        { filename: "src/app.ts", status: "modified", additions: 1, deletions: 0, changes: 1 },
        { filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 },
      ],
      truncated: false,
      omittedCountLowerBound: 0,
      totalChanges: 20,
      headSha: "a".repeat(40),
    });
    durablePrSurfaceControls().setCommitCompareFilesResult({
      files: ["src/delta.ts", "src/app.ts"],
      truncated: false,
    });
    mocks.runVerification.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "skipped",
            threadRootCommentId: 1,
            reason: "still open",
          },
          {
            verdict: "skipped",
            threadRootCommentId: 2,
            reason: "still open",
          },
        ],
      },
    });

    await runExecution();

    expect(
      durablePrSurfaceControls().events.some(
        (event) =>
          event.kind === "listCommitCompareFiles" &&
          event.base === beforeSha &&
          event.head === "a".repeat(40),
      ),
    ).toBe(true);
    expect(mocks.publishVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        changedFilePaths: ["src/delta.ts", "src/app.ts"],
      }),
    );
  });

  it("uses an empty changedFilePaths set when pushBeforeSha is absent", async () => {
    seedBotFindingThreads([
      findingThread(1, { path: "src/app.ts" }),
      findingThread(2, { path: "src/other.ts" }),
    ]);
    configureVerificationThreads([
      [1, { threadNodeId: "node-1", isResolved: false }],
      [2, { threadNodeId: "node-2", isResolved: false }],
    ]);
    durablePrSurfaceControls().setChangedFilesResult({
      files: [
        { filename: "src/app.ts", status: "modified", additions: 1, deletions: 0, changes: 1 },
        { filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 },
      ],
      truncated: false,
      omittedCountLowerBound: 0,
      totalChanges: 20,
      headSha: "a".repeat(40),
    });
    mocks.runVerification.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "skipped",
            threadRootCommentId: 1,
            reason: "still open",
          },
          {
            verdict: "skipped",
            threadRootCommentId: 2,
            reason: "still open",
          },
        ],
      },
    });

    await runExecution();

    expect(
      durablePrSurfaceControls().events.some((event) => event.kind === "listCommitCompareFiles"),
    ).toBe(false);
    expect(mocks.runVerification).toHaveBeenCalledWith(
      expect.objectContaining({ compareFilesTruncated: false }),
    );
    expect(mocks.publishVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        changedFilePaths: [],
        changedFilePathsTruncated: false,
        changedMembershipComplete: false,
      }),
    );
  });

  it("throws when the agent does not submit a payload", async () => {
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    mocks.runVerification.mockResolvedValue({
      submitted: false,
      payload: null,
    });

    await expect(runExecution()).rejects.toThrow(
      "Verification run ended without submitVerification",
    );
    expect(mocks.publishVerification).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "fresh head × slash",
      source: "slash" as const,
      liveHeadSha: "a".repeat(40),
      expected: { kind: "completed" },
      publishes: true,
    },
    {
      label: "fresh head × auto",
      source: "auto" as const,
      liveHeadSha: "a".repeat(40),
      expected: { kind: "completed" },
      publishes: true,
    },
    {
      label: "stale head × slash",
      source: "slash" as const,
      liveHeadSha: "f".repeat(40),
      expected: STALE_VERIFICATION_RESULT,
      publishes: false,
    },
    {
      label: "stale head × auto",
      source: "auto" as const,
      liveHeadSha: "f".repeat(40),
      expected: STALE_VERIFICATION_RESULT,
      publishes: false,
    },
  ] as const)(
    "maps $label publish-gate outcome",
    async ({ source, liveHeadSha, expected, publishes }) => {
      const boundHeadSha = "a".repeat(40);
      setDefaultBaseSha();
      const workItem = item({ source });
      seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
      mocks.runVerification.mockResolvedValue({
        submitted: true,
        payload: {
          verdicts: [
            {
              verdict: "fixed",
              threadRootCommentId: 1,
              commitSha: "b".repeat(40),
              evidence: "fixed",
            },
          ],
        },
      });
      durablePrSurfaceControls().setHeadSha(liveHeadSha);
      const infoSpy = vi.spyOn(evlog, "logInfo");

      let executeResult: unknown;
      configureExecution(async (spec) => {
        executeResult = await spec.execute(
          workItem,
          createDurableExecutionContext({
            pool,
            item: workItem,
            prSurface: fakeDurablePrSurface(),
            headSha: boundHeadSha,
            leaseEpoch: 1,
            job: makeDurableJobMetadata(),
            beginAttempt: async () => mockWorkClaim(),
            signal: new AbortController().signal,
            getClaim: () => undefined,
            getEscalation: () => undefined,
          }),
        );
      });

      await runExecution();

      expect(executeResult).toMatchObject(expected);
      expect(mocks.publishVerification).toHaveBeenCalledTimes(publishes ? 1 : 0);
      if (!publishes) {
        expect(infoSpy).toHaveBeenCalledWith(
          "verification_publish_skipped",
          expect.objectContaining({
            reason: "stale_head",
            boundHeadSha,
            latestHeadSha: liveHeadSha,
          }),
        );
      }
      infoSpy.mockRestore();
    },
  );

  it("does not publish when cancel was requested before publish", async () => {
    setDefaultBaseSha();
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    mocks.runVerification.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: "b".repeat(40),
            evidence: "fixed",
          },
        ],
      },
    });
    mocks.shouldSkipWork.mockResolvedValue(true);

    await runExecution();

    expect(mocks.runVerification).toHaveBeenCalled();
    expect(mocks.publishVerification).not.toHaveBeenCalled();
  });

  it("returns publish degradation reasons and emits no failure event", async () => {
    setDefaultBaseSha();
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    mocks.runVerification.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: "b".repeat(40),
            evidence: "fixed",
          },
        ],
      },
    });
    mocks.publishVerification.mockResolvedValue({
      degradation: ["verdict_mapping_incomplete"],
    });
    const warnSpy = vi.spyOn(evlog, "logWarn");

    let executeResult: unknown;
    configureExecution(async (spec) => {
      executeResult = await spec.execute(
        item(),
        createDurableExecutionContext({
          pool,
          item: item(),
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });

    await runExecution();

    expect(executeResult).toMatchObject({
      kind: "completed",
      degradation: ["verdict_mapping_incomplete"],
    });
    expect(warnSpy).toHaveBeenCalledWith(
      "verification_publish_degraded",
      expect.objectContaining({
        resolutionStatus: "ok",
        degradation: ["verdict_mapping_incomplete"],
      }),
    );
    warnSpy.mockRestore();
  });

  it("orders the inventory oldest-first and binds one value to prompt and publish", async () => {
    seedBotFindingThreads([findingThread(3), findingThread(1), findingThread(2)]);
    configureVerificationThreads([
      [3, { threadNodeId: "node-3", isResolved: false }],
      [1, { threadNodeId: "node-1", isResolved: false }],
      [2, { threadNodeId: "node-2", isResolved: false }],
    ]);

    let executeResult: unknown;
    configureExecution(async (spec) => {
      executeResult = await spec.execute(
        item(),
        createDurableExecutionContext({
          pool,
          item: item(),
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });

    await runExecution();

    const runParams = mocks.runVerification.mock.calls[0]?.[0] as {
      inventory: readonly BotFindingThread[];
      escalation?: unknown;
    };
    const publishParams = mocks.publishVerification.mock.calls[0]?.[0] as {
      inventory: readonly BotFindingThread[];
    };
    expect(runParams.inventory.map((thread) => thread.rootCommentId)).toEqual([1, 2, 3]);
    expect(publishParams.inventory).toBe(runParams.inventory);
    expect(runParams.escalation).toBeUndefined();
    expect(executeResult).toMatchObject({ kind: "completed" });
  });

  it("narrows the escalated attempt inventory once and reports inventory_narrowed", async () => {
    const ids = [12, 3, 8, 1, 10, 5, 2, 11, 7, 4, 9, 6];
    seedBotFindingThreads(ids.map((id) => findingThread(id)));
    configureVerificationThreads(
      ids.map((id) => [id, { threadNodeId: `node-${id}`, isResolved: false }] as const),
    );
    const escalation = { attempt: 2, kinds: ["tool_rounds"] as const };

    let executeResult: unknown;
    configureExecution(async (spec) => {
      executeResult = await spec.execute(
        item(),
        createDurableExecutionContext({
          pool,
          item: item(),
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getEscalation: () => escalation,
          getClaim: () => undefined,
        }),
      );
    });

    await runExecution();

    const runParams = mocks.runVerification.mock.calls[0]?.[0] as {
      inventory: readonly BotFindingThread[];
      escalation?: unknown;
    };
    const publishParams = mocks.publishVerification.mock.calls[0]?.[0] as {
      inventory: readonly BotFindingThread[];
    };
    expect(runParams.inventory.map((thread) => thread.rootCommentId)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(publishParams.inventory).toBe(runParams.inventory);
    expect(runParams.escalation).toBe(escalation);
    expect(executeResult).toMatchObject({ kind: "completed", degradation: ["inventory_narrowed"] });
  });

  it("presents an objection on the prompt inventory and the publish call", async () => {
    seedBotFindingThreads([findingThread(1)]);
    configureVerificationThreads([[1, { threadNodeId: "node-1", isResolved: false }]]);
    await addUserObjections(1, [{ id: 50, createdAt: "2026-01-01T14:32:47Z" }]);

    await runExecution();

    const runArg = callArgument(mocks.runVerification);
    const publishArg = callArgument(mocks.publishVerification);
    expect(objectionCommentIds(inventoryThreads(runArg)[0])).toEqual([50]);
    expect(publishArg.inventory).toBe(runArg.inventory);
  });

  it("publishes verdicts without answers when the review comment list is truncated", async () => {
    seedBotFindingThreads([findingThread(1)]);
    configureVerificationThreads([[1, { threadNodeId: "node-1", isResolved: false }]]);
    await addUserObjections(1, [{ id: 50, createdAt: "2026-01-01T14:32:47Z" }]);
    durablePrSurfaceControls().setReviewCommentsTruncated(true);
    mocks.runVerification.mockResolvedValue({
      submitted: true,
      payload: { verdicts: [{ verdict: "skipped", threadRootCommentId: 1, reason: "open" }] },
    });

    let executeResult: unknown;
    configureExecution(async (spec) => {
      executeResult = await spec.execute(
        item(),
        createDurableExecutionContext({
          pool,
          item: item(),
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });
    await runExecution();

    const publishThreads = inventoryThreads(callArgument(mocks.publishVerification));
    expect(mocks.publishVerification).toHaveBeenCalled();
    expect(publishThreads[0]?.objections).toBeUndefined();
    expect(executeResult).toMatchObject({
      degradation: ["objection_detection_incomplete"],
    });
  });

  it("presents the eight oldest objections and reports the cap", async () => {
    seedBotFindingThreads([findingThread(1)]);
    configureVerificationThreads([[1, { threadNodeId: "node-1", isResolved: false }]]);
    await addUserObjections(
      1,
      [50, 51, 52, 53, 54, 55, 56, 57, 58].map((id, index) => ({
        id,
        createdAt: `2026-01-01T14:${String(index).padStart(2, "0")}:00Z`,
      })),
    );

    let executeResult: unknown;
    configureExecution(async (spec) => {
      executeResult = await spec.execute(
        item(),
        createDurableExecutionContext({
          pool,
          item: item(),
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });
    await runExecution();

    expect(objectionCommentIds(inventoryThreads(callArgument(mocks.runVerification))[0])).toEqual([
      50, 51, 52, 53, 54, 55, 56, 57,
    ]);
    expect(executeResult).toMatchObject({
      degradation: ["objection_answers_capped"],
      completion: { objectionsPresented: 8, objectionsDeferredByCap: 1 },
    });
  });

  it("drops an objection with its thread when the escalated inventory narrows", async () => {
    const ids = [12, 3, 8, 1, 10, 5, 2, 11, 7, 4, 9, 6];
    seedBotFindingThreads(ids.map((id) => findingThread(id)));
    configureVerificationThreads(
      ids.map((id) => [id, { threadNodeId: `node-${id}`, isResolved: false }] as const),
    );
    await addUserObjections(12, [{ id: 90, createdAt: "2026-01-01T14:32:47Z" }]);
    const escalation = { attempt: 2, kinds: ["tool_rounds"] as const };

    let executeResult: unknown;
    configureExecution(async (spec) => {
      executeResult = await spec.execute(
        item(),
        createDurableExecutionContext({
          pool,
          item: item(),
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => escalation,
        }),
      );
    });
    await runExecution();

    const threads = inventoryThreads(callArgument(mocks.runVerification));
    expect(rootCommentIds(threads)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(threads.some((thread) => thread.objections != null)).toBe(false);
    expect(executeResult).toMatchObject({ degradation: ["inventory_narrowed"] });
    expect(executeResult).not.toMatchObject({
      degradation: expect.arrayContaining(["objection_answers_capped"]),
    });
  });

  it("continues findings evaluation when reviewThreads GraphQL is permission_denied", async () => {
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    durablePrSurfaceControls().setThreadResolutionStatus(
      "permission_denied",
      "grant Pull requests read for reviewThreads",
    );
    mocks.runVerification.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "skipped",
            threadRootCommentId: 1,
            reason: "still open",
          },
        ],
      },
    });

    let executeResult: unknown;
    configureExecution(async (spec) => {
      executeResult = await spec.execute(
        item(),
        createDurableExecutionContext({
          pool,
          item: item(),
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });

    await runExecution();

    expect(mocks.runVerification).toHaveBeenCalled();
    expect(mocks.publishVerification).toHaveBeenCalled();
    expect(executeResult).toMatchObject({
      kind: "completed",
      degradation: ["thread_resolution_degraded"],
    });
  });

  it.each([
    {
      label: "299 files",
      files: Array.from({ length: 299 }, (_, i) => `src/f${i}.ts`),
      truncated: false,
    },
    {
      label: "300 files",
      files: Array.from({ length: 300 }, (_, i) => `src/f${i}.ts`),
      truncated: true,
    },
  ] as const)("propagates compare truncation for $label pushes", async ({ files, truncated }) => {
    const beforeSha = "c".repeat(40);
    mockDurableExecution(
      item({
        payload: { repositorySizeKb: 100, pushBeforeSha: beforeSha },
      }),
    );
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);
    durablePrSurfaceControls().setChangedFilesResult({
      files: [
        { filename: "src/app.ts", status: "modified", additions: 1, deletions: 0, changes: 1 },
        { filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 },
      ],
      truncated: false,
      omittedCountLowerBound: 0,
      totalChanges: 20,
      headSha: "a".repeat(40),
    });
    durablePrSurfaceControls().setCommitCompareFilesResult({ files: [...files], truncated });
    mocks.runVerification.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "skipped",
            threadRootCommentId: 1,
            reason: "still open",
          },
        ],
      },
    });

    let executeResult: unknown;
    configureExecution(async (spec) => {
      executeResult = await spec.execute(
        item({
          payload: { repositorySizeKb: 100, pushBeforeSha: beforeSha },
        }),
        createDurableExecutionContext({
          pool,
          item: item({
            payload: { repositorySizeKb: 100, pushBeforeSha: beforeSha },
          }),
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });

    await runExecution();

    expect(mocks.runVerification).toHaveBeenCalledWith(
      expect.objectContaining({ compareFilesTruncated: truncated }),
    );
    expect(mocks.publishVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        changedFilePathsTruncated: truncated,
        ...(truncated
          ? {
              changedFilePaths: expect.arrayContaining(["src/app.ts", "README.md"]),
            }
          : { changedFilePaths: files }),
      }),
    );
    expect(executeResult).toMatchObject(
      truncated
        ? { kind: "completed", degradation: ["compare_files_truncated"] }
        : { kind: "completed" },
    );
  });

  it("keeps an open thread when targetThreadCommentIds matches its verification stub", async () => {
    seedBotFindingThreads([
      { ...findingThread(1, { path: "src/app.ts" }), verificationStubCommentId: 50 },
      findingThread(2, { path: "src/other.ts" }),
      findingThread(3, { path: "src/resolved.ts" }),
    ]);
    durablePrSurfaceControls().setThreads(
      new Map([
        [1, { threadNodeId: "PRRT_1", isResolved: false }],
        [2, { threadNodeId: "PRRT_2", isResolved: false }],
        [3, { threadNodeId: "PRRT_3", isResolved: true }],
      ]),
    );
    configureExecution(async (spec) => {
      await spec.execute(
        item({ payload: { repositorySizeKb: 100, targetThreadCommentIds: [50] } }),
        createDurableExecutionContext({
          pool,
          item: item({ payload: { repositorySizeKb: 100, targetThreadCommentIds: [50] } }),
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });

    await runExecution();

    expect(mocks.runVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        inventory: [expect.objectContaining({ rootCommentId: 1 })],
      }),
    );
  });

  it("does not carry once-cadence verdict across heads and stays fail-closed for unreviewed commits", async () => {
    const controls = durablePrSurfaceControls();
    mocks.getLatestReviewVerdictState.mockResolvedValue({
      checkRunIdForHead: null,
      outcome: "incomplete",
    });

    await runExecution();

    expect(mocks.getLatestReviewVerdictState).toHaveBeenCalledWith(
      pool,
      expect.any(String),
      "a".repeat(40),
    );
    expect(controls.events).not.toContainEqual(
      expect.objectContaining({ kind: "finishReviewCheck", conclusion: "success" }),
    );
  });

  it("keeps reopened threads with historical receipts in inventory on push runs", async () => {
    seedBotFindingThreads([
      { ...findingThread(1, { path: "src/app.ts" }), hasOwnResolutionReceipt: true },
    ]);
    durablePrSurfaceControls().setThreads(
      new Map([[1, { threadNodeId: "PRRT_1", isResolved: false }]]),
    );

    await runExecution();

    expect(mocks.runVerification).toHaveBeenCalledWith(
      expect.objectContaining({
        inventory: [expect.objectContaining({ rootCommentId: 1 })],
      }),
    );
  });

  it("does not publish a failure signal on a successful run", async () => {
    seedBotFindingThreads([findingThread(1, { path: "src/app.ts" })]);

    await runExecution();

    expect(mocks.publishVerification).toHaveBeenCalled();
    expect(mocks.publishVerificationFailure).not.toHaveBeenCalled();
    expect(mocks.clearVerificationFailureSignal).toHaveBeenCalledTimes(1);
  });

  it("rejects a fixed verdict citing a pushed commit that modifies an unrelated file", async () => {
    const unrelatedSha = "c".repeat(40);
    setDefaultBaseSha();
    seedBotFindingThreads([findingThread(1, { path: "src/auth.ts", line: 20 })]);
    durablePrSurfaceControls().setChangedFilesResult({
      files: [
        { filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1 },
      ],
      truncated: false,
      omittedCountLowerBound: 0,
      totalChanges: 1,
      headSha: "a".repeat(40),
    });
    durablePrSurfaceControls().setPushedCommits([{ sha: unrelatedSha, subject: "docs: typo" }]);
    mocks.runVerification.mockResolvedValueOnce({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: unrelatedSha,
            evidence: "unrelated docs commit",
          },
        ],
      },
    });

    await expect(runExecution()).rejects.toMatchObject({
      code: "verification.validation_failed",
    });
    expect(mocks.publishVerification).not.toHaveBeenCalled();
  });

  it("loads conversation comments once before the stale-head exit in verification", async () => {
    seedBotFindingThreads([]);
    const controls = durablePrSurfaceControls();
    controls.setHeadSha("f".repeat(40));

    const result = await runExecution();

    expect(result).toEqual(STALE_VERIFICATION_RESULT);
    expect(
      controls.events.filter((event) => event.kind === "listConversationComments"),
    ).toHaveLength(1);
  });

  it("falls back to listing conversation comments when discussion load fails", async () => {
    seedBotFindingThreads([]);
    const surface = fakeDurablePrSurface();
    const controls = durablePrSurfaceControls();
    controls.setHeadSha("f".repeat(40));
    const listConversationComments = surface.listConversationComments;
    const spy = vi
      .spyOn(surface, "listConversationComments")
      .mockRejectedValueOnce(new Error("conversation load failed"))
      .mockImplementation(() => listConversationComments.call(surface));

    const result = await runExecution();

    expect(result).toEqual(STALE_VERIFICATION_RESULT);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(
      controls.events.filter((event) => event.kind === "listConversationComments"),
    ).toHaveLength(1);
    expect(mocks.publishVerificationFailure).not.toHaveBeenCalled();
  });

  it("keeps the stale short-circuit terminal without invoking the clear guard", async () => {
    seedBotFindingThreads([]);
    const controls = durablePrSurfaceControls();
    controls.setHeadSha("f".repeat(40));
    const infoSpy = vi.spyOn(evlog, "logInfo");
    mocks.clearVerificationFailureSignal.mockImplementationOnce(
      async (_params: unknown, beforeWrite?: () => Promise<unknown>) => {
        expect(typeof beforeWrite).toBe("function");
        return undefined;
      },
    );

    const result = await runExecution();

    expect(result).toEqual(STALE_VERIFICATION_RESULT);
    expect(completionGateCounts()).toEqual({
      getHeadSha: 1,
      shouldSkipWork: 1,
      isPrActorLeaseHeld: 1,
    });
    expect(
      controls.events.filter((event) => event.kind === "listConversationComments"),
    ).toHaveLength(1);
    expect(logEvents(infoSpy, "verification_publish_skipped")).toHaveLength(1);
    expect(logEvents(infoSpy, "verification_publish_skipped")[0]?.[1]).toEqual(
      expect.objectContaining({
        reason: "stale_head",
        boundHeadSha: "a".repeat(40),
        latestHeadSha: "f".repeat(40),
      }),
    );
    expect(logEvents(infoSpy, "verification_short_circuit_no_open_findings")).toHaveLength(0);
    infoSpy.mockRestore();
  });

  it("returns the stale terminal from an active clear guard without refreshing the verdict", async () => {
    seedBotFindingThreads([]);
    durablePrSurfaceControls().setHeadSha("f".repeat(40));
    const infoSpy = vi.spyOn(evlog, "logInfo");
    mocks.clearVerificationFailureSignal.mockImplementationOnce(
      async (_params: unknown, beforeWrite?: () => Promise<unknown>) =>
        (await beforeWrite?.()) ?? undefined,
    );

    const result = await runExecution();

    expect(result).toEqual(STALE_VERIFICATION_RESULT);
    expect(mocks.clearVerificationFailureSignal).toHaveBeenCalledTimes(1);
    expect(completionGateCounts()).toEqual({
      getHeadSha: 1,
      shouldSkipWork: 1,
      isPrActorLeaseHeld: 1,
    });
    expect(mocks.getActiveReviewWorkItem).not.toHaveBeenCalled();
    expect(logEvents(infoSpy, "verification_publish_skipped")).toHaveLength(1);
    expect(logEvents(infoSpy, "verification_publish_skipped")[0]?.[1]).toEqual(
      expect.objectContaining({ reason: "stale_head" }),
    );
    expect(logEvents(infoSpy, "verification_short_circuit_no_open_findings")).toHaveLength(0);
    infoSpy.mockRestore();
  });

  it("returns completed without a completion when cancel skips the refreshed verdict", async () => {
    seedBotFindingThreads([]);
    mocks.shouldSkipWork.mockResolvedValue(true);
    const infoSpy = vi.spyOn(evlog, "logInfo");

    const result = await runExecution();

    expect(result).toEqual({ kind: "completed" });
    expect(completionGateCounts()).toEqual({
      getHeadSha: 0,
      shouldSkipWork: 1,
      isPrActorLeaseHeld: 0,
    });
    expect(logEvents(infoSpy, "verification_publish_skipped")).toHaveLength(1);
    expect(logEvents(infoSpy, "verification_publish_skipped")[0]?.[1]).toEqual(
      expect.objectContaining({ reason: "cancel_or_superseded" }),
    );
    expect(logEvents(infoSpy, "verification_short_circuit_no_open_findings")).toHaveLength(0);
    infoSpy.mockRestore();
  });

  it("returns stale short-circuit completion when refresh's second gate sees a stale head", async () => {
    seedBotFindingThreads([]);
    const surface = fakeDurablePrSurface();
    const controls = durablePrSurfaceControls();
    const listThreads = surface.listInlineReviewThreads.bind(surface);
    vi.spyOn(surface, "listInlineReviewThreads").mockImplementation(async () => {
      const result = await listThreads();
      if (controls.events.filter((entry) => entry.kind === "listInlineReviewThreads").length > 1) {
        controls.setHeadSha("f".repeat(40));
      }
      return result;
    });
    const infoSpy = vi.spyOn(evlog, "logInfo");

    const result = await runExecution();

    expect(result).toEqual(STALE_VERIFICATION_RESULT);
    expect(completionGateCounts()).toEqual({
      getHeadSha: 2,
      shouldSkipWork: 2,
      isPrActorLeaseHeld: 2,
    });
    expect(logEvents(infoSpy, "verification_publish_skipped")).toHaveLength(1);
    expect(logEvents(infoSpy, "verification_publish_skipped")[0]?.[1]).toEqual(
      expect.objectContaining({ reason: "stale_head" }),
    );
    expect(logEvents(infoSpy, "verification_short_circuit_no_open_findings")).toHaveLength(0);
    infoSpy.mockRestore();
  });

  it("throws when verification is aborted before the short-circuit branch", async () => {
    seedBotFindingThreads([]);
    const controller = new AbortController();
    controller.abort();
    const workItem = item();
    configureExecution(async (spec) =>
      spec.execute(
        workItem,
        createDurableExecutionContext({
          pool,
          item: workItem,
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: controller.signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      ),
    );

    await expect(runExecution()).rejects.toMatchObject({
      code: "agent_work.execution_aborted",
    });
    expect(mocks.clearVerificationFailureSignal).not.toHaveBeenCalled();
    expect(completionGateCounts()).toEqual({
      getHeadSha: 0,
      shouldSkipWork: 0,
      isPrActorLeaseHeld: 0,
    });
  });

  it("throws when verification is aborted after the active clear guard passes", async () => {
    seedBotFindingThreads([]);
    const controller = new AbortController();
    mocks.clearVerificationFailureSignal.mockImplementationOnce(
      async (_params: unknown, beforeWrite?: () => Promise<unknown>) => {
        await beforeWrite?.();
        controller.abort();
        return undefined;
      },
    );
    const workItem = item();
    configureExecution(async (spec) =>
      spec.execute(
        workItem,
        createDurableExecutionContext({
          pool,
          item: workItem,
          prSurface: fakeDurablePrSurface(),
          headSha: "a".repeat(40),
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: controller.signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      ),
    );

    await expect(runExecution()).rejects.toMatchObject({
      code: "agent_work.execution_aborted",
    });
    expect(completionGateCounts()).toEqual({
      getHeadSha: 1,
      shouldSkipWork: 1,
      isPrActorLeaseHeld: 1,
    });
    expect(mocks.getActiveReviewWorkItem).not.toHaveBeenCalled();
  });

  it("reads the finding summary from loaded conversation comments without relisting", async () => {
    const surface = fakeDurablePrSurface();
    const controls = durablePrSurfaceControls();
    const summaryId = mintFindingId();
    const conversationComments = [
      {
        id: 77,
        inReplyToId: null,
        authorLogin: "pr-agent[bot]",
        authorType: "Bot",
        authorUserId: 999,
        body: `${REVIEW_SUMMARY_SENTINEL}\n${renderFindingRowMarker({
          id: summaryId,
          lens: "review",
          severity: "P2",
          path: "src/app.ts",
          line: 12,
          title: "Summary finding",
        })}`,
      },
    ];

    const inventory = await loadFindingInventoryFromThreads(surface, {
      threads: { status: "ok", threads: [] },
      botUserId: 999,
      renames: new Map(),
      deletedPaths: new Set(),
      conversationComments,
    });

    expect(inventory.findings.get(summaryId)).toMatchObject({
      source: "summary",
      line: 12,
      title: "Summary finding",
    });
    expect(inventory.summaryUrl).toBe("https://github.com/o/r/pull/1#issuecomment-77");
    expect(controls.events.some((event) => event.kind === "listConversationComments")).toBe(false);
  });

  it("publishes one failure signal from the terminal failure hook", async () => {
    let hooked = false;
    configureExecution(async (spec) => {
      await spec.onTerminalFailure?.(
        item(),
        fakeDurablePrSurface(),
        new Error("provider timeout"),
        1,
      );
      hooked = true;
    });

    await runExecution();

    expect(hooked).toBe(true);
    expect(mocks.publishVerificationFailure).toHaveBeenCalledTimes(1);
    expect(mocks.publishVerificationFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        workItemId: "wi-1",
        resourceKey: expect.any(String),
        headSha: "a".repeat(40),
        leaseEpoch: 1,
        reason: "generic",
      }),
    );
    expect(mocks.publishVerification).not.toHaveBeenCalled();
  });

  it("propagates billing reason and posts a slash fallback reply when no review summary comment exists", async () => {
    mocks.publishVerificationFailure.mockResolvedValueOnce({
      headSha: "a".repeat(40),
      commentId: 0,
      surface: "ci_cell",
    });
    const billingError = new AppError({
      domain: "provider",
      kind: "billing_exhausted",
      message: "402 raw-secret-credit-error",
      context: { httpStatus: 402, billingReason: "http_402" },
    });
    configureExecution(async (spec) => {
      await spec.onTerminalFailure?.(
        { ...item(), source: "slash" },
        fakeDurablePrSurface(),
        billingError,
        1,
      );
    });

    await runExecution();

    expect(mocks.publishVerificationFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        workItemId: "wi-1",
        reason: "billing",
      }),
    );
    expect(vi.mocked(publishOnce)).toHaveBeenCalledWith(
      expect.objectContaining({
        operationKey: verificationFailureReplyOperationKey("o/r#1"),
        leaseEpoch: 1,
      }),
    );
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain(
      VERIFICATION_BILLING_FAILURE_TEXT,
    );
    expect(durablePrSurfaceControls().replies[0]?.body).not.toContain("raw-secret-credit-error");

    resetDurablePrSurface({ headSha: "a".repeat(40) });
    mocks.publishVerificationFailure.mockClear();
    mocks.publishVerificationFailure.mockResolvedValueOnce({
      headSha: "a".repeat(40),
      commentId: 0,
      surface: "ci_cell",
    });
    const authError = new AppError({
      domain: "provider",
      kind: "auth_failed",
      message: "401 raw-secret-key",
      context: { httpStatus: 401 },
    });
    configureExecution(async (spec) => {
      await spec.onTerminalFailure?.(
        { ...item(), source: "slash" },
        fakeDurablePrSurface(),
        authError,
        1,
      );
    });
    await runExecution();

    expect(mocks.publishVerificationFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        workItemId: "wi-1",
        reason: "auth",
      }),
    );
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain(VERIFICATION_AUTH_FAILURE_TEXT);
    expect(durablePrSurfaceControls().replies[0]?.body).not.toContain("raw-secret-key");
  });
});
