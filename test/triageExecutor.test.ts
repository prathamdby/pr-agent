vi.mock("../src/agentWork/publishOnce.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agentWork/publishOnce.ts")>();
  return {
    ...actual,
    createPublishContext: (
      client: import("pg").Pool | import("pg").PoolClient,
      identity: import("../src/agentWork/publishOnce.ts").PublicationIdentity,
    ) =>
      actual.createPublishContext(client, identity, {
        ...actual.postgresPublishRecords,
        completed: async (...args: Parameters<typeof actual.postgresPublishRecords.completed>) =>
          args[4] === "triage_push"
            ? mocks.completed(...args)
            : (await mocks.done(...args))
              ? {}
              : null,
        latest: mocks.latest,
        withoutNewer: mocks.withoutNewer,
        write: mocks.write,
      }),
    reconcilePendingIntents: vi.fn(async () => ({ reconciled: 0, stillPending: 0 })),
    findCompletedPublishRecordId: vi.fn(async () => null),
  };
});
import { createFakePublishStore } from "./helpers/fakePublishStore.ts";
const publishStoreState = vi.hoisted(() => {
  let store: import("../src/agentWork/publishOnce.ts").PublishIntentStore;
  return {
    get store() {
      return store;
    },
    set store(value) {
      store = value;
    },
  };
});
vi.mock("../src/agentWork/operationIntentRepository.ts", async () => {
  const { operationIntentRepositoryMock } = await import("./helpers/operationIntentMock.ts");
  return operationIntentRepositoryMock(publishStoreState);
});
beforeEach(() => {
  publishStoreState.store = createFakePublishStore();
});

import { createDurableExecutionContext } from "../src/agentWork/durableJob.ts";
import { makeDurableJobMetadata } from "./helpers/executorDurableHarness.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { mockWorkClaim } from "./helpers/executorDurableHarness.ts";
import type { PgBoss } from "pg-boss";
import type { EscalationPlan } from "../src/agentWork/retryPolicy.ts";
import { AppError } from "../src/errors/appError.ts";
import {
  TriageCancelledError,
  TriageClosedPullRequestError,
} from "../src/agent/triage/triagePolicy.ts";
import {
  TRIAGE_ALL_PRIOR_FINDINGS_RESOLVED,
  TRIAGE_BULK_PREVIEW_STALE,
  TRIAGE_BULK_REQUIRES_PREVIEW,
  TRIAGE_CLOSED_PR_NOTICE,
  TRIAGE_FAILURE_MESSAGE,
  TRIAGE_PREVIEW_SENTINEL,
  TRIAGE_STALE_HEAD_NOTICE,
  TRIAGE_SUMMARY_SENTINEL,
  TRIAGE_THREAD_NOT_ELIGIBLE,
} from "../src/settings/index.ts";
import { makeTestConfig } from "./helpers/config.ts";
import {
  durablePrSurfaceControls,
  fakeDurablePrSurface,
  resetDurablePrSurface,
  seedBotFindingThreads,
  seedReviewCommentGraph,
} from "./helpers/executorDurableHarness.ts";
import { TRIAGE_REPLAY_SKIP_REASON, TRIAGE_SECRET_SKIP_REASON } from "../src/settings/index.ts";
import * as prSurfaceModule from "../src/github/prSurface.ts";
import * as prActorLease from "../src/agentWork/prActorLease.ts";

const mocks = vi.hoisted(() => ({
  getAppBotIdentity: vi.fn(),
  withWritablePrCheckout: vi.fn(),
  runFullPrTriage: vi.fn(),
  replayPreviewHunks: vi.fn(),
  parseStoredTriagePushDetail: vi.fn(),
  parseStoredTriagePreviewDetail: vi.fn(),
  publishTriage: vi.fn(),
  publishTriagePreview: vi.fn(),
  publishTriageReportOnly: vi.fn(),
  write: vi.fn(),
  completed: vi.fn(),
  withoutNewer: vi.fn(),
  latest: vi.fn(),
  done: vi.fn(),
  listTriageEligibleInlineReviews: vi.fn(),
  shouldSkipWork: vi.fn(),
}));

vi.mock("../src/db/postgres.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/db/postgres.ts")>()),
  inTransaction: async (
    client: import("pg").PoolClient,
    fn: (client: import("pg").PoolClient) => Promise<unknown>,
  ): Promise<unknown> => fn(client),
}));

vi.mock("../src/github/appAuth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/appAuth.ts")>()),
  getAppBotIdentity: mocks.getAppBotIdentity,
}));

vi.mock("../src/github/reviewThreadResolution.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/reviewThreadResolution.ts")>()),
  warnReviewThreadResolutionDegraded: vi.fn(),
}));

vi.mock("../src/prWorkspace/writablePrCheckout.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/prWorkspace/writablePrCheckout.ts")>();
  return {
    ...actual,
    withWritablePrCheckout: mocks.withWritablePrCheckout,
  };
});

vi.mock("../src/agent/triage/triageRun.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/triage/triageRun.ts")>()),
  runFullPrTriage: mocks.runFullPrTriage,
}));

vi.mock("../src/agent/triage/triageRender.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/triage/triageRender.ts")>();
  return { ...actual, replayPreviewHunks: mocks.replayPreviewHunks };
});

vi.mock("../src/agent/triage/publishTriage.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/triage/publishTriage.ts")>()),
  parseStoredTriagePreviewDetail: mocks.parseStoredTriagePreviewDetail,
  publishTriage: mocks.publishTriage,
  publishTriagePreview: mocks.publishTriagePreview,
  publishTriageReportOnly: mocks.publishTriageReportOnly,
}));

vi.mock("../src/agentWork/publishRecordRepository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/publishRecordRepository.ts")>()),
  listTriageEligibleInlineReviews: mocks.listTriageEligibleInlineReviews,
}));

vi.mock("../src/agentWork/prActorLease.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agentWork/prActorLease.ts")>();
  return {
    ...actual,
    assertPrActorLeaseHeld: vi.fn().mockResolvedValue(undefined),
    isPrActorLeaseHeld: vi.fn().mockResolvedValue(true),
    lockPrActorLeaseForUpdate: vi.fn().mockResolvedValue(undefined),
  };
});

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

import * as artifactRepo from "../src/agentWork/workOutputArtifactRepository.ts";
import { createWorkDefinitions } from "../src/agentWork/worker.ts";
import { openInstallationSurface } from "../src/agentWork/installationSurface.ts";
import { makeTriageWorkItem } from "./helpers/agentWorkItems.ts";

let runExecution: (executionPool?: Pool) => Promise<unknown>;
function configureExecution(
  run: (definition: ReturnType<typeof createWorkDefinitions>["triage"]) => Promise<unknown>,
) {
  runExecution = (executionPool = pool) =>
    run(
      createWorkDefinitions({
        cfg,
        pool: executionPool,
        boss,
        installationSurface: openInstallationSurface(),
      }).triage,
    );
}

const cfg = makeTestConfig();
const pool = {} as Pool;
const boss = {} as PgBoss;

function item(overrides: Parameters<typeof makeTriageWorkItem>[0] = {}) {
  return makeTriageWorkItem({ headSha: "head", ...overrides });
}

function mockDurableExecution(
  workItem = item(),
  executionEnv: { escalation?: EscalationPlan } = {},
) {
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
        getEscalation: () => executionEnv.escalation,
        getClaim: () => undefined,
      }),
    ),
  );
}

function storedPreview(
  overrides: {
    readonly headSha?: string;
    readonly threadRootCommentIds?: readonly number[];
    readonly hunks?: readonly {
      readonly threadRootCommentId: number;
      readonly subject: string;
      readonly diff: string;
    }[];
  } = {},
) {
  const threadRootCommentIds = overrides.threadRootCommentIds ?? [1];
  return {
    headSha: overrides.headSha ?? "a".repeat(40),
    threadRootCommentIds,
    hunks:
      overrides.hunks ??
      threadRootCommentIds.map((threadRootCommentId) => ({
        threadRootCommentId,
        subject: "fix: app",
        diff: "diff --git a/src/app.ts b/src/app.ts\n+ok\n",
      })),
    payload: {
      verdicts: threadRootCommentIds.map((threadRootCommentId) => ({
        verdict: "fixed" as const,
        threadRootCommentId,
        commitSha: "c".repeat(40),
        evidence: "fixed",
      })),
    },
  };
}

function configureDefaultThreads(
  entries: ReadonlyArray<readonly [number, { threadNodeId: string; isResolved: boolean }]>,
) {
  durablePrSurfaceControls().setThreads(new Map(entries));
}

