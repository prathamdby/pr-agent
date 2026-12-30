vi.mock("../src/review/findingMarker.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/review/findingMarker.ts")>()),
  threadMutationLock: () => (apply: () => Promise<unknown>) => apply(),
}));
const publicationWrites = vi.hoisted(() => ({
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
        write: publicationWrites.write,
      }),
    reconcilePendingIntents: vi.fn(async () => ({ reconciled: 0, stillPending: 0 })),
    findCompletedPublishRecordId: vi.fn(async () => null),
  };
});
const recordPublishStep = publicationWrites.write;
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

vi.mock("../src/agentWork/prActorLease.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/prActorLease.ts")>()),
  assertPrActorLeaseHeld: vi.fn(async () => undefined),
}));
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { tryLightweightAutoReviewCompletion } from "../src/agentWork/reviewReschedule.ts";
import type { AgentWorkItem } from "../src/agentWork/types.ts";
import { REVIEW_SUMMARY_SENTINEL } from "../src/review/reviewSchema.ts";
import { createFakePrSurface } from "./helpers/fakePrSurface.ts";
import { LIGHTWEIGHT_REVIEW_COMPLETION_LEAD } from "../src/settings/index.ts";
import { FINDING_INVENTORY_UNAVAILABLE_NOTE } from "../src/review/reviewSchema.ts";

vi.mock("../src/agentWork/publishRecordRepository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/publishRecordRepository.ts")>()),
  getSummaryCommentGithubId: vi.fn(async () => null),
}));

vi.mock("../src/agentWork/workItemStateRepository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/workItemStateRepository.ts")>()),
  shouldSkipWork: vi.fn(),
}));

vi.mock("../src/review/run/reviewRunMetrics.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/review/run/reviewRunMetrics.ts")>()),
  snapshotReviewRunMetrics: vi.fn(() => null),
}));

vi.mock("../src/agentWork/prHeadCiState.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/prHeadCiState.ts")>()),
  loadRenderableHeadCi: vi.fn(async () => ({
    summary: { status: "pending", headline: "CI is pending", failures: [] },
    version: 1,
  })),
  requestHeadCiProjection: vi.fn(async () => "skipped"),
}));

const summaryWrite = vi.hoisted(() =>
  vi.fn(
    async (params: {
      readonly prSurface: import("../src/github/prSurface.ts").PrSurface;
      readonly body: string;
      readonly hintCommentId?: number | null;
      readonly [key: string]: unknown;
    }): Promise<{ readonly id: number; readonly updated: boolean; readonly skipped?: true }> =>
      params.prSurface.upsertProgressComment(
        params.body,
        "## PR Agent Review",
        params.hintCommentId != null
          ? { id: params.hintCommentId, url: "https://example.com/c" }
          : null,
      ),
  ),
);

vi.mock("../src/review/publish/reviewPublish.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/review/publish/reviewPublish.ts")>()),
  createReviewSummaryComment: (deps: {
    readonly prSurface: import("../src/github/prSurface.ts").PrSurface;
    readonly reviewLens: string;
    readonly coordination?: object;
  }) => ({
    conclude: (write: { readonly body: string; readonly hintCommentId?: number | null }) =>
      summaryWrite({
        prSurface: deps.prSurface,
        reviewLens: deps.reviewLens,
        ...deps.coordination,
        ...write,
        progressRevision: 7,
      }),
  }),
}));

import { getSummaryCommentGithubId } from "../src/agentWork/publishRecordRepository.ts";
import { shouldSkipWork } from "../src/agentWork/workItemStateRepository.ts";
import { snapshotReviewRunMetrics } from "../src/review/run/reviewRunMetrics.ts";
import { requestHeadCiProjection, loadRenderableHeadCi } from "../src/agentWork/prHeadCiState.ts";

const pool = {} as Pool;

function autoReviewItem(overrides: { headSha?: string } = {}): AgentWorkItem {
  return {
    id: "wi-1",
    webhookEventId: "ev-1",
    type: "review",
    source: "auto",
    status: "running",
    owner: "o",
    repo: "r",
    prNumber: 1,
    installationId: 42,
    headSha: overrides.headSha ?? "sha",
    reviewLens: "review",
    resourceKey: "o/r#1",
    attemptCount: 1,
    payload: { mode: "review", source: "auto" },
    cancelRequestedAt: new Date(),
  };
}

