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
        completed: mocks.completed,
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
import type { PgBoss } from "pg-boss";
import { AppError } from "../src/errors/appError.ts";
import { askFailureReplyOperationKey, askReplyOperationKey } from "../src/agentWork/publishOnce.ts";
import { ASK_AUTH_FAILURE_MESSAGE, ASK_BILLING_FAILURE_MESSAGE } from "../src/settings/index.ts";
import { makeTestConfig } from "./helpers/config.ts";
import {
  durablePrSurfaceControls,
  fakeDurablePrSurface,
  mockWorkClaim,
  resetDurablePrSurface,
} from "./helpers/executorDurableHarness.ts";
import { makeAskWorkItem } from "./helpers/agentWorkItems.ts";
import { mockLocalPrWorkspace } from "./helpers/mockWorkspace.ts";
import * as prSurfaceModule from "../src/github/prSurface.ts";

const mocks = vi.hoisted(() => ({
  completed: vi.fn(),
  write: vi.fn(),
  runAskRun: vi.fn(),
  withPrRepositoryView: vi.fn(),
  getAppBotIdentity: vi.fn(),
  findExistingAskReplyComment: vi.fn(),
  recordAskProviderUsage: vi.fn(),
  createAskExecutionId: vi.fn(),
}));

vi.mock("../src/agent/ask/askRun.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/ask/askRun.ts")>()),
  runAskRun: mocks.runAskRun,
}));

vi.mock("../src/prWorkspace/localPrWorkspace.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/prWorkspace/localPrWorkspace.ts")>()),
  withPrRepositoryView: mocks.withPrRepositoryView,
}));

vi.mock("../src/github/appAuth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/github/appAuth.ts")>()),
  getAppBotIdentity: mocks.getAppBotIdentity,
}));

vi.mock("../src/agent/ask/askSafety.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/ask/askSafety.ts")>();
  return {
    ...actual,
    findExistingAskReplyComment: mocks.findExistingAskReplyComment,
  };
});

vi.mock("../src/evlog.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/evlog.ts")>()),
  logWarn: vi.fn(),
}));

vi.mock("../src/agentWork/workOutputArtifactRepository.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/agentWork/workOutputArtifactRepository.ts")>();
  return {
    ...actual,
    saveWorkOutputArtifact: vi.fn().mockResolvedValue(null),
    getWorkOutputArtifact: vi.fn().mockResolvedValue(null),
    deleteWorkOutputArtifact: vi.fn().mockResolvedValue(false),
    incrementWorkOutputArtifactAttempt: vi.fn().mockResolvedValue(1),
  };
});
vi.mock("../src/agentWork/askQuota.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/askQuota.ts")>()),
  recordAskProviderUsage: mocks.recordAskProviderUsage,
  createAskExecutionId: mocks.createAskExecutionId,
}));

import { createWorkDefinitions } from "../src/agentWork/worker.ts";
import { openInstallationSurface } from "../src/agentWork/installationSurface.ts";
import * as artifactRepo from "../src/agentWork/workOutputArtifactRepository.ts";
import {
  canonicalInputFingerprint,
  encodeCanonicalArtifact,
} from "../src/agentWork/canonicalArtifact.ts";

let runExecution: () => Promise<unknown>;
function configureExecution(
  run: (definition: ReturnType<typeof createWorkDefinitions>["ask"]) => Promise<unknown>,
) {
  runExecution = () =>
    run(
      createWorkDefinitions({ cfg, pool, boss, installationSurface: openInstallationSurface() })
        .ask,
    );
}