describe("triage work definition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDurablePrSurface();
    vi.spyOn(prSurfaceModule, "createPrSurface").mockImplementation(() => fakeDurablePrSurface());
    mockDurableExecution();
    configureDefaultThreads([[1, { threadNodeId: "node", isResolved: false }]]);
    mocks.getAppBotIdentity.mockResolvedValue({ userId: 999, login: "pr-agent[bot]" });
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/app.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · Bug",
        humanReplies: [],
        threadUrl: "https://github.test/thread",
      },
    ]);
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [],
        listCommittedDetails: () => [],
      }),
    );
    mocks.replayPreviewHunks.mockResolvedValue({
      commitByThreadRootCommentId: new Map([[1, "d".repeat(40)]]),
      commitErrors: [],
    });
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: { verdicts: [{ verdict: "skipped", threadRootCommentId: 1, reason: "later" }] },
      commitByThreadRootCommentId: new Map(),
      commitErrors: [],
    });
    mocks.parseStoredTriagePushDetail.mockImplementation((detail) => ({
      payload: detail.payload,
      commits: detail.commits,
      pushOutcome:
        detail.pushOutcome ??
        (detail.staleHead === true
          ? "stale"
          : detail.commits?.length > 0
            ? "pushed"
            : "not-needed"),
      pushedHeadSha: detail.pushedHeadSha,
    }));
    mocks.publishTriage.mockResolvedValue({
      pushOutcome: "pushed",
      missingThreadAction: false,
    });
    mocks.publishTriageReportOnly.mockResolvedValue(undefined);
    mocks.publishTriagePreview.mockImplementation(
      async (params: {
        prSurface: { upsertProgressComment: (body: string, sentinel: string) => Promise<unknown> };
        inventory: { rootCommentId: number }[];
        hunks: unknown[];
        headSha: string;
      }) => {
        await params.prSurface.upsertProgressComment(
          TRIAGE_PREVIEW_SENTINEL,
          TRIAGE_PREVIEW_SENTINEL,
        );
        await mocks.write(pool, {
          step: "triage_preview",
          detail: {
            headSha: params.headSha,
            threadRootCommentIds: params.inventory.map((thread) => thread.rootCommentId),
            hunks: params.hunks,
            payload: "payload" in params ? params.payload : undefined,
          },
        });
      },
    );
    mocks.parseStoredTriagePreviewDetail.mockImplementation((detail) => detail);
    mocks.write.mockResolvedValue(undefined);
    mocks.completed.mockReset().mockResolvedValue(null);
    mocks.withoutNewer.mockReset().mockResolvedValue(null);
    mocks.latest.mockReset().mockResolvedValue(null);
    mocks.done.mockResolvedValue(false);
    mocks.listTriageEligibleInlineReviews.mockResolvedValue(new Map());
    mocks.shouldSkipWork.mockResolvedValue(false);
    seedReviewCommentGraph([]);
    durablePrSurfaceControls().setGithubUser(42, {
      id: 42,
      login: "alice",
      name: "Alice",
      email: null,
      type: "User",
    });
  });

  it("runs triage and publishes", async () => {
    const escalation = { attempt: 2, kinds: ["tool_rounds"] } as const;
    mockDurableExecution(item(), { escalation });

    await runExecution();

    expect(mocks.withWritablePrCheckout).toHaveBeenCalled();
    expect(mocks.runFullPrTriage).toHaveBeenCalledWith(expect.objectContaining({ escalation }));
    expect(mocks.publishTriage).toHaveBeenCalled();
  });

  it("handles closure after commit and before push as degraded no-push triage", async () => {
    const { publishTriage: realPublishTriage } = await vi.importActual<
      typeof import("../src/agent/triage/publishTriage.ts")
    >("../src/agent/triage/publishTriage.js");
    mocks.publishTriage.mockImplementation(realPublishTriage);
    const committedSha = "c".repeat(40);
    const committed = [{ sha: committedSha, subject: "fix: app", diff: "+ok\n" }];
    const gitPush = vi.fn(async () => undefined);
    const payload = {
      verdicts: [
        {
          verdict: "fixed" as const,
          threadRootCommentId: 1,
          commitSha: committedSha,
          evidence: "fixed",
        },
      ],
    };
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
    mocks.withWritablePrCheckout.mockImplementation(async (params, run) => {
      const checkout = {
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(async () => {
          await params.beforeCommit?.();
          durablePrSurfaceControls().setPullRequest({
            additions: 1,
            deletions: 0,
            title: "",
            body: null,
            changed_files: 1,
            state: "closed",
            merged: false,
            merged_at: null,
            head: { sha: "a".repeat(40) },
          });
          return { sha: committedSha, diff: "+ok\n" };
        }),
        push: vi.fn(async () => {
          await params.beforePush?.();
          await gitPush();
        }),
        listCommittedShas: () => committed.map((entry) => entry.sha),
        listCommittedDetails: () => [...committed],
      };
      return run(checkout);
    });
    mocks.runFullPrTriage.mockImplementation(async ({ checkout }) => {
      await checkout.commit({ files: ["src/app.ts"], subject: "fix: app" });
      return {
        submitted: true,
        payload,
      };
    });
    const publishPool = {
      query: vi.fn(async () => ({ rows: [] })),
    } as unknown as Pool;

    await runExecution(publishPool);

    expect(executeResult).toMatchObject({ kind: "completed", degradation: ["push_closed"] });
    expect(gitPush).not.toHaveBeenCalled();
    const progress = durablePrSurfaceControls().getProgressComment(TRIAGE_SUMMARY_SENTINEL);
    expect(progress?.body).toContain("Triage was cancelled because the pull request is closed");
    expect(mocks.write).toHaveBeenCalledWith(
      publishPool,
      expect.objectContaining({
        step: "triage_push",
        detail: expect.objectContaining({
          pushOutcome: "closed",
          attemptedShas: [committedSha],
        }),
      }),
    );
  });

  it("handles closure that lands while the push is in flight as degraded no-push triage", async () => {
    const { publishTriage: realPublishTriage } = await vi.importActual<
      typeof import("../src/agent/triage/publishTriage.ts")
    >("../src/agent/triage/publishTriage.js");
    mocks.publishTriage.mockImplementation(realPublishTriage);
    const committedSha = "c".repeat(40);
    const committed = [{ sha: committedSha, subject: "fix: app", diff: "+ok\n" }];
    const gitPush = vi.fn(async () => {
      durablePrSurfaceControls().setPullRequest({
        additions: 1,
        deletions: 0,
        title: "",
        body: null,
        changed_files: 1,
        state: "closed",
        merged: true,
        merged_at: "2026-01-01T00:00:00Z",
        head: { sha: "a".repeat(40) },
      });
    });
    const payload = {
      verdicts: [
        {
          verdict: "fixed" as const,
          threadRootCommentId: 1,
          commitSha: committedSha,
          evidence: "fixed",
        },
      ],
    };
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
    mocks.withWritablePrCheckout.mockImplementation(async (params, run) => {
      const checkout = {
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(async () => {
          await params.beforeCommit?.();
          return { sha: committedSha, diff: "+ok\n" };
        }),
        push: vi.fn(async () => {
          await params.beforePush?.();
          await gitPush();
        }),
        listCommittedShas: () => committed.map((entry) => entry.sha),
        listCommittedDetails: () => [...committed],
      };
      return run(checkout);
    });
    mocks.runFullPrTriage.mockImplementation(async ({ checkout }) => {
      await checkout.commit({ files: ["src/app.ts"], subject: "fix: app" });
      return {
        submitted: true,
        payload,
      };
    });
    const publishPool = {
      query: vi.fn(async () => ({ rows: [] })),
    } as unknown as Pool;

    await runExecution(publishPool);

    expect(executeResult).toMatchObject({ kind: "completed", degradation: ["push_closed"] });
    expect(gitPush).toHaveBeenCalledTimes(1);
    expect(durablePrSurfaceControls().replies).toHaveLength(0);
    expect(
      durablePrSurfaceControls().events.some((event) => event.kind === "resolveInlineReviewThread"),
    ).toBe(false);
    const progress = durablePrSurfaceControls().getProgressComment(TRIAGE_SUMMARY_SENTINEL);
    expect(progress?.body).toContain(TRIAGE_CLOSED_PR_NOTICE);
    expect(progress?.body).not.toContain("Pushed commits:");
    const pushRecords = mocks.write.mock.calls.flatMap(([, params]) =>
      params.step === "triage_push" ? [params.detail] : [],
    );
    expect(pushRecords).toEqual([
      expect.objectContaining({ pushOutcome: "closed", attemptedShas: [committedSha] }),
    ]);
    expect(pushRecords[0]).not.toHaveProperty("pushedShas");
  });

  it("stops before fetching branch information when cancellation is observed", async () => {
    mocks.shouldSkipWork.mockResolvedValue(true);

    await expect(runExecution()).rejects.toMatchObject({
      code: "triage.cancelled",
    });

    expect(durablePrSurfaceControls().events.some((event) => event.kind === "getHead")).toBe(false);
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
    expect(mocks.publishTriageReportOnly).not.toHaveBeenCalled();
  });

  it("blocks tool writes and commit/push after the lease is stolen", async () => {
    const committedSha = "c".repeat(40);
    const diff = "diff --git a/src/app.ts b/src/app.ts\n+ok\n";
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [committedSha],
        listCommittedDetails: () => [{ sha: committedSha, subject: "fix: app", diff }],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          { verdict: "fixed", threadRootCommentId: 1, commitSha: committedSha, evidence: "fixed" },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });
    await runExecution();
    const produceCheckoutParams = mocks.withWritablePrCheckout.mock.calls[0]?.[0];
    const projectCheckoutParams = mocks.withWritablePrCheckout.mock.calls[1]?.[0];
    const triageParams = mocks.runFullPrTriage.mock.calls[0]?.[0];
    vi.mocked(prActorLease.isPrActorLeaseHeld).mockResolvedValue(false);
    await expect(produceCheckoutParams.beforeCommit()).rejects.toMatchObject({
      code: "triage.cancelled",
    });
    await expect(produceCheckoutParams.beforePush()).rejects.toMatchObject({
      code: "triage.produce_push_blocked",
    });
    await expect(projectCheckoutParams.beforeCommit()).rejects.toMatchObject({
      code: "triage.cancelled",
    });
    await expect(projectCheckoutParams.beforePush()).rejects.toMatchObject({
      code: "triage.cancelled",
    });
    await expect(triageParams.refreshBeforeTool("commitFix")).rejects.toMatchObject({
      code: "triage.cancelled",
    });
    vi.mocked(prActorLease.isPrActorLeaseHeld).mockResolvedValue(true);
  });

  it("stops before publishing an empty-inventory report when cancellation arrives", async () => {
    seedBotFindingThreads([]);
    configureDefaultThreads([]);
    mocks.shouldSkipWork
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await expect(runExecution()).rejects.toMatchObject({
      code: "triage.cancelled",
    });

    expect(mocks.publishTriageReportOnly).not.toHaveBeenCalled();
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
  });

  it("stops before resuming a stored push when cancellation arrives", async () => {
    mocks.shouldSkipWork
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await expect(runExecution()).rejects.toMatchObject({
      code: "triage.cancelled",
    });

    expect(mocks.completed).not.toHaveBeenCalled();
    expect(mocks.withoutNewer).not.toHaveBeenCalled();
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
    expect(mocks.publishTriage).not.toHaveBeenCalled();
  });

  it("passes durable cancellation and final PR-state guards through the seams", async () => {
    const committedSha = "c".repeat(40);
    const diff = "diff --git a/src/app.ts b/src/app.ts\n+ok\n";
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [committedSha],
        listCommittedDetails: () => [{ sha: committedSha, subject: "fix: app", diff }],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          { verdict: "fixed", threadRootCommentId: 1, commitSha: committedSha, evidence: "fixed" },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });
    await runExecution();

    const produceParams = mocks.withWritablePrCheckout.mock.calls[0]?.[0] as {
      beforeCommit: () => Promise<void>;
      beforePush: () => Promise<void>;
    };
    const projectParams = mocks.withWritablePrCheckout.mock.calls[1]?.[0] as {
      beforeCommit: () => Promise<void>;
      beforePush: () => Promise<void>;
    };
    const triageParams = mocks.runFullPrTriage.mock.calls[0]?.[0] as {
      refreshBeforeTool: (toolName: string) => Promise<void>;
    };

    await expect(produceParams.beforeCommit()).resolves.toBeUndefined();
    await expect(produceParams.beforePush()).rejects.toMatchObject({
      code: "triage.produce_push_blocked",
    });
    await expect(projectParams.beforeCommit()).resolves.toBeUndefined();
    await expect(projectParams.beforePush()).resolves.toBeUndefined();

    durablePrSurfaceControls().setPullRequest({
      additions: 0,
      deletions: 0,
      title: "",
      body: null,
      changed_files: 0,
      state: "closed",
      merged: false,
      merged_at: null,
      head: { sha: "a".repeat(40) },
    });
    await expect(produceParams.beforeCommit()).rejects.toMatchObject({
      code: "triage.closed_pull_request",
    });
    await expect(projectParams.beforeCommit()).rejects.toMatchObject({
      code: "triage.closed_pull_request",
    });
    await expect(projectParams.beforePush()).rejects.toMatchObject({
      code: "triage.closed_pull_request",
    });

    mocks.shouldSkipWork.mockResolvedValue(true);
    await expect(triageParams.refreshBeforeTool("commitFix")).rejects.toMatchObject({
      code: "triage.cancelled",
    });
  });

  it.each([
    ["closed", false, null],
    ["merged", true, "2026-01-01T00:00:00Z"],
  ] as const)("blocks both write guards for a %s PR", async (_label, merged, mergedAt) => {
    const committedSha = "c".repeat(40);
    const diff = "diff --git a/src/app.ts b/src/app.ts\n+ok\n";
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [committedSha],
        listCommittedDetails: () => [{ sha: committedSha, subject: "fix: app", diff }],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          { verdict: "fixed", threadRootCommentId: 1, commitSha: committedSha, evidence: "fixed" },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });
    await runExecution();
    const projectParams = mocks.withWritablePrCheckout.mock.calls[1]?.[0] as {
      beforeCommit: () => Promise<void>;
      beforePush: () => Promise<void>;
    };
    durablePrSurfaceControls().setPullRequest({
      additions: 0,
      deletions: 0,
      title: "",
      body: null,
      changed_files: 0,
      state: "closed",
      merged,
      merged_at: mergedAt,
      head: { sha: "a".repeat(40) },
    });

    await expect(projectParams.beforeCommit()).rejects.toMatchObject({
      code: "triage.closed_pull_request",
    });
    await expect(projectParams.beforePush()).rejects.toMatchObject({
      code: "triage.closed_pull_request",
    });
  });

  it("passes human commit attribution when commenter resolves", async () => {
    mockDurableExecution(
      item({
        payload: {
          source: "slash",
          commentId: 5,
          scope: "all",
          replyTarget: { kind: "prConversation", prNumber: 1 },
          commenterId: 42,
        },
      }),
    );

    await runExecution();

    expect(
      durablePrSurfaceControls().events.some(
        (event) => event.kind === "lookupGitHubUser" && event.userId === 42,
      ),
    ).toBe(true);
    expect(mocks.withWritablePrCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        commitAttribution: expect.objectContaining({
          source: "human",
          person: {
            name: "Alice",
            email: "42+alice@users.noreply.github.com",
          },
          coAuthoredBy: [
            {
              name: "pr-agent[bot]",
              email: "999+pr-agent[bot]@users.noreply.github.com",
            },
          ],
        }),
      }),
      expect.any(Function),
    );
  });

  it("falls back to App attribution when commenter is the bot", async () => {
    mockDurableExecution(
      item({
        payload: {
          source: "slash",
          commentId: 5,
          scope: "all",
          replyTarget: { kind: "prConversation", prNumber: 1 },
          commenterId: 999,
        },
      }),
    );

    await runExecution();

    expect(
      durablePrSurfaceControls().events.some((event) => event.kind === "lookupGitHubUser"),
    ).toBe(false);
    expect(mocks.withWritablePrCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        commitAttribution: expect.objectContaining({
          source: "app",
          coAuthoredBy: [],
        }),
      }),
      expect.any(Function),
    );
  });

  it("falls back to App attribution when user lookup fails", async () => {
    mockDurableExecution(
      item({
        payload: {
          source: "slash",
          commentId: 5,
          scope: "all",
          replyTarget: { kind: "prConversation", prNumber: 1 },
          commenterId: 42,
        },
      }),
    );
    durablePrSurfaceControls().setGithubUser(42, null);

    await runExecution();

    expect(mocks.withWritablePrCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        commitAttribution: expect.objectContaining({
          source: "app",
          coAuthoredBy: [],
        }),
      }),
      expect.any(Function),
    );
  });

  it("fork PRs publish report only and never create checkout", async () => {
    durablePrSurfaceControls().setPullRequestBranchInfo({ headRef: "branch", sameRepo: false });

    await runExecution();

    expect(mocks.publishTriageReportOnly).toHaveBeenCalled();
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
  });

  it("reports already-resolved threads without implying no review ran", async () => {
    configureDefaultThreads([[1, { threadNodeId: "node", isResolved: true }]]);

    await runExecution();

    expect(mocks.publishTriageReportOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        inventory: [],
        previouslyResolvedCount: 1,
        body: expect.stringContaining(TRIAGE_ALL_PRIOR_FINDINGS_RESOLVED),
      }),
    );
    expect(mocks.publishTriageReportOnly.mock.calls[0]?.[0].body).toContain("Inventory items: 1");
    expect(mocks.publishTriageReportOnly.mock.calls[0]?.[0].body).toContain(
      "Previously resolved: 1",
    );
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "resumes stored push after thread resolution=%s without rerunning agent",
    async (resolved) => {
      const payload = {
        verdicts: [{ verdict: "skipped" as const, threadRootCommentId: 1, reason: "later" }],
      };
      mocks.completed.mockResolvedValue({
        pushedShas: ["a".repeat(40)],
        commits: [{ sha: "a".repeat(40), subject: "fix: guard user", diff: "+ok\n" }],
        pushedHeadSha: "a".repeat(40),
        payload,
      });
      durablePrSurfaceControls().setThreads(
        new Map([[1, { threadNodeId: "node", isResolved: resolved }]]),
      );

      await runExecution();

      expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
      expect(mocks.runFullPrTriage).not.toHaveBeenCalled();
      expect(
        durablePrSurfaceControls().getProgressComment(TRIAGE_SUMMARY_SENTINEL)?.body,
      ).toContain("Pushed commits:");
    },
  );

  it("runs a fresh agent pass when same-work-item push detail is stale", async () => {
    mocks.completed.mockResolvedValue({
      staleHead: true,
      attemptedShas: ["abc1234"],
      commits: [{ sha: "abc1234", subject: "fix: guard user", diff: "+ok\n" }],
      payload: {
        verdicts: [{ verdict: "skipped" as const, threadRootCommentId: 1, reason: "later" }],
      },
    });

    await runExecution();

    expect(mocks.withWritablePrCheckout).toHaveBeenCalled();
    expect(mocks.runFullPrTriage).toHaveBeenCalled();
  });

  it("does not resume a terminal closed push detail", async () => {
    mocks.completed.mockResolvedValue({
      pushOutcome: "closed",
      attemptedShas: ["abc1234"],
      commits: [{ sha: "abc1234", subject: "fix: guard user", diff: "+ok\n" }],
      pushedHeadSha: "a".repeat(40),
      payload: {
        verdicts: [{ verdict: "skipped" as const, threadRootCommentId: 1, reason: "later" }],
      },
    });

    await runExecution();

    expect(mocks.withWritablePrCheckout).toHaveBeenCalled();
    expect(mocks.runFullPrTriage).toHaveBeenCalled();
  });

  it("runs a fresh agent pass when same-work-item push detail has stale head", async () => {
    mocks.completed.mockResolvedValue({
      pushedShas: ["abc1234"],
      commits: [{ sha: "abc1234", subject: "fix: guard user", diff: "+ok\n" }],
      pushedHeadSha: "b".repeat(40),
      payload: {
        verdicts: [{ verdict: "skipped" as const, threadRootCommentId: 1, reason: "later" }],
      },
    });

    await runExecution();

    expect(mocks.withWritablePrCheckout).toHaveBeenCalled();
    expect(mocks.runFullPrTriage).toHaveBeenCalled();
  });

  it("resumes latest unreported push from a prior triage work item", async () => {
    const payload = {
      verdicts: [{ verdict: "skipped" as const, threadRootCommentId: 1, reason: "later" }],
    };
    mocks.withoutNewer.mockResolvedValue({
      pushedShas: ["a".repeat(40)],
      commits: [{ sha: "a".repeat(40), subject: "fix: guard user", diff: "+ok\n" }],
      pushedHeadSha: "a".repeat(40),
      payload,
    });

    await runExecution();

    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
    expect(mocks.runFullPrTriage).not.toHaveBeenCalled();
    expect(durablePrSurfaceControls().getProgressComment(TRIAGE_SUMMARY_SENTINEL)?.body).toContain(
      "Pushed commits:",
    );
  });

  it("runs a fresh agent pass when cross-work-item push detail misses current inventory", async () => {
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/app.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · Bug",
        humanReplies: [],
        threadUrl: "https://github.test/thread-1",
      },
      {
        rootCommentId: 2,
        lens: "review",
        path: "src/other.ts",
        line: 2,
        severity: "P2",
        titleSnippet: "P2 · Other",
        humanReplies: [],
        threadUrl: "https://github.test/thread-2",
      },
    ]);
    configureDefaultThreads([
      [1, { threadNodeId: "node-1", isResolved: false }],
      [2, { threadNodeId: "node-2", isResolved: false }],
    ]);
    mocks.withoutNewer.mockResolvedValue({
      pushedShas: ["abc1234"],
      commits: [{ sha: "abc1234", subject: "fix: guard user", diff: "+ok\n" }],
      pushedHeadSha: "a".repeat(40),
      payload: {
        verdicts: [{ verdict: "skipped" as const, threadRootCommentId: 1, reason: "later" }],
      },
    });

    await runExecution();

    expect(mocks.withWritablePrCheckout).toHaveBeenCalled();
    expect(mocks.runFullPrTriage).toHaveBeenCalled();
  });

  it("runs a fresh agent pass when cross-work-item push detail has extra verdicts", async () => {
    mocks.withoutNewer.mockResolvedValue({
      pushedShas: ["abc1234"],
      commits: [{ sha: "abc1234", subject: "fix: guard user", diff: "+ok\n" }],
      pushedHeadSha: "a".repeat(40),
      payload: {
        verdicts: [
          { verdict: "skipped" as const, threadRootCommentId: 1, reason: "later" },
          { verdict: "skipped" as const, threadRootCommentId: 2, reason: "already handled" },
        ],
      },
    });

    await runExecution();

    expect(mocks.withWritablePrCheckout).toHaveBeenCalled();
    expect(mocks.runFullPrTriage).toHaveBeenCalled();
  });

  it("filters inventory to one thread when scope is thread", async () => {
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/a.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · A",
        humanReplies: [],
        threadUrl: "https://github.test/1",
      },
      {
        rootCommentId: 2,
        lens: "review-quality",
        path: "src/b.ts",
        line: 2,
        severity: "P2",
        titleSnippet: "P2 · B",
        humanReplies: [],
        threadUrl: "https://github.test/2",
      },
    ]);
    configureDefaultThreads([
      [1, { threadNodeId: "node-1", isResolved: false }],
      [2, { threadNodeId: "node-2", isResolved: false }],
    ]);
    seedReviewCommentGraph([
      { id: 1, inReplyToId: null },
      { id: 9, inReplyToId: 1 },
    ]);
    mockDurableExecution(
      item({
        payload: {
          source: "slash",
          commentId: 9,
          scope: "thread",
          threadAnchorCommentId: 9,
          needsThreadRootResolution: true,
          replyTarget: {
            kind: "inlineReviewThread",
            prNumber: 1,
            inReplyToCommentId: 1,
          },
        },
      }),
    );

    await runExecution();

    expect(mocks.runFullPrTriage).toHaveBeenCalledWith(
      expect.objectContaining({
        inventory: [expect.objectContaining({ rootCommentId: 1 })],
        scope: "thread",
      }),
    );
    expect(
      durablePrSurfaceControls().events.filter((e) => e.kind === "listReviewComments"),
    ).toHaveLength(2);
  });

  it("falls back to the original inline parent when thread-root resolution fails", async () => {
    seedBotFindingThreads([
      {
        rootCommentId: 9,
        lens: "review",
        path: "src/a.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · A",
        humanReplies: [],
        threadUrl: "https://github.test/9",
      },
    ]);
    configureDefaultThreads([[9, { threadNodeId: "node-9", isResolved: false }]]);
    const surface = fakeDurablePrSurface();
    const listReviewComments = surface.listReviewComments.bind(surface);
    let listings = 0;
    vi.spyOn(surface, "listReviewComments").mockImplementation(async () => {
      listings += 1;
      if (listings === 2) throw new Error("listing unavailable");
      return listReviewComments();
    });
    mockDurableExecution(
      item({
        payload: {
          source: "slash",
          commentId: 9,
          scope: "thread",
          threadAnchorCommentId: 9,
          needsThreadRootResolution: true,
          replyTarget: {
            kind: "inlineReviewThread",
            prNumber: 1,
            inReplyToCommentId: 9,
          },
        },
      }),
    );

    await runExecution();

    expect(mocks.runFullPrTriage).toHaveBeenCalledWith(
      expect.objectContaining({
        inventory: [expect.objectContaining({ rootCommentId: 9 })],
        scope: "thread",
      }),
    );
  });

  it("reports ineligible thread scope without running the agent", async () => {
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/a.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · A",
        humanReplies: [],
        threadUrl: "https://github.test/1",
      },
    ]);
    seedReviewCommentGraph([{ id: 99, inReplyToId: null }]);
    mockDurableExecution(
      item({
        payload: {
          source: "slash",
          commentId: 99,
          scope: "thread",
          threadAnchorCommentId: 99,
          replyTarget: {
            kind: "inlineReviewThread",
            prNumber: 1,
            inReplyToCommentId: 99,
          },
        },
      }),
    );

    await runExecution();

    expect(mocks.publishTriageReportOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(TRIAGE_THREAD_NOT_ELIGIBLE),
      }),
    );
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
  });

  it("reports already-resolved scoped thread without calling it ineligible", async () => {
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/a.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · A",
        humanReplies: [],
        threadUrl: "https://github.test/1",
      },
    ]);
    configureDefaultThreads([[1, { threadNodeId: "node-1", isResolved: true }]]);
    seedReviewCommentGraph([
      { id: 1, inReplyToId: null },
      { id: 9, inReplyToId: 1 },
    ]);
    mockDurableExecution(
      item({
        payload: {
          source: "slash",
          commentId: 9,
          scope: "thread",
          threadAnchorCommentId: 9,
          needsThreadRootResolution: true,
          replyTarget: {
            kind: "inlineReviewThread",
            prNumber: 1,
            inReplyToCommentId: 1,
          },
        },
      }),
    );

    await runExecution();

    expect(mocks.publishTriageReportOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(TRIAGE_ALL_PRIOR_FINDINGS_RESOLVED),
      }),
    );
    expect(mocks.publishTriageReportOnly.mock.calls[0]?.[0].body).not.toContain(
      TRIAGE_THREAD_NOT_ELIGIBLE,
    );
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
  });

  it("does not fall back to full PR triage when thread scope lacks an anchor", async () => {
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/a.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · A",
        humanReplies: [],
        threadUrl: "https://github.test/1",
      },
    ]);
    mockDurableExecution(
      item({
        payload: {
          source: "slash",
          commentId: 9,
          scope: "thread",
          replyTarget: {
            kind: "inlineReviewThread",
            prNumber: 1,
            inReplyToCommentId: 1,
          },
        },
      }),
    );

    await runExecution();

    expect(
      durablePrSurfaceControls().events.filter((e) => e.kind === "listReviewComments"),
    ).toHaveLength(1);
    expect(mocks.publishTriageReportOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(TRIAGE_THREAD_NOT_ELIGIBLE),
      }),
    );
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
  });

  it("resumes a stored not-needed push without rerunning the agent", async () => {
    const payload = {
      verdicts: [{ verdict: "skipped" as const, threadRootCommentId: 1, reason: "later" }],
    };
    mocks.completed.mockResolvedValue({
      pushOutcome: "not-needed",
      pushedShas: [],
      commits: [],
      pushedHeadSha: "a".repeat(40),
      payload,
    });

    await runExecution();

    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
    expect(mocks.runFullPrTriage).not.toHaveBeenCalled();
    const report = durablePrSurfaceControls().getProgressComment(TRIAGE_SUMMARY_SENTINEL)?.body;
    expect(report).toContain("later");
    expect(report).not.toContain("Pushed commits:");
  });

  it("maps stale pushOutcome to durable degraded without a missing mapping", async () => {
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
    mocks.publishTriage.mockResolvedValue({
      pushOutcome: "stale",
      missingThreadAction: false,
    });

    await runExecution();

    expect(executeResult).toMatchObject({ kind: "completed", degradation: ["push_stale"] });
    expect(mocks.publishTriage).toHaveBeenCalled();
  });

  it("maps missing thread actions to durable degraded without rewriting pushOutcome", async () => {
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
    mocks.publishTriage.mockResolvedValue({
      pushOutcome: "pushed",
      missingThreadAction: true,
    });

    await runExecution();

    expect(executeResult).toMatchObject({
      kind: "completed",
      degradation: ["thread_action_missing"],
    });
    await expect(mocks.publishTriage.mock.results[0]?.value).resolves.toEqual({
      pushOutcome: "pushed",
      missingThreadAction: true,
    });
  });

  it("keeps a successful not-needed publish as completed without degraded", async () => {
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
    mocks.publishTriage.mockResolvedValue({
      pushOutcome: "not-needed",
      missingThreadAction: false,
    });

    await runExecution();

    expect(executeResult).toMatchObject({ kind: "completed" });
  });

  it("posts terminal failure comment once via publishOnce with an operation marker", async () => {
    const workItem = item();
    configureExecution(async (spec) => {
      const surface = fakeDurablePrSurface();
      await spec.onTerminalFailure?.(workItem, surface, new Error("boom"));
      await spec.onTerminalFailure?.(workItem, surface, new Error("boom"));
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain(TRIAGE_FAILURE_MESSAGE);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain("pr-agent:operation-intent");
  });

  it("preview publishes a conversation comment and never pushes or mutates threads", async () => {
    const push = vi.fn();
    const committed = [
      {
        sha: "c".repeat(40),
        subject: "fix: app",
        diff: "diff --git a/src/app.ts b/src/app.ts\n+ok\n",
      },
    ];
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push,
        listCommittedShas: () => committed.map((entry) => entry.sha),
        listCommittedDetails: () => committed,
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: "c".repeat(40),
            evidence: "fixed",
          },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, "c".repeat(40)]]),
      commitErrors: [],
    });
    mockDurableExecution(item({ payload: { mode: "preview" } }));

    const repliesBefore = durablePrSurfaceControls().replies.length;
    const resolveBefore = durablePrSurfaceControls().events.filter(
      (event) => event.kind === "resolveInlineReviewThread",
    ).length;

    await runExecution();

    expect(mocks.publishTriage).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(mocks.publishTriagePreview).toHaveBeenCalled();
    expect(mocks.write).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({
        step: "triage_preview",
        detail: expect.objectContaining({
          headSha: "a".repeat(40),
          threadRootCommentIds: [1],
          payload: expect.objectContaining({
            verdicts: [expect.objectContaining({ threadRootCommentId: 1, verdict: "fixed" })],
          }),
        }),
      }),
    );
    expect(
      durablePrSurfaceControls().events.some(
        (event) =>
          event.kind === "upsertProgressComment" && event.sentinel === TRIAGE_PREVIEW_SENTINEL,
      ),
    ).toBe(true);
    expect(durablePrSurfaceControls().replies).toHaveLength(repliesBefore);
    expect(
      durablePrSurfaceControls().events.filter(
        (event) => event.kind === "resolveInlineReviewThread",
      ),
    ).toHaveLength(resolveBefore);
  });

  it("bulk retry after a completed triage_report short-circuits without overwriting the report", async () => {
    mockDurableExecution(item({ payload: { mode: "bulk" } }));
    mocks.done.mockResolvedValue(true);
    mocks.withoutNewer.mockResolvedValue(null);

    const result = await runExecution();

    expect(result).toEqual({ kind: "completed" });
    expect(mocks.publishTriageReportOnly).not.toHaveBeenCalled();
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
  });

  it("bulk without a preview refuses report-only and never checks out", async () => {
    mockDurableExecution(item({ payload: { mode: "bulk" } }));
    mocks.withoutNewer.mockResolvedValue(null);
    mocks.parseStoredTriagePreviewDetail.mockReturnValue(null);

    await runExecution();

    expect(mocks.withoutNewer).toHaveBeenCalledWith(
      pool,
      expect.any(String),
      expect.any(String),
      "triage_preview",
      "triage_report",
    );
    expect(mocks.publishTriageReportOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(TRIAGE_BULK_REQUIRES_PREVIEW),
      }),
    );
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
    expect(mocks.runFullPrTriage).not.toHaveBeenCalled();
  });

  it("bulk with a preview for another headSha refuses", async () => {
    mockDurableExecution(item({ payload: { mode: "bulk" } }));
    mocks.withoutNewer.mockResolvedValue(storedPreview({ headSha: "b".repeat(40) }));
    mocks.parseStoredTriagePreviewDetail.mockReturnValue(
      storedPreview({ headSha: "b".repeat(40) }),
    );

    await runExecution();

    expect(mocks.publishTriageReportOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(TRIAGE_BULK_PREVIEW_STALE),
      }),
    );
    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
  });

  it("bulk with exclude replays only the remaining preview hunks", async () => {
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/app.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · One",
        humanReplies: [],
        threadUrl: "https://github.test/1",
      },
      {
        rootCommentId: 2,
        lens: "review",
        path: "src/b.ts",
        line: 2,
        severity: "P2",
        titleSnippet: "P2 · Two",
        humanReplies: [],
        threadUrl: "https://github.test/2",
      },
    ]);
    configureDefaultThreads([
      [1, { threadNodeId: "n1", isResolved: false }],
      [2, { threadNodeId: "n2", isResolved: false }],
    ]);
    mockDurableExecution(
      item({
        payload: { mode: "bulk", excludeThreadRootCommentIds: [2] },
      }),
    );
    mocks.parseStoredTriagePreviewDetail.mockReturnValue(
      storedPreview({ threadRootCommentIds: [1, 2] }),
    );
    mocks.withoutNewer.mockResolvedValueOnce(storedPreview({ threadRootCommentIds: [1, 2] }));

    await runExecution();

    expect(mocks.runFullPrTriage).not.toHaveBeenCalled();
    expect(mocks.replayPreviewHunks).toHaveBeenCalledWith(
      expect.objectContaining({
        hunks: [expect.objectContaining({ threadRootCommentId: 1 })],
      }),
    );
    expect(mocks.publishTriage).toHaveBeenCalled();
  });

  it("bulk happy path calls publishTriage", async () => {
    mockDurableExecution(item({ payload: { mode: "bulk" } }));
    mocks.parseStoredTriagePreviewDetail.mockReturnValue(storedPreview());
    mocks.withoutNewer.mockResolvedValueOnce(storedPreview());

    await runExecution();

    expect(mocks.withWritablePrCheckout).toHaveBeenCalled();
    expect(mocks.runFullPrTriage).not.toHaveBeenCalled();
    expect(mocks.replayPreviewHunks).toHaveBeenCalled();
    expect(mocks.publishTriage).toHaveBeenCalled();
    expect(mocks.publishTriagePreview).not.toHaveBeenCalled();
  });

  it("skips a second apply or bulk run when triage_report already completed", async () => {
    mocks.done.mockResolvedValue(true);
    mockDurableExecution(item({ payload: { mode: "bulk" } }));
    mocks.parseStoredTriagePreviewDetail.mockReturnValue(storedPreview());
    mocks.withoutNewer.mockResolvedValueOnce(storedPreview());

    await runExecution();

    expect(mocks.withWritablePrCheckout).not.toHaveBeenCalled();
    expect(mocks.publishTriage).not.toHaveBeenCalled();
  });

  it("blocks push on the Produce checkout for both apply and preview modes", async () => {
    await runExecution();
    const applyProduceParams = mocks.withWritablePrCheckout.mock.calls[0]?.[0] as {
      beforePush: () => Promise<void>;
    };
    await expect(applyProduceParams.beforePush()).rejects.toMatchObject({
      code: "triage.produce_push_blocked",
    });

    mocks.withWritablePrCheckout.mockClear();
    mockDurableExecution(item({ payload: { mode: "preview" } }));
    await runExecution();
    const previewProduceParams = mocks.withWritablePrCheckout.mock.calls[0]?.[0] as {
      beforePush: () => Promise<void>;
    };
    await expect(previewProduceParams.beforePush()).rejects.toMatchObject({
      code: "triage.produce_push_blocked",
    });
  });

  it("replays a saved apply triage_payload artifact on a fresh checkout without rerunning the agent or calling beginAttempt", async () => {
    const workItem = item();
    const headSha = "a".repeat(40);
    const committedSha = "c".repeat(40);
    const replayedSha = "d".repeat(40);
    const diff =
      "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-bad\n+ok\n";
    const saved: {
      row: import("../src/agentWork/workOutputArtifactRepository.ts").WorkOutputArtifactRow | null;
    } = { row: null };
    vi.mocked(artifactRepo.getWorkOutputArtifact).mockImplementation(async () => saved.row);
    vi.mocked(artifactRepo.saveWorkOutputArtifact).mockImplementation(async (_client, params) => {
      const envelope = params.preEncodedEnvelope ?? JSON.stringify(params.payload);
      saved.row = {
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        headSha: params.headSha,
        inputFingerprint: params.inputFingerprint,
        payloadHash: artifactRepo.sha256Hex(envelope),
        envelope,
        encodedBytes: Buffer.byteLength(envelope, "utf8"),
        leaseEpoch: params.fence.kind === "lease" ? params.fence.epoch : null,
        attemptCount: params.attemptCount,
      };
      return saved.row;
    });
    vi.mocked(artifactRepo.incrementWorkOutputArtifactAttempt).mockImplementation(async () => {
      if (saved.row != null) {
        saved.row = { ...saved.row, attemptCount: saved.row.attemptCount + 1 };
        return saved.row.attemptCount;
      }
      return 1;
    });
    vi.mocked(artifactRepo.deleteWorkOutputArtifact).mockImplementation(async () => {
      saved.row = null;
      return true;
    });

    const produceCheckout = {
      dir: "/tmp/produce",
      headRef: "branch",
      baseSha: headSha,
      commit: vi.fn(),
      push: vi.fn(),
      listCommittedShas: () => [committedSha],
      listCommittedDetails: () => [{ sha: committedSha, subject: "fix: app", diff }],
    };
    const projectCheckout = {
      dir: "/tmp/project",
      headRef: "branch",
      baseSha: headSha,
      commit: vi.fn(),
      push: vi.fn(),
      listCommittedShas: () => [replayedSha],
      listCommittedDetails: () => [{ sha: replayedSha, subject: "fix: app", diff }],
    };
    let checkoutCalls = 0;
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) => {
      checkoutCalls += 1;
      return run(checkoutCalls === 1 ? produceCheckout : projectCheckout);
    });
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: committedSha,
            evidence: "fixed",
          },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });
    mocks.replayPreviewHunks.mockResolvedValue({
      commitByThreadRootCommentId: new Map([[1, replayedSha]]),
      commitErrors: [],
    });
    mocks.publishTriage
      .mockRejectedValueOnce(new Error("transient pre-push failure"))
      .mockResolvedValueOnce({ pushOutcome: "pushed", missingThreadAction: false });

    const beginAttempt = vi.fn(async () => mockWorkClaim());
    configureExecution(async (spec) =>
      spec.execute(
        workItem,
        createDurableExecutionContext({
          pool,
          item: workItem,
          prSurface: fakeDurablePrSurface(),
          headSha,
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt,
          signal: new AbortController().signal,
          getEscalation: () => undefined,
          getClaim: () => undefined,
        }),
      ),
    );

    await expect(runExecution()).rejects.toThrow("transient pre-push failure");
    expect(mocks.runFullPrTriage).toHaveBeenCalledTimes(1);
    expect(beginAttempt).toHaveBeenCalledTimes(1);
    expect(saved.row).not.toBeNull();
    expect(saved.row?.artifactKind).toBe("triage_payload");

    const replayed = await runExecution();
    expect(replayed).toMatchObject({ kind: "completed" });
    expect(mocks.runFullPrTriage).toHaveBeenCalledTimes(1);
    expect(beginAttempt).toHaveBeenCalledTimes(1);
    expect(mocks.replayPreviewHunks).toHaveBeenCalledTimes(2);
    expect(mocks.publishTriage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: {
          verdicts: [
            expect.objectContaining({
              verdict: "fixed",
              threadRootCommentId: 1,
              commitSha: replayedSha,
            }),
          ],
        },
      }),
    );
    expect(saved.row).toBeNull();
  });

  it("replays a saved preview triage_payload artifact without opening a checkout or calling beginAttempt", async () => {
    const workItem = item({ payload: { mode: "preview" } });
    const headSha = "a".repeat(40);
    const committedSha = "c".repeat(40);
    const diff =
      "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-bad\n+ok\n";
    const saved: {
      row: import("../src/agentWork/workOutputArtifactRepository.ts").WorkOutputArtifactRow | null;
    } = { row: null };
    vi.mocked(artifactRepo.getWorkOutputArtifact).mockImplementation(async () => saved.row);
    vi.mocked(artifactRepo.saveWorkOutputArtifact).mockImplementation(async (_client, params) => {
      const envelope = params.preEncodedEnvelope ?? JSON.stringify(params.payload);
      saved.row = {
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        headSha: params.headSha,
        inputFingerprint: params.inputFingerprint,
        payloadHash: artifactRepo.sha256Hex(envelope),
        envelope,
        encodedBytes: Buffer.byteLength(envelope, "utf8"),
        leaseEpoch: params.fence.kind === "lease" ? params.fence.epoch : null,
        attemptCount: params.attemptCount,
      };
      return saved.row;
    });
    vi.mocked(artifactRepo.incrementWorkOutputArtifactAttempt).mockImplementation(async () => {
      if (saved.row != null) {
        saved.row = { ...saved.row, attemptCount: saved.row.attemptCount + 1 };
        return saved.row.attemptCount;
      }
      return 1;
    });
    vi.mocked(artifactRepo.deleteWorkOutputArtifact).mockImplementation(async () => {
      saved.row = null;
      return true;
    });

    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/produce",
        headRef: "branch",
        baseSha: headSha,
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [committedSha],
        listCommittedDetails: () => [{ sha: committedSha, subject: "fix: app", diff }],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: committedSha,
            evidence: "fixed",
          },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });
    mocks.publishTriagePreview
      .mockRejectedValueOnce(new Error("transient preview post failure"))
      .mockResolvedValueOnce(undefined);

    const beginAttempt = vi.fn(async () => mockWorkClaim());
    configureExecution(async (spec) =>
      spec.execute(
        workItem,
        createDurableExecutionContext({
          pool,
          item: workItem,
          prSurface: fakeDurablePrSurface(),
          headSha,
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt,
          signal: new AbortController().signal,
          getEscalation: () => undefined,
          getClaim: () => undefined,
        }),
      ),
    );

    await expect(runExecution()).rejects.toThrow("transient preview post failure");
    expect(mocks.withWritablePrCheckout).toHaveBeenCalledTimes(1);
    expect(mocks.runFullPrTriage).toHaveBeenCalledTimes(1);
    expect(beginAttempt).toHaveBeenCalledTimes(1);

    const replayed = await runExecution();
    expect(replayed).toMatchObject({ kind: "completed" });
    expect(mocks.withWritablePrCheckout).toHaveBeenCalledTimes(1);
    expect(mocks.runFullPrTriage).toHaveBeenCalledTimes(1);
    expect(beginAttempt).toHaveBeenCalledTimes(1);
    expect(mocks.publishTriagePreview).toHaveBeenCalledTimes(2);
    expect(saved.row).toBeNull();
  });

  it("withholds a patch containing an outbound secret without persisting it, while redacting prose", async () => {
    const committedSha = "c".repeat(40);
    const leakedToken = `ghp_${"A".repeat(36)}`;
    const secretDiff = `diff --git a/src/app.ts b/src/app.ts\n+const token = "${leakedToken}";\n`;
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/produce",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [committedSha],
        listCommittedDetails: () => [{ sha: committedSha, subject: "fix: app", diff: secretDiff }],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: committedSha,
            evidence: "added token",
          },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });

    mocks.publishTriage.mockResolvedValue({
      pushOutcome: "not-needed",
      missingThreadAction: false,
    });
    await runExecution();
    expect(
      vi.mocked(artifactRepo.saveWorkOutputArtifact).mock.calls[0]?.[1].preEncodedEnvelope,
    ).not.toContain(leakedToken);
    expect(mocks.publishTriage).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: {
          verdicts: [
            { verdict: "skipped", threadRootCommentId: 1, reason: TRIAGE_SECRET_SKIP_REASON },
          ],
        },
      }),
    );

    vi.mocked(artifactRepo.saveWorkOutputArtifact).mockClear();
    mocks.publishTriage.mockClear();
    mocks.replayPreviewHunks.mockClear();
    const cleanDiff =
      "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-bad\n+ok\n";
    let savedEnvelope: string | undefined;
    vi.mocked(artifactRepo.saveWorkOutputArtifact).mockImplementation(async (_client, params) => {
      savedEnvelope = params.preEncodedEnvelope ?? JSON.stringify(params.payload);
      return null;
    });
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/produce",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [committedSha],
        listCommittedDetails: () => [
          { sha: committedSha, subject: `fix: rotate ${leakedToken}`, diff: cleanDiff },
        ],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: committedSha,
            evidence: `removed ${leakedToken}`,
          },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });
    mocks.replayPreviewHunks.mockResolvedValue({
      commitByThreadRootCommentId: new Map([[1, "d".repeat(40)]]),
      commitErrors: [],
    });
    mocks.publishTriage.mockResolvedValue({ pushOutcome: "pushed", missingThreadAction: false });

    await runExecution();

    expect(savedEnvelope).toBeDefined();
    expect(savedEnvelope).not.toContain(leakedToken);
    expect(savedEnvelope).toContain("[redacted]");
    expect(mocks.replayPreviewHunks).toHaveBeenCalledWith(
      expect.objectContaining({
        hunks: [
          expect.objectContaining({
            threadRootCommentId: 1,
            subject: "fix: rotate [redacted]",
            diff: cleanDiff,
          }),
        ],
      }),
    );
  });

  it("persists and replays benign diffs containing token or password identifiers without patch_secret_detected", async () => {
    const committedSha = "c".repeat(40);
    const replayedSha = "d".repeat(40);
    const benignDiff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1 +1,9 @@",
      "-const x = 1;",
      '+const token = req.headers.get("x-token");',
      "+const password = input.trim();",
      '+const fixtureToken = "test-token";',
      '+const labels = { password: "Password" };',
      '+const apiKey = "<your-api-key>";',
      '+const secretKey = "STRIPE_SECRET_KEY";',
      "+const DATABASE_URL = process.env.DATABASE_URL;",
      "+OPENAI_API_KEY=your-api-key-here",
      "+  client_secret: db-client-secret-v1",
      "",
    ].join("\n");
    let savedEnvelope: string | undefined;
    vi.mocked(artifactRepo.saveWorkOutputArtifact).mockImplementation(async (_client, params) => {
      savedEnvelope = params.preEncodedEnvelope ?? JSON.stringify(params.payload);
      return null;
    });
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [committedSha],
        listCommittedDetails: () => [
          { sha: committedSha, subject: "fix: read auth header", diff: benignDiff },
        ],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: committedSha,
            evidence: "updated header parsing",
          },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });
    mocks.replayPreviewHunks.mockResolvedValue({
      commitByThreadRootCommentId: new Map([[1, replayedSha]]),
      commitErrors: [],
    });
    mocks.publishTriage.mockResolvedValue({ pushOutcome: "pushed", missingThreadAction: false });

    const result = await runExecution();

    expect(result).toMatchObject({ kind: "completed" });
    expect(savedEnvelope).toContain('const token = req.headers.get(\\"x-token\\");');
    expect(mocks.publishTriage).toHaveBeenCalledTimes(1);
    expect(mocks.replayPreviewHunks).toHaveBeenCalledWith(
      expect.objectContaining({
        hunks: [
          expect.objectContaining({
            threadRootCommentId: 1,
            diff: benignDiff,
          }),
        ],
      }),
    );

    const syntheticSecret = "a".repeat(16);
    const syntheticUnquoted = "q7".repeat(10);
    const syntheticBasicHeader = [
      "Authorization:",
      "Basic",
      Buffer.from("user:pass").toString("base64"),
    ].join(" ");
    for (const literalSecretLine of [
      `+const clientSecret = "${syntheticSecret}";`,
      `+${syntheticBasicHeader}`,
      '-const password = "hunter2hunter2";',
      ' const password = "hunter2hunter2";',
      `+DB_PASSWORD=${syntheticUnquoted}`,
      `+  client_secret: ${syntheticUnquoted}`,
      `+const secretKey = "${syntheticUnquoted}";`,
    ]) {
      vi.mocked(artifactRepo.saveWorkOutputArtifact).mockClear();
      mocks.publishTriage.mockClear();
      mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
        run({
          dir: "/tmp/checkout",
          headRef: "branch",
          baseSha: "a".repeat(40),
          commit: vi.fn(),
          push: vi.fn(),
          listCommittedShas: () => [committedSha],
          listCommittedDetails: () => [
            {
              sha: committedSha,
              subject: "fix: auth",
              diff: `diff --git a/src/app.ts b/src/app.ts\n${literalSecretLine}\n`,
            },
          ],
        }),
      );
      await runExecution();
      expect(
        vi.mocked(artifactRepo.saveWorkOutputArtifact).mock.calls[0]?.[1].preEncodedEnvelope,
      ).not.toContain(JSON.stringify(literalSecretLine).slice(1, -1));
      expect(mocks.publishTriage).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: {
            verdicts: [
              { verdict: "skipped", threadRootCommentId: 1, reason: TRIAGE_SECRET_SKIP_REASON },
            ],
          },
        }),
      );
    }
  });

  it("withholds only the commit that carries a secret and replays the rest", async () => {
    const cleanSha = "c".repeat(40);
    const secretSha = "e".repeat(40);
    const replayedSha = "d".repeat(40);
    const cleanDiff =
      "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-bad\n+ok\n";
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/app.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · One",
        humanReplies: [],
        threadUrl: "https://github.test/1",
      },
      {
        rootCommentId: 2,
        lens: "review",
        path: "assets/key.bin",
        line: 1,
        severity: "P2",
        titleSnippet: "P2 · Two",
        humanReplies: [],
        threadUrl: "https://github.test/2",
      },
    ]);
    configureDefaultThreads([
      [1, { threadNodeId: "n1", isResolved: false }],
      [2, { threadNodeId: "n2", isResolved: false }],
    ]);
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [cleanSha, secretSha],
        listCommittedDetails: () => [
          { sha: cleanSha, subject: "fix: one", diff: cleanDiff },
          {
            sha: secretSha,
            subject: "fix: two",
            diff: "diff --git a/assets/key.bin b/assets/key.bin\nGIT binary patch\nliteral 4\nLc$@t\n",
            binaryContainsSecret: true,
          },
        ],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          { verdict: "fixed", threadRootCommentId: 1, commitSha: cleanSha, evidence: "one" },
          { verdict: "fixed", threadRootCommentId: 2, commitSha: secretSha, evidence: "two" },
        ],
      },
      commitByThreadRootCommentId: new Map([
        [1, cleanSha],
        [2, secretSha],
      ]),
      commitErrors: [],
    });
    mocks.replayPreviewHunks.mockResolvedValue({
      commitByThreadRootCommentId: new Map([[1, replayedSha]]),
      commitErrors: [],
    });
    mocks.publishTriage.mockResolvedValue({ pushOutcome: "pushed", missingThreadAction: false });

    await expect(runExecution()).resolves.toMatchObject({ kind: "completed" });

    const envelope = vi.mocked(artifactRepo.saveWorkOutputArtifact).mock.calls[0]?.[1]
      .preEncodedEnvelope;
    expect(envelope).not.toContain("hunter2");
    expect(envelope).not.toContain("assets/key.bin");
    expect(mocks.replayPreviewHunks).toHaveBeenCalledWith(
      expect.objectContaining({
        hunks: [{ threadRootCommentId: 1, subject: "fix: one", diff: cleanDiff }],
      }),
    );
    expect(mocks.publishTriage).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: {
          verdicts: [
            { verdict: "fixed", threadRootCommentId: 1, commitSha: replayedSha, evidence: "one" },
            { verdict: "skipped", threadRootCommentId: 2, reason: TRIAGE_SECRET_SKIP_REASON },
          ],
        },
      }),
    );
  });

  it("degrades with replay_commit_errors and reports failed fixed verdicts as skipped", async () => {
    const committedSha = "c".repeat(40);
    const diff =
      "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-bad\n+ok\n";
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/app.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · One",
        humanReplies: [],
        threadUrl: "https://github.test/1",
      },
      {
        rootCommentId: 2,
        lens: "review",
        path: "src/other.ts",
        line: 2,
        severity: "P2",
        titleSnippet: "P2 · Two",
        humanReplies: [],
        threadUrl: "https://github.test/2",
      },
    ]);
    configureDefaultThreads([
      [1, { threadNodeId: "n1", isResolved: false }],
      [2, { threadNodeId: "n2", isResolved: false }],
    ]);
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: "a".repeat(40),
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [committedSha],
        listCommittedDetails: () => [{ sha: committedSha, subject: "fix: app", diff }],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: committedSha,
            evidence: "fixed 1",
          },
          {
            verdict: "skipped",
            threadRootCommentId: 2,
            reason: "needs follow-up",
          },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });
    mocks.replayPreviewHunks.mockResolvedValue({
      commitByThreadRootCommentId: new Map(),
      commitErrors: [{ threadRootCommentId: 1, error: "apply failed" }],
    });
    mocks.publishTriage.mockResolvedValue({
      pushOutcome: "not-needed",
      missingThreadAction: false,
    });

    const result = await runExecution();

    expect(result).toMatchObject({
      kind: "completed",
      degradation: ["replay_commit_errors"],
    });
    expect(mocks.publishTriage).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: {
          verdicts: [
            { verdict: "skipped", threadRootCommentId: 1, reason: TRIAGE_REPLAY_SKIP_REASON },
            { verdict: "skipped", threadRootCommentId: 2, reason: "needs follow-up" },
          ],
        },
      }),
    );
  });

  it("round-trips a saved apply artifact when two fixed verdicts share one committed sha", async () => {
    const headSha = "a".repeat(40);
    const committedSha = "c".repeat(40);
    const replayedSha = "d".repeat(40);
    const diff =
      "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-bad\n+ok\n";
    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/app.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · One",
        humanReplies: [],
        threadUrl: "https://github.test/1",
      },
      {
        rootCommentId: 2,
        lens: "review",
        path: "src/app.ts",
        line: 2,
        severity: "P2",
        titleSnippet: "P2 · Two",
        humanReplies: [],
        threadUrl: "https://github.test/2",
      },
    ]);
    configureDefaultThreads([
      [1, { threadNodeId: "n1", isResolved: false }],
      [2, { threadNodeId: "n2", isResolved: false }],
    ]);
    const saved: {
      row: import("../src/agentWork/workOutputArtifactRepository.ts").WorkOutputArtifactRow | null;
    } = { row: null };
    vi.mocked(artifactRepo.getWorkOutputArtifact).mockImplementation(async () => saved.row);
    vi.mocked(artifactRepo.saveWorkOutputArtifact).mockImplementation(async (_client, params) => {
      const envelope = params.preEncodedEnvelope ?? JSON.stringify(params.payload);
      saved.row = {
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        headSha: params.headSha,
        inputFingerprint: params.inputFingerprint,
        payloadHash: artifactRepo.sha256Hex(envelope),
        envelope,
        encodedBytes: Buffer.byteLength(envelope, "utf8"),
        leaseEpoch: params.fence.kind === "lease" ? params.fence.epoch : null,
        attemptCount: params.attemptCount,
      };
      return saved.row;
    });
    vi.mocked(artifactRepo.incrementWorkOutputArtifactAttempt).mockImplementation(async () => {
      if (saved.row != null) {
        saved.row = { ...saved.row, attemptCount: saved.row.attemptCount + 1 };
        return saved.row.attemptCount;
      }
      return 1;
    });
    vi.mocked(artifactRepo.deleteWorkOutputArtifact).mockImplementation(async () => {
      saved.row = null;
      return true;
    });
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) =>
      run({
        dir: "/tmp/checkout",
        headRef: "branch",
        baseSha: headSha,
        commit: vi.fn(),
        push: vi.fn(),
        listCommittedShas: () => [committedSha],
        listCommittedDetails: () => [{ sha: committedSha, subject: "fix: both", diff }],
      }),
    );
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: committedSha,
            evidence: "fixed thread 1",
          },
          {
            verdict: "fixed",
            threadRootCommentId: 2,
            commitSha: committedSha,
            evidence: "fixed thread 2",
          },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });
    mocks.replayPreviewHunks.mockResolvedValue({
      commitByThreadRootCommentId: new Map([[1, replayedSha]]),
      commitErrors: [],
    });
    mocks.publishTriage
      .mockRejectedValueOnce(new Error("transient publish failure"))
      .mockResolvedValueOnce({ pushOutcome: "pushed", missingThreadAction: false });

    await expect(runExecution()).rejects.toThrow("transient publish failure");
    expect(mocks.runFullPrTriage).toHaveBeenCalledTimes(1);

    const replayed = await runExecution();
    expect(replayed).toMatchObject({ kind: "completed" });
    expect(mocks.runFullPrTriage).toHaveBeenCalledTimes(1);
    expect(mocks.publishTriage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: {
          verdicts: [
            expect.objectContaining({
              verdict: "fixed",
              threadRootCommentId: 1,
              commitSha: replayedSha,
            }),
            expect.objectContaining({
              verdict: "fixed",
              threadRootCommentId: 2,
              commitSha: replayedSha,
            }),
          ],
        },
      }),
    );
  });

  it("invalidates a saved dismissed artifact when maintainer authorization changes or reply text is edited", async () => {
    const saved: {
      row: import("../src/agentWork/workOutputArtifactRepository.ts").WorkOutputArtifactRow | null;
      lastFingerprint: string | null;
    } = { row: null, lastFingerprint: null };
    vi.mocked(artifactRepo.getWorkOutputArtifact).mockImplementation(async () => saved.row);
    vi.mocked(artifactRepo.saveWorkOutputArtifact).mockImplementation(async (_client, params) => {
      const envelope = params.preEncodedEnvelope ?? JSON.stringify(params.payload);
      saved.lastFingerprint = params.inputFingerprint;
      saved.row = {
        workItemId: params.workItemId,
        artifactKind: params.artifactKind,
        headSha: params.headSha,
        inputFingerprint: params.inputFingerprint,
        payloadHash: artifactRepo.sha256Hex(envelope),
        envelope,
        encodedBytes: Buffer.byteLength(envelope, "utf8"),
        leaseEpoch: params.fence.kind === "lease" ? params.fence.epoch : null,
        attemptCount: params.attemptCount,
      };
      return saved.row;
    });
    vi.mocked(artifactRepo.deleteWorkOutputArtifact).mockImplementation(async () => {
      saved.row = null;
      return true;
    });

    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/app.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · One",
        humanReplies: ["maint: wont fix, intentional"],
        authorizedReplies: ["maint: wont fix, intentional"],
        threadUrl: "https://github.test/1",
      },
    ]);
    configureDefaultThreads([[1, { threadNodeId: "n1", isResolved: false }]]);
    mocks.runFullPrTriage
      .mockResolvedValueOnce({
        submitted: true,
        payload: {
          verdicts: [
            {
              verdict: "dismissed",
              threadRootCommentId: 1,
              evidence: "maintainer approved dismissal",
            },
          ],
        },
        commitByThreadRootCommentId: new Map(),
        commitErrors: [],
      })
      .mockResolvedValueOnce({
        submitted: true,
        payload: {
          verdicts: [
            {
              verdict: "skipped",
              threadRootCommentId: 1,
              reason: "no current maintainer authorization",
            },
          ],
        },
        commitByThreadRootCommentId: new Map(),
        commitErrors: [],
      });
    mocks.publishTriage
      .mockRejectedValueOnce(new Error("transient publish failure"))
      .mockResolvedValueOnce({ pushOutcome: "not-needed", missingThreadAction: false });

    await expect(runExecution()).rejects.toThrow("transient publish failure");
    expect(mocks.runFullPrTriage).toHaveBeenCalledTimes(1);
    expect(saved.row).not.toBeNull();

    seedBotFindingThreads([
      {
        rootCommentId: 1,
        lens: "review",
        path: "src/app.ts",
        line: 1,
        severity: "P1",
        titleSnippet: "P1 · One",
        humanReplies: ["contrib: please dismiss"],
        authorizedReplies: [],
        threadUrl: "https://github.test/1",
      },
    ]);

    const retried = await runExecution();
    expect(retried).toMatchObject({ kind: "completed" });
    expect(mocks.runFullPrTriage).toHaveBeenCalledTimes(2);
    expect(mocks.publishTriage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: {
          verdicts: [
            {
              verdict: "skipped",
              threadRootCommentId: 1,
              reason: "no current maintainer authorization",
            },
          ],
        },
      }),
    );

    const unauthorizedEnvelope = JSON.stringify({
      mode: "apply",
      payload: {
        verdicts: [
          {
            verdict: "dismissed",
            threadRootCommentId: 1,
            evidence: "stale dismissal",
          },
        ],
      },
      hunks: [],
    });
    expect(saved.lastFingerprint).not.toBeNull();
    saved.row = {
      workItemId: "w-1",
      artifactKind: "triage_payload",
      headSha: "a".repeat(40),
      inputFingerprint: saved.lastFingerprint!,
      payloadHash: artifactRepo.sha256Hex(unauthorizedEnvelope),
      envelope: unauthorizedEnvelope,
      encodedBytes: Buffer.byteLength(unauthorizedEnvelope, "utf8"),
      leaseEpoch: 1,
      attemptCount: 0,
    };
    mocks.runFullPrTriage.mockResolvedValueOnce({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "skipped",
            threadRootCommentId: 1,
            reason: "re-evaluated",
          },
        ],
      },
      commitByThreadRootCommentId: new Map(),
      commitErrors: [],
    });
    mocks.publishTriage.mockResolvedValueOnce({
      pushOutcome: "not-needed",
      missingThreadAction: false,
    });

    await runExecution();
    expect(mocks.runFullPrTriage).toHaveBeenCalledTimes(3);
  });

  it("reads env.escalation after beginAttempt so retries receive the escalation plan", async () => {
    const workItem = item();
    const escalation: EscalationPlan = { attempt: 2, kinds: ["tool_rounds", "fallback_model"] };
    let admitted = false;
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
          beginAttempt: async () => {
            admitted = true;
            return mockWorkClaim();
          },
          signal: new AbortController().signal,
          getEscalation: () => (admitted ? escalation : undefined),
          getClaim: () => undefined,
        }),
      ),
    );

    await runExecution();

    expect(mocks.runFullPrTriage).toHaveBeenCalledWith(expect.objectContaining({ escalation }));
  });

  it("publishes terminal stale-head report when Project checkout sees head_sha_mismatch", async () => {
    const committedSha = "c".repeat(40);
    const diff =
      "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-bad\n+ok\n";
    let checkoutCalls = 0;
    mocks.withWritablePrCheckout.mockImplementation(async (_params, run) => {
      checkoutCalls += 1;
      if (checkoutCalls === 1) {
        return run({
          dir: "/tmp/produce",
          headRef: "branch",
          baseSha: "a".repeat(40),
          commit: vi.fn(),
          push: vi.fn(),
          listCommittedShas: () => [committedSha],
          listCommittedDetails: () => [{ sha: committedSha, subject: "fix: app", diff }],
        });
      }
      throw new AppError({
        domain: "pr_workspace",
        kind: "head_sha_mismatch",
        message: "Fetched PR head moved",
      });
    });
    mocks.runFullPrTriage.mockResolvedValue({
      submitted: true,
      payload: {
        verdicts: [
          {
            verdict: "fixed",
            threadRootCommentId: 1,
            commitSha: committedSha,
            evidence: "fixed",
          },
        ],
      },
      commitByThreadRootCommentId: new Map([[1, committedSha]]),
      commitErrors: [],
    });

    const result = await runExecution();

    expect(result).toMatchObject({ kind: "completed", degradation: ["push_stale"] });
    expect(mocks.publishTriageReportOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(TRIAGE_STALE_HEAD_NOTICE),
      }),
    );
    expect(mocks.publishTriage).not.toHaveBeenCalled();
  });

  it("handles PR closure during bulk replay while continuing to propagate cancellation", async () => {
    mockDurableExecution(item({ payload: { mode: "bulk" } }));
    mocks.parseStoredTriagePreviewDetail.mockReturnValue(storedPreview());
    mocks.withoutNewer.mockResolvedValueOnce(storedPreview());
    mocks.replayPreviewHunks.mockRejectedValueOnce(new TriageClosedPullRequestError());

    const closedResult = await runExecution();

    expect(closedResult).toMatchObject({ kind: "completed", degradation: ["push_closed"] });
    expect(mocks.publishTriageReportOnly).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining(TRIAGE_CLOSED_PR_NOTICE),
      }),
    );
    expect(mocks.publishTriage).not.toHaveBeenCalled();

    mocks.withoutNewer.mockResolvedValueOnce(storedPreview());
    mocks.replayPreviewHunks.mockRejectedValueOnce(new TriageCancelledError());

    await expect(runExecution()).rejects.toBeInstanceOf(TriageCancelledError);
  });
});

vi.mock("../src/agentWork/workItemStateRepository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/workItemStateRepository.ts")>()),
  shouldSkipWork: mocks.shouldSkipWork,
}));
vi.mock("../src/agentWork/prHeadCiState.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/prHeadCiState.ts")>()),
  loadPrHeadCiState: vi.fn(async () => null),
}));