function fakeSurface() {
  return createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
}

describe("tryLightweightAutoReviewCompletion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(shouldSkipWork).mockResolvedValue(false);
    vi.mocked(snapshotReviewRunMetrics).mockReturnValue(null);
    vi.mocked(loadRenderableHeadCi).mockResolvedValue({
      summary: { status: "pending", headline: "CI is pending", failures: [] },
      version: 1,
    });
  });

  it("does not publish summary when shouldSkipWork is true", async () => {
    vi.mocked(shouldSkipWork).mockResolvedValue(true);
    const { surface, controls } = fakeSurface();

    const result = await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem(),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: null,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });

    expect(result).toEqual({
      handled: true,
      published: false,
      reason: "skipped",
    });
    expect(controls.events.filter((event) => event.kind === "upsertProgressComment")).toHaveLength(
      0,
    );
    expect(summaryWrite).not.toHaveBeenCalled();
    expect(recordPublishStep).not.toHaveBeenCalled();
  });

  it("stops before close-out when the summary write is skipped", async () => {
    const { surface } = fakeSurface();
    const publishThreadBatch = vi.spyOn(surface, "publishThreadBatch");
    vi.mocked(summaryWrite).mockResolvedValueOnce({
      id: 0,
      updated: false,
      skipped: true,
    });

    const result = await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem(),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: null,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });

    expect(result).toEqual({ handled: true, published: false, reason: "skipped" });
    expect(recordPublishStep).not.toHaveBeenCalled();
    expect(requestHeadCiProjection).not.toHaveBeenCalled();
    expect(publishThreadBatch).not.toHaveBeenCalled();
  });

  it("publishes summary when trivial and work is not skipped", async () => {
    const { surface, controls } = fakeSurface();
    const result = await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem(),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: null,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });

    expect(result).toMatchObject({ handled: true, published: true });
    expect(summaryWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        progressRevision: 7,
        workItemId: "wi-1",
        resourceKey: "o/r#1",
      }),
    );
    expect(controls.events.some((event) => event.kind === "upsertProgressComment")).toBe(true);
    expect(recordPublishStep).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({ step: "summary_comment" }),
    );
    expect(requestHeadCiProjection).toHaveBeenCalled();
  });

  it("returns a neutral check and notes the gap when thread state is incomplete", async () => {
    const { surface, controls } = fakeSurface();
    controls.setThreadResolutionStatus("partial", "thread pagination failed");

    const result = await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem(),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: null,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });

    expect(result).toMatchObject({
      handled: true,
      published: true,
      check: { conclusion: "neutral", blockingCount: 0 },
    });
    const upsertArgs = vi.mocked(summaryWrite).mock.calls[0]?.[0];
    expect(upsertArgs?.body).toContain(FINDING_INVENTORY_UNAVAILABLE_NOTE);
    expect(recordPublishStep).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({
        step: "summary_comment",
        detail: expect.objectContaining({
          ownCheckFailing: false,
          ownCheckIncomplete: true,
          ownCheckFailSeverity: "P2",
        }),
      }),
    );
  });

  it("writes a terminal lightweight body that replaces the queued stub wording", async () => {
    const { surface, controls } = fakeSurface();
    controls.setProgressComment(
      REVIEW_SUMMARY_SENTINEL,
      `${REVIEW_SUMMARY_SENTINEL}\n\n> [!NOTE]\n> Review queued on the latest commit.\n<!-- pr-agent:progress-revision workItemId=wi-1 value=0 -->`,
      99,
    );
    vi.mocked(getSummaryCommentGithubId).mockResolvedValue(99);

    const result = await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem({ headSha: "5f93e93419cbd32419388cffd90b88804fe6259c" }),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: 3,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });

    expect(result).toMatchObject({ handled: true, published: true, summaryId: 99 });
    const upsertArgs = vi.mocked(summaryWrite).mock.calls[0]?.[0];
    expect(upsertArgs?.progressRevision).toBe(7);
    expect(upsertArgs?.hintCommentId).toBe(99);
    expect(upsertArgs?.body).toContain(LIGHTWEIGHT_REVIEW_COMPLETION_LEAD);
    expect(upsertArgs?.body).not.toContain("Review queued on the latest commit.");
    expect(upsertArgs?.body).toContain("<!-- pr-agent:ci-summary");
    expect(upsertArgs?.body).toContain(
      "<!-- pr-agent:review-meta headSha=5f93e93419cbd32419388cffd90b88804fe6259c lens=review stale=false -->",
    );
  });

  it("publishes a 0s footer when metrics snapshot is null", async () => {
    const { surface, controls } = fakeSurface();
    const result = await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem({ headSha: "abc123def456" }),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: null,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });

    expect(result).toMatchObject({ handled: true, published: true });
    expect(snapshotReviewRunMetrics).toHaveBeenCalled();
    const upsert = controls.events.find((event) => event.kind === "upsertProgressComment");
    expect(upsert?.kind === "upsertProgressComment" && upsert.body).toContain(
      "<sub>abc123d ⋅ general ⋅ 0s ⋅ grok-4.5</sub>",
    );
  });

  it("uses worker-start metrics for the footer duration and ignores stub post time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T12:10:00.000Z"));
    vi.mocked(snapshotReviewRunMetrics).mockReturnValue({
      startedAtMs: Date.parse("2026-07-22T12:08:00.000Z"),
    } as ReturnType<typeof snapshotReviewRunMetrics>);
    const { surface, controls } = fakeSurface();

    await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem({ headSha: "abc123def456" }),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: null,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });

    const upsert = controls.events.find((event) => event.kind === "upsertProgressComment");
    expect(upsert?.kind === "upsertProgressComment" && upsert.body).toContain(
      "<sub>abc123d ⋅ general ⋅ 2m ⋅ grok-4.5</sub>",
    );
    vi.useRealTimers();
  });

  it("uses stored summary id when resolving the progress comment", async () => {
    vi.mocked(getSummaryCommentGithubId).mockResolvedValue(55);
    const { surface, controls } = fakeSurface();
    controls.setProgressComment(REVIEW_SUMMARY_SENTINEL, "existing", 55);

    await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem(),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: null,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });

    expect(getSummaryCommentGithubId).toHaveBeenCalledWith(pool, "o/r#1", "review");
    const resolve = controls.events.find((event) => event.kind === "resolveProgressComment");
    expect(resolve).toMatchObject({
      kind: "resolveProgressComment",
      hintCommentId: 55,
    });
    expect(summaryWrite).toHaveBeenCalledWith(expect.objectContaining({ hintCommentId: 55 }));
  });

  it("submits a COMMENT review with neutral check after a published docs-only summary", async () => {
    const { surface } = fakeSurface();
    const publishThreadBatch = vi.spyOn(surface, "publishThreadBatch");
    const result = await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem(),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: null,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });
    expect(result).toMatchObject({
      handled: true,
      published: true,
      check: { conclusion: "neutral", blockingCount: 0 },
    });
    expect(publishThreadBatch).toHaveBeenCalledWith(
      expect.objectContaining({ event: "COMMENT", commitId: "sha" }),
    );
  });

  it("comments after a lightweight summary when the inventory is incomplete", async () => {
    const { surface, controls } = fakeSurface();
    controls.setThreadResolutionStatus("partial", "thread pagination failed");
    const publishThreadBatch = vi.spyOn(surface, "publishThreadBatch");
    const result = await tryLightweightAutoReviewCompletion(pool, {
      item: autoReviewItem(),
      reviewLens: "review",
      prSurface: surface,
      model: "grok-4.5",
      leaseEpoch: null,
      checkFailSeverity: "P2",
      preflight: {
        files: [{ filename: "README.md", status: "modified" }],
        truncated: false,
        fileCount: 1,
        totalChanges: 1,
      },
    });
    expect(result).toMatchObject({
      handled: true,
      published: true,
      check: { conclusion: "neutral", blockingCount: 0 },
    });
    expect(publishThreadBatch).toHaveBeenCalledWith(
      expect.objectContaining({ event: "COMMENT", commitId: "sha" }),
    );
  });
});