const cfg = makeTestConfig({ models: { model: "test" } });
const heldAdvisoryLocks = new Set<string>();
const pool = {
  options: { max: 10 },
  query: async (sql: string) =>
    sql.includes("FROM agent_work_items")
      ? { rows: [{ status: "running", cancel_requested_at: null }], rowCount: 1 }
      : { rows: [], rowCount: 0 },
  connect: async () => ({
    query: async (sql: string, params?: readonly unknown[]) => {
      if (sql.includes("pg_try_advisory_lock")) {
        const key = typeof params?.[0] === "string" ? params[0] : "";
        if (heldAdvisoryLocks.has(key)) return { rows: [{ locked: false }], rowCount: 1 };
        heldAdvisoryLocks.add(key);
        return { rows: [{ locked: true }], rowCount: 1 };
      }
      if (sql.includes("pg_advisory_unlock")) {
        const key = typeof params?.[0] === "string" ? params[0] : "";
        const had = heldAdvisoryLocks.delete(key);
        return { rows: [{ unlocked: had }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  }),
} as unknown as Pool;
const boss = {} as PgBoss;

function askItem() {
  return makeAskWorkItem({ headSha: "head" });
}

function mockDurableExecution() {
  configureExecution(async (spec) => {
    await spec.execute(
      askItem(),
      createDurableExecutionContext({
        pool,
        item: askItem(),
        prSurface: fakeDurablePrSurface(),
        headSha: "head",
        leaseEpoch: null,
        job: makeDurableJobMetadata(),
        beginAttempt: async () => mockWorkClaim(),
        signal: new AbortController().signal,
        getClaim: () => undefined,
        getEscalation: () => undefined,
      }),
    );
  });
}

function mockRepositoryView() {
  mocks.withPrRepositoryView.mockImplementation(async (_params, run) =>
    run({
      agentCwd: "/tmp/pr-agent",
      workspace: mockLocalPrWorkspace(),
    }),
  );
}

describe("ask work definition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDurablePrSurface();
    vi.spyOn(prSurfaceModule, "createPrSurface").mockImplementation(() => fakeDurablePrSurface());
    mocks.completed.mockResolvedValue(null);
    mocks.write.mockResolvedValue(undefined);
    mocks.runAskRun.mockResolvedValue({ answer: "answer" });
    mocks.recordAskProviderUsage.mockResolvedValue(undefined);
    mocks.createAskExecutionId.mockReturnValue("11111111-1111-4111-8111-111111111111");
    mocks.getAppBotIdentity.mockResolvedValue({ userId: 1, login: "pr-agent[bot]" });
    mocks.findExistingAskReplyComment.mockResolvedValue(null);
    mockDurableExecution();
    mockRepositoryView();
  });

  it("runs the agent and records first answer publish", async () => {
    await runExecution();

    expect(mocks.withPrRepositoryView).toHaveBeenCalledWith(
      expect.objectContaining({ includePolicySnapshot: false, includeSymbolIndex: false }),
      expect.any(Function),
    );
    expect(mocks.withPrRepositoryView.mock.calls[0]?.[0]?.baseSha).toBeUndefined();
    expect(mocks.runAskRun).toHaveBeenCalledTimes(1);
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain("answer");
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.write).toHaveBeenCalledWith(pool, {
      workItemId: "wi-1",
      resourceKey: "o/r#1",
      step: "ask_reply",
      reviewLens: "ask",
      detail: {
        replyTargetKind: "prConversation",
        commentId: expect.any(Number),
      },
      leaseEpoch: null,
    });
    const intent = await publishStoreState.store.getOperationIntent(
      pool,
      "wi-1",
      askReplyOperationKey("o/r#1", 99),
    );
    expect(intent?.status).toBe("reconciled");
    expect(intent?.detail.__result).toEqual({
      commentId: expect.any(Number),
    });
    expect(mocks.runAskRun).toHaveBeenCalledWith(expect.objectContaining({ pool }));
    expect(mocks.recordAskProviderUsage).toHaveBeenCalledWith(pool, {
      workItemId: "wi-1",
      executionId: "11111111-1111-4111-8111-111111111111",
      usage: undefined,
    });
  });

  it("records known usage under a new execution id for each model run", async () => {
    mocks.createAskExecutionId
      .mockReturnValueOnce("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
      .mockReturnValueOnce("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    mocks.runAskRun
      .mockResolvedValueOnce({
        answer: "first",
        usage: { estimated: false, totalTokens: 4 },
      })
      .mockResolvedValueOnce({
        answer: "second",
        usage: { estimated: false, totalTokens: 9 },
      });

    await runExecution();
    publishStoreState.store = createFakePublishStore();
    resetDurablePrSurface();
    mocks.completed.mockResolvedValue(null);
    await runExecution();

    expect(mocks.runAskRun).toHaveBeenCalledTimes(2);
    expect(mocks.recordAskProviderUsage).toHaveBeenNthCalledWith(1, pool, {
      workItemId: "wi-1",
      executionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      usage: { estimated: false, totalTokens: 4 },
    });
    expect(mocks.recordAskProviderUsage).toHaveBeenNthCalledWith(2, pool, {
      workItemId: "wi-1",
      executionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      usage: { estimated: false, totalTokens: 9 },
    });
  });

  it("skips agent and answer publish when the ask reply was already recorded", async () => {
    mocks.completed.mockResolvedValue({});

    await runExecution();

    expect(mocks.withPrRepositoryView).not.toHaveBeenCalled();
    expect(mocks.runAskRun).not.toHaveBeenCalled();
    expect(durablePrSurfaceControls().replies).toHaveLength(0);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.recordAskProviderUsage).not.toHaveBeenCalled();
    expect(mocks.createAskExecutionId).not.toHaveBeenCalled();
  });

  it("returns degraded when the publish record fails after answer delivery", async () => {
    let result: unknown;
    mocks.write.mockRejectedValue(new Error("record failed"));
    configureExecution(async (spec) => {
      result = await spec.execute(
        askItem(),
        createDurableExecutionContext({
          pool,
          item: askItem(),
          prSurface: fakeDurablePrSurface(),
          headSha: "head",
          leaseEpoch: null,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });

    await runExecution();

    expect(result).toMatchObject({ kind: "completed", degradation: ["publish_record_failed"] });
    expect(mocks.runAskRun).toHaveBeenCalledTimes(1);
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });

  it("skips terminal failure reply after the answer was delivered", async () => {
    mocks.write.mockRejectedValue(new Error("record failed"));
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await spec.execute(
        item,
        createDurableExecutionContext({
          pool,
          item: item,
          prSurface,
          headSha: "head",
          leaseEpoch: null,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
      await spec.onTerminalFailure?.(item, prSurface, new Error("complete failed"));
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain("answer");
  });

  it("skips terminal failure reply when durable ask_reply is already published", async () => {
    mocks.completed.mockResolvedValue({});
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await spec.onTerminalFailure?.(item, prSurface, new Error("dead"));
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(0);
  });

  it("skips terminal failure reply when a fresh hook finds a stashed ask_reply intent", async () => {
    const operationKey = askReplyOperationKey("o/r#1", 99);
    await publishStoreState.store.persistOperationIntent(pool, {
      workItemId: "wi-1",
      operationKey,
      mutationKind: "github.ask_reply",
      detail: { step: "ask_reply", reviewLens: "ask", __result: { commentId: 4242 } },
    });
    await publishStoreState.store.reconcileOperationIntent(pool, {
      workItemId: "wi-1",
      operationKey,
      status: "reconciled",
    });
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await spec.onTerminalFailure?.(item, prSurface, new Error("dead after crash"));
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(0);
  });

  it("skips terminal failure reply when a fresh hook recovers the delivered reply", async () => {
    await publishStoreState.store.persistOperationIntent(pool, {
      workItemId: "wi-1",
      operationKey: askReplyOperationKey("o/r#1", 99),
      mutationKind: "github.ask_reply",
      detail: { step: "ask_reply" },
    });
    mocks.findExistingAskReplyComment.mockResolvedValue({
      commentId: 5151,
      targetKind: "prConversation",
    });
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await spec.onTerminalFailure?.(item, prSurface, new Error("dead after crash"));
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(0);
    expect(mocks.findExistingAskReplyComment).toHaveBeenCalled();
  });

  it("falls back to one PR comment across retries when inline thread reply fails", async () => {
    const item = makeAskWorkItem({
      headSha: "head",
      payload: {
        question: "why this line?",
        replyTarget: {
          kind: "inlineReviewThread",
          prNumber: 1,
          inReplyToCommentId: 55,
        },
        commentId: 99,
      },
    });
    durablePrSurfaceControls().rejectNextInlineReviewReply(
      Object.assign(new Error("thread unavailable"), { status: 404 }),
    );
    configureExecution(async (spec) => {
      await spec.execute(
        item,
        createDurableExecutionContext({
          pool,
          item: item,
          prSurface: fakeDurablePrSurface(),
          headSha: "head",
          leaseEpoch: null,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });

    await runExecution();
    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.target).toEqual({
      kind: "prConversation",
      prNumber: 1,
    });
    expect(durablePrSurfaceControls().replies[0]?.body).toContain(
      "Could not reply in the review thread",
    );
    expect(durablePrSurfaceControls().replies[0]?.body).toContain("answer");
    expect(
      await publishStoreState.store.getOperationIntent(
        pool,
        item.id,
        askReplyOperationKey(item.resourceKey, 99),
      ),
    ).toMatchObject({
      status: "reconciled",
      detail: { replyTargetKind: "prConversation" },
    });
    expect(mocks.write).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({
        detail: expect.objectContaining({ commentId: expect.any(Number) }),
      }),
    );
  });

  it("reconciles an accepted-then-error inline reply without conversation fallback", async () => {
    const item = makeAskWorkItem({
      headSha: "head",
      payload: {
        question: "why this line?",
        replyTarget: {
          kind: "inlineReviewThread",
          prNumber: 1,
          inReplyToCommentId: 55,
        },
        commentId: 99,
      },
    });
    durablePrSurfaceControls().acceptThenRejectNextInlineReviewReply(
      Object.assign(new Error("GitHub timed out after accepting the reply"), { status: 503 }),
    );
    mocks.findExistingAskReplyComment.mockResolvedValue({
      commentId: 4242,
      targetKind: "inlineReviewThread",
    });
    configureExecution(async (spec) => {
      await spec.execute(
        item,
        createDurableExecutionContext({
          pool,
          item: item,
          prSurface: fakeDurablePrSurface(),
          headSha: "head",
          leaseEpoch: null,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      );
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.target).toEqual({
      kind: "inlineReviewThread",
      prNumber: 1,
      inReplyToCommentId: 55,
    });
    expect(mocks.write).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({
        detail: expect.objectContaining({
          replyTargetKind: "inlineReviewThread",
          commentId: 4242,
        }),
      }),
    );
  });

  it("posts terminal failure reply when the ask never delivered an answer", async () => {
    mocks.runAskRun.mockRejectedValue(new Error("agent failed"));
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await expect(
        spec.execute(
          item,
          createDurableExecutionContext({
            pool,
            item: item,
            prSurface,
            headSha: "head",
            leaseEpoch: null,
            job: makeDurableJobMetadata(),
            beginAttempt: async () => mockWorkClaim(),
            signal: new AbortController().signal,
            getClaim: () => undefined,
            getEscalation: () => undefined,
          }),
        ),
      ).rejects.toThrow("agent failed");
      await spec.onTerminalFailure?.(item, prSurface, new Error("dead"));
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain(
      "could not complete this ask after retries",
    );
    expect(durablePrSurfaceControls().replies[0]?.body).toContain("**Question:** what changed?");
  });

  it("refunds ask provider token reservation with zero usage and posts billing copy on provider.billing_exhausted", async () => {
    const billingError = new AppError({
      domain: "provider",
      kind: "billing_exhausted",
      message: "402 raw-secret-provider-detail",
      context: { httpStatus: 402, billingReason: "http_402" },
    });
    mocks.runAskRun.mockRejectedValueOnce(billingError);
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await expect(
        spec.execute(
          item,
          createDurableExecutionContext({
            pool,
            item,
            prSurface,
            headSha: "abc1234",
            leaseEpoch: null,
            job: makeDurableJobMetadata(),
            beginAttempt: async () => mockWorkClaim(),
            signal: new AbortController().signal,
            getClaim: () => undefined,
            getEscalation: () => undefined,
          }),
        ),
      ).rejects.toBe(billingError);
      await spec.onTerminalFailure?.(item, prSurface, billingError);
    });

    await runExecution();

    expect(mocks.recordAskProviderUsage).toHaveBeenCalledWith(pool, {
      workItemId: "wi-1",
      executionId: expect.any(String),
      usage: { estimated: false, totalTokens: 0 },
    });
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain(ASK_BILLING_FAILURE_MESSAGE);
    expect(durablePrSurfaceControls().replies[0]?.body).not.toContain("raw-secret-provider-detail");
    expect(ASK_AUTH_FAILURE_MESSAGE).toContain("credentials");

    mocks.recordAskProviderUsage.mockClear();
    mocks.runAskRun.mockImplementationOnce(async (runParams) => {
      runParams.onPartialUsage?.({ estimated: false, totalTokens: 1200 });
      throw billingError;
    });
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await expect(
        spec.execute(
          item,
          createDurableExecutionContext({
            pool,
            item,
            prSurface,
            headSha: "abc1234",
            leaseEpoch: null,
            job: makeDurableJobMetadata(),
            beginAttempt: async () => mockWorkClaim(),
            signal: new AbortController().signal,
            getClaim: () => undefined,
            getEscalation: () => undefined,
          }),
        ),
      ).rejects.toBe(billingError);
    });

    await runExecution();

    expect(mocks.recordAskProviderUsage).toHaveBeenCalledWith(pool, {
      workItemId: "wi-1",
      executionId: expect.any(String),
      usage: { estimated: false, totalTokens: 1200 },
    });
  });

  it("posts exactly one failure reply when a fresh hook finds nothing durable", async () => {
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await spec.onTerminalFailure?.(item, prSurface, new Error("dead"));
      await spec.onTerminalFailure?.(item, prSurface, new Error("retried hook"));
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain(
      "could not complete this ask after retries",
    );
    const intent = await publishStoreState.store.getOperationIntent(
      pool,
      "wi-1",
      askFailureReplyOperationKey("o/r#1", 99),
    );
    expect(intent?.status).toBe("reconciled");
    expect(intent?.detail.__result).toEqual({ commentId: expect.any(Number) });
  });

  it("posts exactly one failure reply when answer intent is outcome_unknown and nothing was recovered", async () => {
    const answerKey = askReplyOperationKey("o/r#1", 99);
    await publishStoreState.store.persistOperationIntent(pool, {
      workItemId: "wi-1",
      operationKey: answerKey,
      mutationKind: "github.ask_reply",
      detail: { step: "ask_reply" },
    });
    await publishStoreState.store.reconcileOperationIntent(pool, {
      workItemId: "wi-1",
      operationKey: answerKey,
      status: "outcome_unknown",
    });
    mocks.findExistingAskReplyComment.mockResolvedValue(null);
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await spec.onTerminalFailure?.(item, prSurface, new Error("dead after unknown mutate"));
      await spec.onTerminalFailure?.(item, prSurface, new Error("retried hook"));
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body).toContain(
      "could not complete this ask after retries",
    );
    const failure = await publishStoreState.store.getOperationIntent(
      pool,
      "wi-1",
      askFailureReplyOperationKey("o/r#1", 99),
    );
    expect(failure?.status).toBe("reconciled");
    expect(failure?.detail.__result).toEqual({ commentId: expect.any(Number) });
  });

  it("does not post terminal failure reply on non-terminal retry", async () => {
    mocks.runAskRun.mockRejectedValue(new Error("transient"));
    configureExecution(async (spec) => {
      const item = askItem();
      const prSurface = fakeDurablePrSurface();
      await expect(
        spec.execute(
          item,
          createDurableExecutionContext({
            pool,
            item: item,
            prSurface,
            headSha: "head",
            leaseEpoch: null,
            job: makeDurableJobMetadata(),
            beginAttempt: async () => mockWorkClaim(),
            signal: new AbortController().signal,
            getClaim: () => undefined,
            getEscalation: () => undefined,
          }),
        ),
      ).rejects.toThrow("transient");
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(0);
  });

  it("does not remutate or rerun the model after post-mutate / pre-reconcile crash", async () => {
    vi.spyOn(publishStoreState.store, "reconcileOperationIntent").mockRejectedValueOnce(
      new Error("crash before reconcile"),
    );

    await expect(runExecution()).rejects.toThrow("crash before reconcile");

    expect(mocks.runAskRun).toHaveBeenCalledTimes(1);
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    const operationKey = askReplyOperationKey("o/r#1", 99);
    const pending = await publishStoreState.store.getOperationIntent(pool, "wi-1", operationKey);
    expect(pending?.status).toBe("pending");
    expect(pending?.detail.__result).toEqual({ commentId: expect.any(Number) });
    expect(mocks.write).not.toHaveBeenCalled();

    mocks.runAskRun.mockClear();
    mocks.findExistingAskReplyComment.mockClear();
    resetDurablePrSurface();
    vi.spyOn(prSurfaceModule, "createPrSurface").mockImplementation(() => fakeDurablePrSurface());

    await runExecution();

    expect(mocks.runAskRun).not.toHaveBeenCalled();
    expect(durablePrSurfaceControls().replies).toHaveLength(0);
    expect(mocks.findExistingAskReplyComment).not.toHaveBeenCalled();
    expect(mocks.recordAskProviderUsage).toHaveBeenCalledTimes(1);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(
      (await publishStoreState.store.getOperationIntent(pool, "wi-1", operationKey))?.status,
    ).toBe("reconciled");
  });

  it("recovers from a remote ask reply when intent is pending without __result", async () => {
    await publishStoreState.store.persistOperationIntent(pool, {
      workItemId: "wi-1",
      operationKey: askReplyOperationKey("o/r#1", 99),
      mutationKind: "github.ask_reply",
      detail: { step: "ask_reply" },
    });
    mocks.findExistingAskReplyComment.mockResolvedValue({ commentId: 4242 });

    await runExecution();

    expect(mocks.runAskRun).not.toHaveBeenCalled();
    expect(durablePrSurfaceControls().replies).toHaveLength(0);
    expect(mocks.findExistingAskReplyComment).toHaveBeenCalledTimes(1);
    expect(mocks.recordAskProviderUsage).not.toHaveBeenCalled();
    expect(mocks.write).toHaveBeenCalledWith(pool, {
      workItemId: "wi-1",
      resourceKey: "o/r#1",
      step: "ask_reply",
      reviewLens: "ask",
      detail: { replyTargetKind: "prConversation", commentId: 4242 },
      leaseEpoch: null,
    });
    expect(
      (
        await publishStoreState.store.getOperationIntent(
          pool,
          "wi-1",
          askReplyOperationKey("o/r#1", 99),
        )
      )?.status,
    ).toBe("reconciled");
  });

  it("recovers a remote ask reply when intent is outcome_unknown without __result", async () => {
    const operationKey = askReplyOperationKey("o/r#1", 99);
    await publishStoreState.store.persistOperationIntent(pool, {
      workItemId: "wi-1",
      operationKey,
      mutationKind: "github.ask_reply",
      detail: { step: "ask_reply" },
    });
    await publishStoreState.store.reconcileOperationIntent(pool, {
      workItemId: "wi-1",
      operationKey,
      status: "outcome_unknown",
    });
    mocks.findExistingAskReplyComment.mockResolvedValue({ commentId: 5151 });

    await runExecution();

    expect(mocks.runAskRun).not.toHaveBeenCalled();
    expect(durablePrSurfaceControls().replies).toHaveLength(0);
    expect(mocks.recordAskProviderUsage).not.toHaveBeenCalled();
    expect(mocks.write).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({
        detail: expect.objectContaining({ commentId: 5151 }),
      }),
    );
    const intent = await publishStoreState.store.getOperationIntent(pool, "wi-1", operationKey);
    expect(intent?.status).toBe("reconciled");
    expect(intent?.detail.__result).toEqual({ commentId: 5151 });
    expect(intent?.detail.recoveredAfterMutating).toBe(true);
  });

  it("does not scan remote comments when no pending intent exists for this ask", async () => {
    mocks.findExistingAskReplyComment.mockResolvedValue({ commentId: 9999 });

    await runExecution();

    expect(mocks.findExistingAskReplyComment).not.toHaveBeenCalled();
    expect(mocks.runAskRun).toHaveBeenCalledTimes(1);
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
  });

  it("overlaps loading PR discussion with workspace preparation", async () => {
    let discussionStartedBeforeViewReady = false;
    let releaseView!: () => void;
    const viewGate = new Promise<void>((resolve) => {
      releaseView = resolve;
    });
    const baseSurface = fakeDurablePrSurface();
    const listConversationComments = baseSurface.listConversationComments.bind(baseSurface);
    const overlappedSurface = {
      ...baseSurface,
      listConversationComments: async () => {
        discussionStartedBeforeViewReady = true;
        releaseView();
        return listConversationComments();
      },
    };
    mocks.withPrRepositoryView.mockImplementationOnce(async (_params, run) => {
      await viewGate;
      return run({
        agentCwd: "/tmp/pr-agent",
        workspace: mockLocalPrWorkspace(),
      });
    });

    const item = askItem();
    await createWorkDefinitions({
      cfg,
      pool,
      boss,
      installationSurface: openInstallationSurface(),
    }).ask.execute(
      item,
      createDurableExecutionContext({
        pool,
        item,
        prSurface: overlappedSurface,
        headSha: "head",
        leaseEpoch: null,
        job: makeDurableJobMetadata(),
        beginAttempt: async () => mockWorkClaim(),
        signal: new AbortController().signal,
        getClaim: () => undefined,
        getEscalation: () => undefined,
      }),
    );

    expect(discussionStartedBeforeViewReady).toBe(true);
    expect(mocks.runAskRun).toHaveBeenCalledTimes(1);
  });

  it("propagates discussion load rejection while repository view is gated", async () => {
    let releaseView!: () => void;
    const viewGate = new Promise<void>((resolve) => {
      releaseView = resolve;
    });
    const baseSurface = fakeDurablePrSurface();
    const failingSurface = {
      ...baseSurface,
      listInlineReviewThreads: async () => {
        queueMicrotask(() => releaseView());
        throw new Error("discussion fetch failed");
      },
    };
    mocks.withPrRepositoryView.mockImplementationOnce(async (_params, run) => {
      await viewGate;
      return run({
        agentCwd: "/tmp/pr-agent",
        workspace: mockLocalPrWorkspace(),
      });
    });

    const item = askItem();
    await expect(
      createWorkDefinitions({
        cfg,
        pool,
        boss,
        installationSurface: openInstallationSurface(),
      }).ask.execute(
        item,
        createDurableExecutionContext({
          pool,
          item,
          prSurface: failingSurface,
          headSha: "head",
          leaseEpoch: null,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      ),
    ).rejects.toThrow("discussion fetch failed");
    expect(mocks.runAskRun).not.toHaveBeenCalled();
  });

  it("blocks discussion fetch and workspace setup when beginAttempt rejects with attempts_exhausted", async () => {
    const baseSurface = fakeDurablePrSurface();
    const listConversationComments = vi.fn(baseSurface.listConversationComments.bind(baseSurface));
    const guardedSurface = {
      ...baseSurface,
      listConversationComments,
    };
    mocks.withPrRepositoryView.mockClear();

    const item = askItem();
    await expect(
      createWorkDefinitions({
        cfg,
        pool,
        boss,
        installationSurface: openInstallationSurface(),
      }).ask.execute(
        item,
        createDurableExecutionContext({
          pool,
          item,
          prSurface: guardedSurface,
          headSha: "head",
          leaseEpoch: null,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => {
            throw new Error("attempts_exhausted");
          },
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      ),
    ).rejects.toThrow("attempts_exhausted");
    expect(listConversationComments).not.toHaveBeenCalled();
    expect(mocks.withPrRepositoryView).not.toHaveBeenCalled();
    expect(mocks.runAskRun).not.toHaveBeenCalled();
  });

  it("replays a recovered canonical ask artifact without consuming beginAttempt", async () => {
    const item = askItem();
    const savedEncoded = encodeCanonicalArtifact({
      payload: { answer: "Recovered answer from durable artifact.", executionGeneration: "gen-1" },
    });
    if (!savedEncoded.ok) throw new Error("expected ask artifact encoding to succeed");
    const fp = canonicalInputFingerprint({
      workItemId: item.id,
      headSha: "head",
      commentId: item.payload.commentId,
      replyTarget: item.payload.replyTarget,
    });
    vi.mocked(artifactRepo.getWorkOutputArtifact).mockResolvedValueOnce({
      workItemId: item.id,
      artifactKind: "ask_reply",
      headSha: "head",
      inputFingerprint: fp,
      envelope: savedEncoded.envelope,
      payloadHash: savedEncoded.payloadHash,
      encodedBytes: savedEncoded.encodedBytes,
      leaseEpoch: null,
      attemptCount: 1,
    });
    vi.mocked(artifactRepo.incrementWorkOutputArtifactAttempt).mockResolvedValueOnce(2);
    const beginAttempt = vi.fn(async () => mockWorkClaim());

    const result = await createWorkDefinitions({
      cfg,
      pool,
      boss,
      installationSurface: openInstallationSurface(),
    }).ask.execute(
      item,
      createDurableExecutionContext({
        pool,
        item,
        prSurface: fakeDurablePrSurface(),
        headSha: "head",
        leaseEpoch: null,
        job: makeDurableJobMetadata(),
        beginAttempt,
        signal: new AbortController().signal,
        getClaim: () => undefined,
        getEscalation: () => undefined,
      }),
    );

    expect(result).toMatchObject({
      kind: "completed",
      completion: { kind: "ask", outcome: "published" },
    });
    expect(beginAttempt).not.toHaveBeenCalled();
    expect(mocks.runAskRun).not.toHaveBeenCalled();
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    const operationKey = askReplyOperationKey(item.resourceKey, item.payload.commentId);
    const intent = await publishStoreState.store.getOperationIntent(pool, item.id, operationKey);
    expect(intent?.detail.executionGeneration).toBe("gen-1");
  });

  it("serializes concurrent ask publications so only one reply is posted", async () => {
    const item = askItem();
    const baseSurface = fakeDurablePrSurface();
    let releaseFirstReply: (() => void) | undefined;
    const firstReplyEntered = new Promise<void>((resolve) => {
      releaseFirstReply = resolve;
    });
    let allowFirstReplyFinish: (() => void) | undefined;
    const firstReplyGate = new Promise<void>((resolve) => {
      allowFirstReplyFinish = resolve;
    });
    let replyCalls = 0;
    const slowSurface = {
      ...baseSurface,
      replyAt: async (target: Parameters<typeof baseSurface.replyAt>[0], body: string) => {
        replyCalls += 1;
        if (replyCalls === 1) {
          releaseFirstReply?.();
          await firstReplyGate;
        }
        return baseSurface.replyAt(target, body);
      },
    };
    let completedWritten = false;
    mocks.completed.mockImplementation(async () => (completedWritten ? { commentId: 101 } : null));
    mocks.write.mockImplementation(async () => {
      completedWritten = true;
    });

    const spec = createWorkDefinitions({
      cfg,
      pool,
      boss,
      installationSurface: openInstallationSurface(),
    }).ask;

    const first = spec.execute(
      item,
      createDurableExecutionContext({
        pool,
        item,
        prSurface: slowSurface,
        headSha: "head",
        leaseEpoch: null,
        executionId: "gen-first",
        job: makeDurableJobMetadata(),
        beginAttempt: async () => mockWorkClaim(),
        signal: new AbortController().signal,
        getClaim: () => undefined,
        getEscalation: () => undefined,
      }),
    );

    await firstReplyEntered;

    const second = spec.execute(
      item,
      createDurableExecutionContext({
        pool,
        item,
        prSurface: slowSurface,
        headSha: "head",
        leaseEpoch: null,
        executionId: "gen-second",
        job: makeDurableJobMetadata(),
        beginAttempt: async () => mockWorkClaim(),
        signal: new AbortController().signal,
        getClaim: () => undefined,
        getEscalation: () => undefined,
      }),
    );

    allowFirstReplyFinish?.();
    await Promise.all([first, second]);

    expect(replyCalls).toBe(1);
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
  });

  it("replays a legacy pre-upgrade ask artifact without rerunning the model", async () => {
    const item = askItem();
    const legacyEnvelope = JSON.stringify({ answer: "Legacy saved answer." });
    const inputParts = {
      workItemId: item.id,
      headSha: "head",
      commentId: item.payload.commentId,
      replyTarget: item.payload.replyTarget,
    };
    const legacyFp = artifactRepo.workOutputInputFingerprint(inputParts);
    const canonicalFp = canonicalInputFingerprint(inputParts);
    expect(legacyFp).not.toBe(canonicalFp);

    vi.mocked(artifactRepo.getWorkOutputArtifact).mockResolvedValueOnce({
      workItemId: item.id,
      artifactKind: "ask_reply",
      headSha: "head",
      inputFingerprint: legacyFp,
      envelope: legacyEnvelope,
      payloadHash: artifactRepo.sha256Hex(legacyEnvelope),
      encodedBytes: Buffer.byteLength(legacyEnvelope, "utf8"),
      leaseEpoch: null,
      attemptCount: cfg.queue.retryLimit + 1,
    });
    vi.mocked(artifactRepo.incrementWorkOutputArtifactAttempt).mockResolvedValueOnce(1);
    const beginAttempt = vi.fn(async () => mockWorkClaim());

    const result = await createWorkDefinitions({
      cfg,
      pool,
      boss,
      installationSurface: openInstallationSurface(),
    }).ask.execute(
      item,
      createDurableExecutionContext({
        pool,
        item,
        prSurface: fakeDurablePrSurface(),
        headSha: "head",
        leaseEpoch: null,
        job: makeDurableJobMetadata(),
        beginAttempt,
        signal: new AbortController().signal,
        getClaim: () => undefined,
        getEscalation: () => undefined,
      }),
    );

    expect(result).toMatchObject({
      kind: "completed",
      completion: { kind: "ask", outcome: "published" },
    });
    expect(beginAttempt).not.toHaveBeenCalled();
    expect(mocks.runAskRun).not.toHaveBeenCalled();
    expect(artifactRepo.saveWorkOutputArtifact).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        workItemId: item.id,
        artifactKind: "ask_reply",
        inputFingerprint: canonicalFp,
        attemptCount: 0,
      }),
    );
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
  });

  it("aborts ask artifact replay before charging publication attempts when signal is aborted", async () => {
    const item = askItem();
    const savedEncoded = encodeCanonicalArtifact({
      payload: { answer: "Recovered answer.", executionGeneration: "gen-abort" },
    });
    if (!savedEncoded.ok) throw new Error("expected ask artifact encoding to succeed");
    const fp = canonicalInputFingerprint({
      workItemId: item.id,
      headSha: "head",
      commentId: item.payload.commentId,
      replyTarget: item.payload.replyTarget,
    });
    vi.mocked(artifactRepo.getWorkOutputArtifact).mockResolvedValueOnce({
      workItemId: item.id,
      artifactKind: "ask_reply",
      headSha: "head",
      inputFingerprint: fp,
      envelope: savedEncoded.envelope,
      payloadHash: savedEncoded.payloadHash,
      encodedBytes: savedEncoded.encodedBytes,
      leaseEpoch: null,
      attemptCount: 1,
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      createWorkDefinitions({
        cfg,
        pool,
        boss,
        installationSurface: openInstallationSurface(),
      }).ask.execute(
        item,
        createDurableExecutionContext({
          pool,
          item,
          prSurface: fakeDurablePrSurface(),
          headSha: "head",
          leaseEpoch: null,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: controller.signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      ),
    ).rejects.toMatchObject({ code: "agent_work.execution_aborted" });

    expect(artifactRepo.incrementWorkOutputArtifactAttempt).not.toHaveBeenCalled();
    expect(artifactRepo.deleteWorkOutputArtifact).not.toHaveBeenCalled();
    expect(durablePrSurfaceControls().replies).toHaveLength(0);
  });

  it("aborts ask artifact replay after acquiring the publication lock when signal aborts during wait", async () => {
    const item = askItem();
    const savedEncoded = encodeCanonicalArtifact({
      payload: { answer: "Recovered answer.", executionGeneration: "gen-wait-abort" },
    });
    if (!savedEncoded.ok) throw new Error("expected ask artifact encoding to succeed");
    const fp = canonicalInputFingerprint({
      workItemId: item.id,
      headSha: "head",
      commentId: item.payload.commentId,
      replyTarget: item.payload.replyTarget,
    });
    const controller = new AbortController();
    vi.mocked(artifactRepo.getWorkOutputArtifact).mockResolvedValueOnce({
      workItemId: item.id,
      artifactKind: "ask_reply",
      headSha: "head",
      inputFingerprint: fp,
      envelope: savedEncoded.envelope,
      payloadHash: savedEncoded.payloadHash,
      encodedBytes: savedEncoded.encodedBytes,
      leaseEpoch: null,
      attemptCount: 0,
    });
    vi.mocked(artifactRepo.incrementWorkOutputArtifactAttempt).mockImplementationOnce(async () => {
      controller.abort();
      return 1;
    });

    await expect(
      createWorkDefinitions({
        cfg,
        pool,
        boss,
        installationSurface: openInstallationSurface(),
      }).ask.execute(
        item,
        createDurableExecutionContext({
          pool,
          item,
          prSurface: fakeDurablePrSurface(),
          headSha: "head",
          leaseEpoch: null,
          job: makeDurableJobMetadata(),
          beginAttempt: async () => mockWorkClaim(),
          signal: controller.signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      ),
    ).rejects.toMatchObject({ code: "agent_work.execution_aborted" });

    expect(artifactRepo.deleteWorkOutputArtifact).not.toHaveBeenCalled();
    expect(durablePrSurfaceControls().replies).toHaveLength(0);
  });
});
