const publicationWrites = vi.hoisted(() => ({
  completed: vi
    .fn<import("../src/agentWork/publishOnce.ts").PublishRecordStore["completed"]>()
    .mockResolvedValue(null),
  write: vi
    .fn<import("../src/agentWork/publishOnce.ts").PublishRecordStore["write"]>()
    .mockResolvedValue(undefined),
}));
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
        completed: publicationWrites.completed,
        write: publicationWrites.write,
      }),
  };
});
const recordPublishStep = publicationWrites.write;
const publishStoreState = vi.hoisted(() => ({
  store: undefined as unknown as import("../src/agentWork/publishOnce.ts").PublishIntentStore,
}));
vi.mock("../src/agentWork/operationIntentRepository.ts", async (importOriginal) => {
  const { operationIntentRepositoryMock } = await import("./helpers/operationIntentMock.ts");
  return {
    ...(await importOriginal<object>()),
    ...operationIntentRepositoryMock(publishStoreState),
  };
});
import { createDurableExecutionContext } from "../src/agentWork/durableJob.ts";
import { createFakePublishStore } from "./helpers/fakePublishStore.ts";
import { createLeaseMutationBoundary } from "../src/agentWork/leasedExecution.ts";
import {
  descriptionPrBodyOperationKey,
  operationIntentMarker,
} from "../src/agentWork/publishOnce.ts";
import { initEvlog, runWithOperationLogger, tryUseLogger } from "../src/evlog.ts";
import { reconcileOperationIntent } from "../src/agentWork/operationIntentRepository.ts";
import { makeDurableJobMetadata } from "./helpers/executorDurableHarness.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { PgBoss } from "pg-boss";
import type { EscalationPlan } from "../src/agentWork/retryPolicy.ts";
import {
  DESCRIPTION_AGENT_HEADER,
  DESCRIPTION_AUTH_FAILURE_MESSAGE,
  DESCRIPTION_BILLING_FAILURE_MESSAGE,
  DESCRIPTION_FAILURE_MESSAGE,
} from "../src/settings/index.ts";
import { makeTestConfig } from "./helpers/config.ts";
import { makeDescriptionWorkItem } from "./helpers/agentWorkItems.ts";
import { mockLocalPrWorkspace } from "./helpers/mockWorkspace.ts";
import * as repo from "../src/agentWork/workItemStateRepository.ts";
import {
  fakeDurablePrSurface,
  mockWorkClaim,
  resetDurablePrSurface,
  durablePrSurfaceControls,
  setupDefaultDurableRepositoryMocks,
} from "./helpers/executorDurableHarness.ts";
import * as prSurfaceModule from "../src/github/prSurface.ts";

const mocks = vi.hoisted(() => ({
  runDescriptionRun: vi.fn(),
  withPrRepositoryView: vi.fn(),
}));

vi.mock("../src/agentWork/workItemStateRepository.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/agentWork/workItemStateRepository.ts")>();
  return {
    ...actual,
    shouldSkipWork: vi.fn().mockResolvedValue(false),
    getWorkItemCore: vi.fn(),
    getWorkItemPayload: vi.fn(),
    claimWorkForExecution: vi.fn().mockResolvedValue({
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      startedAt: new Date("2026-01-01T00:00:05.000Z"),
      attemptCount: 1,
    }),
    markWorkCompleted: vi.fn().mockResolvedValue(true),
    markWorkFailed: vi.fn().mockResolvedValue(true),
    markWorkRetrying: vi.fn().mockResolvedValue(true),
    markWorkCancelled: vi.fn().mockResolvedValue(true),
    markWorkPublishDegraded: vi.fn().mockResolvedValue(undefined),
    updateRunningWorkHeadSha: vi.fn().mockResolvedValue(true),
  };
});

vi.mock("../src/agent/description/descriptionRun.ts", () => ({
  runFullPrDescription: mocks.runDescriptionRun,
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
vi.mock("../src/agentWork/prActorLease.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agentWork/prActorLease.ts")>();
  return {
    ...actual,
    isPrActorLeaseHeld: vi.fn().mockResolvedValue(true),
    assertPrActorLeaseHeld: vi.fn().mockResolvedValue(undefined),
    lockPrActorLeaseForUpdate: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("../src/prWorkspace/localPrWorkspace.ts", () => ({
  withPrRepositoryView: mocks.withPrRepositoryView,
}));

vi.mock("../src/github/appAuth.ts", () => ({
  mintInstallationAuth: vi.fn(),
  getAppBotIdentity: vi.fn(),
}));

import { createWorkDefinitions } from "../src/agentWork/worker.ts";
import { openInstallationSurface } from "../src/agentWork/installationSurface.ts";
import * as prActorLease from "../src/agentWork/prActorLease.ts";
import * as artifactRepo from "../src/agentWork/workOutputArtifactRepository.ts";
import {
  canonicalInputFingerprint,
  encodeCanonicalArtifact,
} from "../src/agentWork/canonicalArtifact.ts";
import { AppError } from "../src/errors/appError.ts";

let runExecution: () => Promise<unknown>;
function configureExecution(
  run: (definition: ReturnType<typeof createWorkDefinitions>["description"]) => Promise<unknown>,
) {
  runExecution = () =>
    run(
      createWorkDefinitions({ cfg, pool, boss, installationSurface: openInstallationSurface() })
        .description,
    );
}

const cfg = makeTestConfig({ models: { model: "test" } });
const pool = {
  options: { max: 10 },
  connect: async () => ({
    query: async () => ({ rows: [], rowCount: 0 }),
    release: () => undefined,
  }),
} as unknown as Pool;
const boss = {} as PgBoss;

function descriptionItem(source: "slash" | "auto" = "slash") {
  return makeDescriptionWorkItem({ source, headSha: "head" });
}

function mockDurableExecution(
  item = descriptionItem(),
  executionEnv: { escalation?: EscalationPlan; prSurface?: prSurfaceModule.PrSurface } = {},
) {
  configureExecution(async (spec) => {
    const result = await spec.execute(
      item,
      createDurableExecutionContext({
        pool,
        item: item,
        prSurface: executionEnv.prSurface ?? fakeDurablePrSurface(),
        headSha: "head",
        leaseEpoch: 1,
        job: makeDurableJobMetadata(),
        beginAttempt: async () => mockWorkClaim(),
        signal: new AbortController().signal,
        getEscalation: () => executionEnv.escalation,
        getClaim: () => undefined,
      }),
    );
    return result;
  });
}

async function runTerminalFailure(source: "slash" | "auto", prBody = "manual pr body") {
  durablePrSurfaceControls().setPullRequestBody(prBody);
  const item = descriptionItem(source);
  configureExecution(async (spec) => {
    await spec.onTerminalFailure?.(item, fakeDurablePrSurface(), new Error("dead"));
  });
  await runExecution();
}

describe("description work definition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    publishStoreState.store = createFakePublishStore();
    publicationWrites.completed.mockResolvedValue(null);
    publicationWrites.write.mockResolvedValue(undefined);
    vi.mocked(prActorLease.isPrActorLeaseHeld).mockResolvedValue(true);
    vi.mocked(prActorLease.assertPrActorLeaseHeld).mockResolvedValue(undefined);
    resetDurablePrSurface();
    vi.spyOn(prSurfaceModule, "createPrSurface").mockImplementation(() => fakeDurablePrSurface());
    setupDefaultDurableRepositoryMocks();
    mocks.runDescriptionRun.mockResolvedValue({
      published: true,
      publishSuperseded: false,
    });
    mocks.withPrRepositoryView.mockImplementation(async (_params, run) =>
      run({
        agentCwd: "/tmp/pr-agent",
        workspace: mockLocalPrWorkspace("/tmp/pr-agent"),
      }),
    );
    mockDurableExecution();
  });

  it("posts slash failure comment on terminal pg-boss attempt", async () => {
    await runTerminalFailure("slash");

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
    expect(durablePrSurfaceControls().replies[0]?.body.split("\n\n")[0]).toBe(
      DESCRIPTION_FAILURE_MESSAGE,
    );
  });

  it("posts auto failure comment when description header is absent", async () => {
    await runTerminalFailure("auto", "manual pr body");

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
  });

  it("stays silent for auto terminal failure when description header is present", async () => {
    await runTerminalFailure("auto", `intro\n${DESCRIPTION_AGENT_HEADER}\ncontent`);

    expect(durablePrSurfaceControls().replies).toHaveLength(0);
  });

  it("marks publish degraded when description run reports unpublished output", async () => {
    mocks.runDescriptionRun.mockResolvedValue({
      published: false,
      publishSuperseded: false,
    });

    expect(await runExecution()).toMatchObject({
      kind: "completed",
      degradation: ["publish_not_completed"],
    });
    expect(mocks.withPrRepositoryView).toHaveBeenCalledWith(
      expect.objectContaining({ includePolicySnapshot: false, includeSymbolIndex: false }),
      expect.any(Function),
    );
    expect(mocks.withPrRepositoryView.mock.calls[0]?.[0]?.baseSha).toBeUndefined();
  });

  it("posts the failure comment when an automatic description is not published", async () => {
    durablePrSurfaceControls().setPullRequestBody("manual pr body");
    mocks.runDescriptionRun.mockResolvedValue({
      published: false,
      publishSuperseded: false,
      lastEnd: "tool_budget",
    });
    mockDurableExecution(descriptionItem("auto"));

    await runExecution();

    expect(durablePrSurfaceControls().replies.map((reply) => reply.body.split("\n\n")[0])).toEqual([
      DESCRIPTION_FAILURE_MESSAGE,
    ]);
  });

  it("posts safe billing and auth failure messages from onTerminalFailure without leaking AppError.message", async () => {
    durablePrSurfaceControls().setPullRequestBody("manual pr body");
    const billingError = new AppError({
      domain: "provider",
      kind: "billing_exhausted",
      message: "402 raw-provider-billing-detail",
      context: { httpStatus: 402, billingReason: "http_402" },
    });
    const item = descriptionItem("slash");
    configureExecution(async (spec) => {
      await spec.onTerminalFailure?.(item, fakeDurablePrSurface(), billingError, 1);
    });

    await runExecution();

    expect(durablePrSurfaceControls().replies.map((reply) => reply.body.split("\n\n")[0])).toEqual([
      DESCRIPTION_BILLING_FAILURE_MESSAGE,
    ]);
    expect(durablePrSurfaceControls().replies[0]?.body).not.toContain(
      "raw-provider-billing-detail",
    );
    expect(DESCRIPTION_AUTH_FAILURE_MESSAGE).toContain("credentials");
  });

  it("stays silent for an unpublished description after the lease is lost", async () => {
    vi.mocked(prActorLease.isPrActorLeaseHeld).mockResolvedValue(false);
    mocks.runDescriptionRun.mockResolvedValue({
      published: false,
      publishSuperseded: false,
    });
    mockDurableExecution(descriptionItem("auto"));

    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(0);
  });

  it.each(["receipt", "marker"] as const)(
    "recovers a slash run that published before redelivery from its %s",
    async (evidence) => {
      const item = descriptionItem();
      if (evidence === "receipt") {
        publicationWrites.completed.mockResolvedValueOnce({ bodyUpdated: true });
      } else {
        const marker = operationIntentMarker(
          descriptionPrBodyOperationKey(item.resourceKey),
          item.id,
        );
        durablePrSurfaceControls().setPullRequestBody(`${DESCRIPTION_AGENT_HEADER}\n${marker}`);
      }
      mocks.runDescriptionRun.mockResolvedValue({ published: false, publishSuperseded: false });
      mockDurableExecution(item);

      await expect(runExecution()).resolves.toMatchObject({
        kind: "completed",
        completion: { outcome: "published" },
      });
      expect(durablePrSurfaceControls().replies).toHaveLength(0);
    },
  );

  it("still notifies a fresh slash run when a different work item wrote the description", async () => {
    const item = descriptionItem();
    const marker = operationIntentMarker(descriptionPrBodyOperationKey(item.resourceKey), "older");
    durablePrSurfaceControls().setPullRequestBody(`${DESCRIPTION_AGENT_HEADER}\n${marker}`);
    mocks.runDescriptionRun.mockResolvedValue({ published: false, publishSuperseded: false });
    mockDurableExecution(item);

    await expect(runExecution()).resolves.toMatchObject({ completion: { outcome: "degraded" } });
    expect(durablePrSurfaceControls().replies).toHaveLength(1);
  });

  it("does not claim failure while this work item's body update may have reached GitHub", async () => {
    const item = descriptionItem();
    const operationKey = descriptionPrBodyOperationKey(item.resourceKey);
    await publishStoreState.store.persistOperationIntent(pool, {
      workItemId: item.id,
      operationKey,
      mutationKind: "github.pr_body",
    });
    await publishStoreState.store.reconcileOperationIntent(pool, {
      workItemId: item.id,
      operationKey,
      status: "outcome_unknown",
    });
    mocks.runDescriptionRun.mockResolvedValue({ published: false, publishSuperseded: false });
    mockDurableExecution(item);

    await expect(runExecution()).resolves.toMatchObject({ completion: { outcome: "degraded" } });
    expect(durablePrSurfaceControls().replies).toHaveLength(0);
  });

  it("keeps rejected tool values out of the unpublished warning", async () => {
    initEvlog("warn", { silent: true, suppressDrainWarning: true });
    mocks.runDescriptionRun.mockResolvedValue({
      published: false,
      publishSuperseded: false,
      lastEnd: "tool_budget",
      validationFailed: true,
      lastValidationError: 'Invalid type: received "sample private project"',
    });

    try {
      await runWithOperationLogger({ method: "JOB", path: "/description" }, async () => {
        await runExecution();
        const events = tryUseLogger()?.getContext().events;
        expect(events).toContainEqual(
          expect.objectContaining({
            event: "description_not_published",
            turnEnd: "tool_budget",
            validationFailed: true,
          }),
        );
        expect(JSON.stringify(events)).not.toContain("sample private project");
      });
    } finally {
      initEvlog("error", { silent: true, suppressDrainWarning: true });
    }
  });

  it("completes degraded without notifying if the notice preflight lookup fails", async () => {
    vi.mocked(repo.shouldSkipWork).mockRejectedValueOnce(
      new Error("database connection interrupted"),
    );
    mocks.runDescriptionRun.mockResolvedValue({ published: false, publishSuperseded: false });

    await expect(runExecution()).resolves.toMatchObject({
      kind: "completed",
      completion: { outcome: "degraded" },
    });
    expect(durablePrSurfaceControls().replies).toHaveLength(0);
  });

  it.each([false, true])(
    "recovers an accepted failure reply without reposting (surface fence: %s)",
    async (fenced) => {
      const item = descriptionItem();
      const raw = fakeDurablePrSurface();
      const replyAt = raw.replyAt.bind(raw);
      const post = vi.spyOn(raw, "replyAt").mockImplementationOnce(async (target, body) => {
        await replyAt(target, body);
        throw new Error("GitHub accepted the comment but the connection dropped");
      });
      const surfaceFor = (leaseEpoch: number) =>
        !fenced
          ? raw
          : prSurfaceModule.withPrSurfaceMutationBoundary(
              raw,
              createLeaseMutationBoundary({
                pool,
                workItemId: item.id,
                resourceKey: item.resourceKey,
                leaseEpoch,
                signal: new AbortController().signal,
              }),
            );
      mocks.runDescriptionRun.mockResolvedValue({ published: false, publishSuperseded: false });

      mockDurableExecution(item, { prSurface: surfaceFor(1) });
      await expect(runExecution()).resolves.toMatchObject({ completion: { outcome: "degraded" } });
      expect(reconcileOperationIntent).toHaveBeenCalledWith(
        pool,
        expect.objectContaining({
          workItemId: item.id,
          operationKey: `description:failure_reply:${item.resourceKey}`,
          status: "reconciled",
          detail: expect.objectContaining({ __result: { commentId: expect.any(Number) } }),
        }),
      );
      mockDurableExecution(item, { prSurface: surfaceFor(2) });
      await expect(runExecution()).resolves.toMatchObject({ completion: { outcome: "degraded" } });
      expect(post).toHaveBeenCalledTimes(1);
      expect(durablePrSurfaceControls().replies).toHaveLength(1);
    },
  );

  it("reuses the feature notice receipt even on a surface without a mutation boundary", async () => {
    mocks.runDescriptionRun.mockResolvedValue({ published: false, publishSuperseded: false });

    await runExecution();
    await runExecution();

    expect(durablePrSurfaceControls().replies).toHaveLength(1);
  });

  it("does not mark publish degraded when description publishes successfully", async () => {
    const escalation = { attempt: 2, kinds: ["tool_rounds"] } as const;
    mockDurableExecution(descriptionItem(), { escalation });

    await runExecution();

    expect(mocks.runDescriptionRun).toHaveBeenCalledWith(expect.objectContaining({ escalation }));
    expect(repo.markWorkPublishDegraded).not.toHaveBeenCalled();
  });

  it("does not mark publish degraded when publish was superseded", async () => {
    mocks.runDescriptionRun.mockResolvedValue({
      published: false,
      publishSuperseded: true,
    });

    await runExecution();

    expect(repo.markWorkPublishDegraded).not.toHaveBeenCalled();
  });

  it("treats a lost PR actor lease as publish superseded", async () => {
    vi.mocked(prActorLease.isPrActorLeaseHeld).mockResolvedValue(false);
    mocks.runDescriptionRun.mockImplementation(
      async (params: { shouldAbortPublish?: () => Promise<boolean> }) => {
        const aborted = params.shouldAbortPublish ? await params.shouldAbortPublish() : false;
        return { published: !aborted, publishSuperseded: aborted };
      },
    );
    mockDurableExecution();

    await runExecution();

    expect(mocks.runDescriptionRun).toHaveBeenCalled();
    expect(repo.markWorkPublishDegraded).not.toHaveBeenCalled();
  });

  it("rejects description publish when the PR actor lease is lost", async () => {
    vi.mocked(recordPublishStep).mockImplementation(async (_pool, params) => {
      if (params.leaseEpoch != null) {
        await prActorLease.assertPrActorLeaseHeld(pool, params.workItemId, params.leaseEpoch);
      }
    });
    vi.mocked(prActorLease.assertPrActorLeaseHeld).mockRejectedValue(
      new AppError({
        domain: "agent_work",
        kind: "pr_actor_lease_lost",
        message: "PR actor lease is no longer held by this execution",
      }),
    );
    mocks.runDescriptionRun.mockImplementation(
      async (params: {
        recordPublishStep?: (detail: Record<string, unknown>) => Promise<void>;
      }) => {
        await params.recordPublishStep?.({ body: "x" });
        return { published: true, publishSuperseded: false };
      },
    );
    mockDurableExecution();

    await expect(runExecution()).rejects.toMatchObject({
      code: "agent_work.pr_actor_lease_lost",
    });
  });

  it("replays a recovered canonical description artifact without consuming beginAttempt", async () => {
    const item = descriptionItem("slash");
    const validPayload = {
      title: "Add phased description publication",
      type: ["Enhancement"] as const,
      description: "- Cuts over description executor to runPhasedExecutor.",
    };
    const savedEncoded = encodeCanonicalArtifact({ payload: { payload: validPayload } });
    if (!savedEncoded.ok) throw new Error("expected artifact envelope encoding to succeed");
    const fp = canonicalInputFingerprint({
      workItemId: item.id,
      headSha: "head",
      source: item.payload.source,
      userSupplement: item.payload.userSupplement ?? null,
    });
    vi.mocked(artifactRepo.getWorkOutputArtifact).mockResolvedValueOnce({
      workItemId: item.id,
      artifactKind: "description_payload",
      headSha: "head",
      inputFingerprint: fp,
      envelope: savedEncoded.envelope,
      payloadHash: savedEncoded.payloadHash,
      encodedBytes: savedEncoded.encodedBytes,
      leaseEpoch: 1,
      attemptCount: 1,
    });
    vi.mocked(artifactRepo.incrementWorkOutputArtifactAttempt).mockResolvedValueOnce(2);
    const beginAttempt = vi.fn(async () => mockWorkClaim());
    const prSurface = fakeDurablePrSurface();
    const spec = createWorkDefinitions({
      cfg,
      pool,
      boss,
      installationSurface: openInstallationSurface(),
    }).description;

    const result = await spec.execute(
      item,
      createDurableExecutionContext({
        pool,
        item,
        prSurface,
        headSha: "head",
        leaseEpoch: 1,
        job: makeDurableJobMetadata(),
        beginAttempt,
        signal: new AbortController().signal,
        getClaim: () => undefined,
        getEscalation: () => undefined,
      }),
    );

    expect(result).toMatchObject({
      kind: "completed",
      completion: { kind: "description", outcome: "published", source: "slash" },
    });
    expect(beginAttempt).not.toHaveBeenCalled();
    expect(mocks.runDescriptionRun).not.toHaveBeenCalled();
    expect(artifactRepo.incrementWorkOutputArtifactAttempt).toHaveBeenCalledWith(pool, {
      workItemId: item.id,
      artifactKind: "description_payload",
      fence: { kind: "lease", epoch: 1 },
    });
  });

  it("throws publication_attempts_exhausted when description replay exceeds publication budget", async () => {
    const item = descriptionItem("slash");
    const validPayload = {
      title: "Add phased description publication",
      type: ["Enhancement"] as const,
      description: "- Cuts over description executor to runPhasedExecutor.",
    };
    const savedEncoded = encodeCanonicalArtifact({ payload: { payload: validPayload } });
    if (!savedEncoded.ok) throw new Error("expected artifact envelope encoding to succeed");
    const fp = canonicalInputFingerprint({
      workItemId: item.id,
      headSha: "head",
      source: item.payload.source,
      userSupplement: item.payload.userSupplement ?? null,
    });
    vi.mocked(artifactRepo.getWorkOutputArtifact).mockResolvedValueOnce({
      workItemId: item.id,
      artifactKind: "description_payload",
      headSha: "head",
      inputFingerprint: fp,
      envelope: savedEncoded.envelope,
      payloadHash: savedEncoded.payloadHash,
      encodedBytes: savedEncoded.encodedBytes,
      leaseEpoch: 1,
      attemptCount: cfg.queue.retryLimit + 1,
    });
    vi.mocked(artifactRepo.incrementWorkOutputArtifactAttempt).mockResolvedValueOnce(
      cfg.queue.retryLimit + 2,
    );
    const beginAttempt = vi.fn(async () => mockWorkClaim());
    const spec = createWorkDefinitions({
      cfg,
      pool,
      boss,
      installationSurface: openInstallationSurface(),
    }).description;

    await expect(
      spec.execute(
        item,
        createDurableExecutionContext({
          pool,
          item,
          prSurface: fakeDurablePrSurface(),
          headSha: "head",
          leaseEpoch: 1,
          job: makeDurableJobMetadata(),
          beginAttempt,
          signal: new AbortController().signal,
          getClaim: () => undefined,
          getEscalation: () => undefined,
        }),
      ),
    ).rejects.toMatchObject({ code: "agent_work.publication_attempts_exhausted" });
    expect(beginAttempt).not.toHaveBeenCalled();
    expect(mocks.runDescriptionRun).not.toHaveBeenCalled();
  });

  it("replays a legacy pre-upgrade description artifact and resets model attempt count", async () => {
    const item = descriptionItem("slash");
    const validPayload = {
      title: "Add phased description publication",
      type: ["Enhancement"] as const,
      description: "- Cuts over description executor to runPhasedExecutor.",
    };
    const legacyEnvelope = JSON.stringify({ payload: validPayload });
    const inputParts = {
      workItemId: item.id,
      headSha: "head",
      source: item.payload.source,
      userSupplement: item.payload.userSupplement ?? null,
    };
    const legacyFp = artifactRepo.workOutputInputFingerprint(inputParts);
    const canonicalFp = canonicalInputFingerprint(inputParts);
    expect(legacyFp).not.toBe(canonicalFp);

    vi.mocked(artifactRepo.getWorkOutputArtifact).mockResolvedValueOnce({
      workItemId: item.id,
      artifactKind: "description_payload",
      headSha: "head",
      inputFingerprint: legacyFp,
      envelope: legacyEnvelope,
      payloadHash: artifactRepo.sha256Hex(legacyEnvelope),
      encodedBytes: Buffer.byteLength(legacyEnvelope, "utf8"),
      leaseEpoch: 1,
      attemptCount: cfg.queue.retryLimit + 1,
    });
    vi.mocked(artifactRepo.incrementWorkOutputArtifactAttempt).mockResolvedValueOnce(1);
    const beginAttempt = vi.fn(async () => mockWorkClaim());
    const spec = createWorkDefinitions({
      cfg,
      pool,
      boss,
      installationSurface: openInstallationSurface(),
    }).description;

    const result = await spec.execute(
      item,
      createDurableExecutionContext({
        pool,
        item,
        prSurface: fakeDurablePrSurface(),
        headSha: "head",
        leaseEpoch: 1,
        job: makeDurableJobMetadata(),
        beginAttempt,
        signal: new AbortController().signal,
        getClaim: () => undefined,
        getEscalation: () => undefined,
      }),
    );

    expect(result).toMatchObject({
      kind: "completed",
      completion: { kind: "description", outcome: "published", source: "slash" },
    });
    expect(beginAttempt).not.toHaveBeenCalled();
    expect(mocks.runDescriptionRun).not.toHaveBeenCalled();
    expect(artifactRepo.saveWorkOutputArtifact).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        workItemId: item.id,
        artifactKind: "description_payload",
        inputFingerprint: canonicalFp,
        attemptCount: 0,
      }),
    );
  });
});
