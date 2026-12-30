import { createFakePublishStore } from "./helpers/fakePublishStore.ts";
import type { ThreadBatchReview } from "../src/github/prSurface.ts";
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
vi.mock("../src/agentWork/publishOnce.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agentWork/publishOnce.ts")>();
  return {
    ...actual,
    reconcilePendingIntents: vi.fn(async () => ({ reconciled: 0, stillPending: 0 })),
    findCompletedPublishRecordId: vi.fn(async () => null),
  };
});
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as v from "valibot";
import type { Pool } from "pg";
import {
  deterministicInlineBatchId,
  reviewInlineBatchOperationKey,
} from "../src/agentWork/publishOnce.ts";
import {
  applyFindingLedgerDelta,
  createFindingLedger,
  type FindingLedger,
} from "../src/review/orchestrator/orchestratorTypes.ts";
import {
  planFindingBatch,
  publishFindingBatch,
  publishPlannedInlineBatch,
  reconciledFindingKey,
  type FindingBatchInput,
} from "../src/review/publish/reviewPublish.ts";
import { reconcileLedgerAfterPlannedBatches } from "../src/review/publish/reviewPublicationPlan.ts";
import type { BoundPolicyJudgePair } from "../src/review/publish/reviewPublish.ts";
import {
  createReviewPublishSession,
  type ReviewPublishSession,
  type ReviewPublishSessionInput,
} from "../src/review/publish/reviewPublish.ts";
import { makeTestConfig } from "./helpers/config.ts";
import { reviewFindingPlacementKey } from "../src/review/placement.ts";
import { reviewFindingSchema, type ReviewFinding } from "../src/review/reviewSchema.ts";
import { REVIEW_POINTER_BODY } from "../src/settings/index.ts";

import { buildFindingInventory } from "../src/review/findingMarker.ts";
import {
  legacyFindingId,
  renderFindingMarker,
  type FindingId,
} from "../src/review/findingMarker.ts";
import type { ReconcileOutcome } from "../src/review/findingLifecycle.ts";
import { recordDeliveredFileRead } from "../src/review/evidenceLedger.ts";
import {
  cachedDiffForFiles,
  cachedDiffForLines,
  completeFindingInventory,
} from "./helpers/reviewPublishTestHelpers.ts";
import {
  createTestEvidenceLedger,
  seedEvidenceForFindings,
} from "./helpers/evidenceTestHelpers.ts";
import {
  createPublishReviewTestHarness,
  type PublishReviewTestHarness,
} from "./helpers/publishReviewTestSetup.ts";

const finding: ReviewFinding = {
  severity: "P1",
  file: "src/a.ts",
  startLine: 10,
  endLine: 10,
  title: "Missing null check",
  detail: "The payload can be null on this path.",
  fixPrompt: "Guard the payload before dereferencing it.",
};

function findingAt(line: number): ReviewFinding {
  return {
    ...finding,
    startLine: line,
    endLine: line,
    title: `Finding at line ${line}`,
    detail: `The code at line ${line} fails for the covered input.`,
  };
}

const PROGRESS_COMMENT_URL = "https://github.com/o/r/pull/1#issuecomment-99";

const stubPool = {
  query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
} as unknown as Pool;

function recordLineTenRead(input: FindingBatchInput) {
  if (input.evidenceLedger)
    recordDeliveredFileRead(input.evidenceLedger, {
      path: "src/a.ts",
      headSha: "abc1234",
      tool: "readWorkspaceFile",
      startLine: 10,
      endLine: 10,
      content: "line ten",
    });
}

function postedFindingIds(result: Awaited<ReturnType<typeof publishFindingBatch>>) {
  return result.kind === "stopped"
    ? []
    : result.delta.accepted.flatMap((entry) => (entry.kind === "posted" ? [entry.findingId] : []));
}

function reconciledAs(target: ReviewFinding, outcome: ReconcileOutcome) {
  return {
    inventory: completeFindingInventory(),
    outcomes: new Map([[reconciledFindingKey(target), outcome]]),
  };
}

function heldInventory(id: FindingId, severity: ReviewFinding["severity"], path: string) {
  const createdAt = "2026-01-01T00:00:00Z";
  return buildFindingInventory({
    threads: {
      status: "ok",
      threads: [
        {
          threadNodeId: `PRRT_${id}`,
          isResolved: false,
          rootCommentId: 42,
          path,
          line: 10,
          startLine: null,
          originalLine: 10,
          originalStartLine: null,
          isOutdated: false,
          diffSide: "RIGHT",
          commentsComplete: true,
          comments: [
            {
              databaseId: 42,
              authorLogin: "pr-agent",
              authorType: "Bot",
              authorUserId: 999,
              body: `**${severity}** · **Held**\n\ndetail\n\n${renderFindingMarker({ id, lens: "correctness", severity })}`,
              createdAt,
              updatedAt: createdAt,
              url: "https://github.com/o/r/pull/1#discussion_r42",
            },
          ],
        },
      ],
    },
    summary: null,
    summaryComplete: true,
    botUserId: 999,
    renames: new Map(),
    deletedPaths: new Set(),
  });
}

let harness: PublishReviewTestHarness;

type BatchOverrides = Partial<Omit<ReviewPublishSessionInput, "ctx" | "findingInventory">> &
  Partial<FindingBatchInput> & {
    readonly seedFindings?: readonly ReviewFinding[];
  };

function batchContext(
  ledger: FindingLedger,
  recordPublishStep = vi.fn(async () => undefined),
  overrides: BatchOverrides = {},
): [ReviewPublishSession, FindingBatchInput] {
  const {
    seedFindings,
    source,
    evidenceLedger: evidenceOverride,
    checkoutCoverage,
    isPathInCheckout,
    repoPolicy,
    boundPolicyJudge,
    precomputedBoundByKey,
    readCheckoutFile,
    reconciled,
    judged,
    coverageGapCeiling,
    ...sessionOverrides
  } = overrides;
  const evidenceLedger = evidenceOverride ?? createTestEvidenceLedger("abc1234");
  if (evidenceOverride == null) {
    seedEvidenceForFindings(evidenceLedger, seedFindings ?? [finding]);
  }
  const session = createReviewPublishSession({
    cfg: makeTestConfig(),
    ctx: {
      owner: "o",
      repo: "r",
      prNumber: 1,
      headSha: "abc1234",
      hasDescriptionReviewMap: false,
    },
    workItemId: "wi-1",
    resolveProgressCommentUrl: async () => PROGRESS_COMMENT_URL,
    prSurface: harness.surface,
    findingInventory: completeFindingInventory(),
    cachedDiffIndex: cachedDiffForLines("src/a.ts", [10]),
    recordPublishStep,
    ...sessionOverrides,
  });
  return [
    session,
    {
      source: source ?? "correctness",
      ledger,
      evidenceLedger,
      checkoutCoverage,
      isPathInCheckout,
      repoPolicy,
      boundPolicyJudge,
      ...(precomputedBoundByKey === undefined ? {} : { precomputedBoundByKey }),
      readCheckoutFile,
      reconciled,
      ...(judged === undefined ? {} : { judged }),
      ...(coverageGapCeiling === undefined ? {} : { coverageGapCeiling }),
    },
  ];
}

describe("publishFindingBatch", () => {
  beforeEach(() => {
    harness = createPublishReviewTestHarness();
    vi.clearAllMocks();
  });

  it("returns empty without GitHub writes when the batch has no findings", async () => {
    const recordPublishStep = vi.fn(async () => undefined);
    const result = await publishFindingBatch(
      [],
      ...batchContext(createFindingLedger(), recordPublishStep, { seedFindings: [] }),
    );

    expect(result.kind).toBe("empty");
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
    expect(recordPublishStep).not.toHaveBeenCalled();
    if (result.kind !== "empty") return;
    expect(result.delta.accepted).toEqual([]);
    expect(result.delta.reaffirmed).toEqual([]);
  });

  it("does not create a GitHub review when reconcile reaffirms the whole batch", async () => {
    const recordPublishStep = vi.fn(async () => undefined);
    const id = legacyFindingId("reaffirmed-thread");
    const result = await publishFindingBatch(
      [finding],
      ...batchContext(createFindingLedger(), recordPublishStep, {
        reconciled: reconciledAs(finding, { kind: "reaffirm", id, severity: finding.severity }),
      }),
    );

    expect(result.kind).toBe("empty");
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
    expect(recordPublishStep).not.toHaveBeenCalled();
    if (result.kind !== "empty") return;
    expect(result.delta.accepted).toEqual([]);
    expect(result.delta.reaffirmed).toEqual([
      expect.objectContaining({ id, heldBy: "run", severity: finding.severity }),
    ]);
    expect(result.delta.threadCallCount).toBe(1);
  });

  it("caps a reaffirmed merge at the test-path, tests-lens, and unjudged ceilings", async () => {
    const id = legacyFindingId("held-p0");
    const capped: ReviewFinding = { ...finding, severity: "P2" };
    const onTestPath = await publishFindingBatch(
      [capped],
      ...batchContext(createFindingLedger(), undefined, {
        reconciled: {
          inventory: heldInventory(id, "P0", "src/foo.test.ts"),
          outcomes: new Map([
            [reconciledFindingKey(capped), { kind: "reaffirm", id, severity: "P2" }],
          ]),
        },
      }),
    );
    expect(onTestPath.kind).toBe("empty");
    if (onTestPath.kind !== "empty") return;
    expect(onTestPath.delta.reaffirmed).toEqual([expect.objectContaining({ id, severity: "P2" })]);

    const testsLens = await publishFindingBatch(
      [capped],
      ...batchContext(createFindingLedger(), undefined, {
        source: "tests",
        reconciled: {
          inventory: heldInventory(id, "P0", "src/a.ts"),
          outcomes: new Map([
            [reconciledFindingKey(capped), { kind: "reaffirm", id, severity: "P2" }],
          ]),
        },
      }),
    );
    expect(testsLens.kind).toBe("empty");
    if (testsLens.kind !== "empty") return;
    expect(testsLens.delta.reaffirmed).toEqual([expect.objectContaining({ id, severity: "P2" })]);
    expect(testsLens.delta.reaffirmed[0]).not.toHaveProperty("coverageGapCeiling");

    const gap: ReviewFinding = { ...finding, severity: "P0" };
    const criticalGap = await publishFindingBatch(
      [gap],
      ...batchContext(createFindingLedger(), undefined, {
        source: "tests",
        coverageGapCeiling: () => "P0",
        reconciled: {
          inventory: heldInventory(id, "P0", "src/foo.test.ts"),
          outcomes: new Map([
            [reconciledFindingKey(gap), { kind: "reaffirm", id, severity: "P0" }],
          ]),
        },
      }),
    );
    expect(criticalGap.kind).toBe("empty");
    if (criticalGap.kind !== "empty") return;
    expect(criticalGap.delta.reaffirmed).toEqual([
      expect.objectContaining({ id, severity: "P0", coverageGapCeiling: "P0" }),
    ]);

    const nonCritical: ReviewFinding = { ...finding, severity: "P1" };
    const loweredGap = await publishFindingBatch(
      [nonCritical],
      ...batchContext(createFindingLedger(), undefined, {
        source: "tests",
        coverageGapCeiling: () => "P1",
        reconciled: {
          inventory: heldInventory(id, "P0", "src/foo.test.ts"),
          outcomes: new Map([
            [reconciledFindingKey(nonCritical), { kind: "reaffirm", id, severity: "P1" }],
          ]),
        },
      }),
    );
    expect(loweredGap.kind).toBe("empty");
    if (loweredGap.kind !== "empty") return;
    expect(loweredGap.delta.reaffirmed).toEqual([
      expect.objectContaining({ id, severity: "P1", coverageGapCeiling: "P1" }),
    ]);

    const unjudgedGap = await publishFindingBatch(
      [gap],
      ...batchContext(createFindingLedger(), undefined, {
        source: "tests",
        judged: false,
        coverageGapCeiling: () => "P0",
        reconciled: {
          inventory: heldInventory(id, "P0", "src/a.ts"),
          outcomes: new Map([
            [reconciledFindingKey(gap), { kind: "reaffirm", id, severity: "P0" }],
          ]),
        },
      }),
    );
    expect(unjudgedGap.kind).toBe("empty");
    if (unjudgedGap.kind !== "empty") return;
    expect(unjudgedGap.delta.reaffirmed).toEqual([
      expect.objectContaining({
        id,
        severity: "P1",
        judged: false,
        coverageGapCeiling: "P0",
      }),
    ]);

    const unjudgedFinding: ReviewFinding = { ...finding, severity: "P0" };
    const unjudged = await publishFindingBatch(
      [unjudgedFinding],
      ...batchContext(createFindingLedger(), undefined, {
        judged: false,
        reconciled: {
          inventory: heldInventory(id, "P0", "src/a.ts"),
          outcomes: new Map([
            [reconciledFindingKey(unjudgedFinding), { kind: "reaffirm", id, severity: "P0" }],
          ]),
        },
      }),
    );
    expect(unjudged.kind).toBe("empty");
    if (unjudged.kind !== "empty") return;
    expect(unjudged.delta.reaffirmed).toEqual([
      expect.objectContaining({ id, severity: "P1", judged: false }),
    ]);

    const raised: ReviewFinding = { ...finding, severity: "P0" };
    const judgedRaise = await publishFindingBatch(
      [raised],
      ...batchContext(createFindingLedger(), undefined, {
        reconciled: {
          inventory: heldInventory(id, "P2", "src/a.ts"),
          outcomes: new Map([
            [reconciledFindingKey(raised), { kind: "reaffirm", id, severity: "P0" }],
          ]),
        },
      }),
    );
    expect(judgedRaise.kind).toBe("empty");
    if (judgedRaise.kind !== "empty") return;
    expect(judgedRaise.delta.reaffirmed).toEqual([expect.objectContaining({ id, severity: "P0" })]);
    expect(judgedRaise.delta.reaffirmed[0]).not.toHaveProperty("judged");
  });

  it("keeps a finding reconciled to an earlier batch out of a second review", async () => {
    const recordPublishStep = vi.fn(async () => undefined);
    const initialLedger = createFindingLedger();
    const first = await publishFindingBatch(
      [finding],
      ...batchContext(initialLedger, recordPublishStep),
    );
    expect(first.kind).toBe("published");
    if (first.kind !== "published") return;
    expect(initialLedger.postedInlineCount).toBe(0);
    expect(recordPublishStep).toHaveBeenCalledWith(
      "inline_review",
      expect.objectContaining({
        githubId: 1,
        meta: expect.objectContaining({
          version: 3,
          workItemId: "wi-1",
          specialist: "correctness",
          reviewId: 1,
          event: "COMMENT",
          findingIds: postedFindingIds(first),
          placements: [
            expect.objectContaining({
              finding,
              resolvedLine: 10,
              findingId: postedFindingIds(first)[0],
            }),
          ],
        }),
      }),
    );
    const ledger = applyFindingLedgerDelta(createFindingLedger(), first.delta);

    const [firstId] = postedFindingIds(first);
    if (firstId == null) throw new Error("first batch posted no finding");

    const second = await publishFindingBatch(
      [finding],
      ...batchContext(ledger, recordPublishStep, {
        reconciled: reconciledAs(finding, {
          kind: "reaffirm",
          id: firstId,
          severity: finding.severity,
        }),
      }),
    );

    expect(second.kind).toBe("empty");
    expect(harness.publishThreadBatch).toHaveBeenCalledTimes(1);
    expect(recordPublishStep).toHaveBeenCalledTimes(1);
    if (second.kind !== "empty") return;
    expect(second.delta.accepted).toEqual([]);
    expect(second.delta.reaffirmed).toEqual([expect.objectContaining({ id: firstId })]);
  });

  it("fails closed and refuses to publish findings that lack evidence", async () => {
    const evidenceLedger = createTestEvidenceLedger("abc1234");
    await expect(
      publishFindingBatch(
        [finding],
        ...batchContext(createFindingLedger(), undefined, { evidenceLedger }),
      ),
    ).rejects.toMatchObject({
      code: "review.finding_batch_invalid",
    });

    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
  });

  it("drops leftover violatedRule and posts no Bound footer without policy", async () => {
    const parsed = v.safeParse(reviewFindingSchema, {
      ...finding,
      violatedRule: ".pr-agent/testing.mdc",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.output).not.toHaveProperty("violatedRule");

    const result = await publishFindingBatch(
      [parsed.output],
      ...batchContext(createFindingLedger(), undefined, { seedFindings: [parsed.output] }),
    );

    expect(result.kind).toBe("published");
    const commentBody = harness.publishThreadBatch.mock.calls[0]?.[0]?.comments?.[0]?.body ?? "";
    expect(commentBody).not.toContain("violatedRule");
    expect(commentBody).not.toContain("Rule ·");
    expect(commentBody).not.toContain("Bound ·");
    expect(commentBody).not.toContain(".pr-agent/testing.mdc");
  });

  it("prints Bound only for judged-yes rules", async () => {
    const findings = Array.from({ length: 10 }, (_, index) => findingAt(10 + index));
    const judge = vi.fn(async (_pairs: readonly BoundPolicyJudgePair[]) => ["p1", "p7"]);
    const result = await publishFindingBatch(
      findings,
      ...batchContext(createFindingLedger(), undefined, {
        seedFindings: findings,
        cachedDiffIndex: cachedDiffForLines(
          "src/a.ts",
          findings.map((item) => item.startLine),
        ),
        boundPolicyJudge: judge,
        repoPolicy: {
          kind: "ok",
          policy: {
            rules: [
              {
                filename: "always.mdc",
                relativePath: ".pr-agent/always.mdc",
                alwaysApply: true,
                globs: [],
                body: "Always apply.",
              },
              {
                filename: "auth.mdc",
                relativePath: ".pr-agent/auth.mdc",
                alwaysApply: false,
                globs: ["src/auth/**"],
                body: "Auth only.",
              },
            ],
          },
        },
      }),
    );

    expect(result.kind).toBe("published");
    expect(judge).toHaveBeenCalledTimes(1);
    const asked = judge.mock.calls[0]?.[0] ?? [];
    expect(asked).toHaveLength(10);
    expect(asked.every((pair) => pair.relativePath === ".pr-agent/always.mdc")).toBe(true);
    const bodies = (harness.publishThreadBatch.mock.calls[0]?.[0]?.comments ?? []).map(
      (comment) => comment.body,
    );
    const boundBodies = bodies.filter((body) =>
      body.includes("<sub>Bound · .pr-agent/always.mdc</sub>"),
    );
    expect(boundBodies).toHaveLength(2);
    expect(bodies.some((body) => body.includes("auth.mdc"))).toBe(false);
    expect(bodies.some((body) => body.includes("Rule ·"))).toBe(false);
  });

  it("renders precomputed Bound footers and calls the judge only for unjudged keys", async () => {
    const first = findingAt(10);
    const second = findingAt(20);
    const firstKey = reviewFindingPlacementKey(first);
    const judge = vi.fn(async (pairs: readonly BoundPolicyJudgePair[]) =>
      pairs.map((pair) => pair.id),
    );
    const result = await publishFindingBatch(
      [first, second],
      ...batchContext(createFindingLedger(), undefined, {
        seedFindings: [first, second],
        cachedDiffIndex: cachedDiffForLines("src/a.ts", [10, 20]),
        boundPolicyJudge: judge,
        precomputedBoundByKey: {
          judgedKeys: new Set([firstKey]),
          boundByKey: new Map([[firstKey, [".pr-agent/always.mdc"]]]),
        },
        repoPolicy: {
          kind: "ok",
          policy: {
            rules: [
              {
                filename: "always.mdc",
                relativePath: ".pr-agent/always.mdc",
                alwaysApply: true,
                globs: [],
                body: "Always check errors.",
              },
            ],
          },
        },
      }),
    );

    expect(result.kind).toBe("published");
    expect(judge).toHaveBeenCalledTimes(1);
    const asked = judge.mock.calls[0]?.[0] ?? [];
    expect(asked).toHaveLength(1);
    expect(asked[0]?.startLine).toBe(20);
    const bodies = (harness.publishThreadBatch.mock.calls[0]?.[0]?.comments ?? []).map(
      (comment) => comment.body,
    );
    expect(bodies).toHaveLength(2);
    expect(bodies.every((body) => body.includes("<sub>Bound · .pr-agent/always.mdc</sub>"))).toBe(
      true,
    );
  });

  it("prints no Bound footer when the judge is missing", async () => {
    const result = await publishFindingBatch(
      [finding],
      ...batchContext(createFindingLedger(), undefined, {
        repoPolicy: {
          kind: "ok",
          policy: {
            rules: [
              {
                filename: "always.mdc",
                relativePath: ".pr-agent/always.mdc",
                alwaysApply: true,
                globs: [],
                body: "Always apply.",
              },
            ],
          },
        },
      }),
    );

    expect(result.kind).toBe("published");
    const commentBody = harness.publishThreadBatch.mock.calls[0]?.[0]?.comments?.[0]?.body ?? "";
    expect(commentBody).not.toContain("Bound ·");
    expect(commentBody).not.toContain(".pr-agent/always.mdc");
  });

  it("redacts secret-shaped finding text before the GitHub write", async () => {
    const secretFinding = {
      ...finding,
      detail: "Leaked key OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz",
    };
    const result = await publishFindingBatch(
      [secretFinding],
      ...batchContext(createFindingLedger(), undefined, { seedFindings: [secretFinding] }),
    );

    expect(result.kind).toBe("published");
    const commentBody = harness.publishThreadBatch.mock.calls[0]?.[0]?.comments?.[0]?.body ?? "";
    expect(commentBody).toContain("Leaked key");
    expect(commentBody).toContain("[redacted]");
    expect(commentBody).not.toContain("sk-");
  });

  it("posts a reconciled reopen with its marker link and related threads", async () => {
    const id = legacyFindingId("reopened-thread");
    const reopens = legacyFindingId("fixed-thread");
    const related = "https://github.com/o/r/pull/1#discussion_r7";
    const result = await publishFindingBatch(
      [finding],
      ...batchContext(createFindingLedger(), undefined, {
        reconciled: reconciledAs(finding, {
          kind: "post_thread",
          id,
          reopens,
          relatedLinks: [related],
        }),
      }),
    );

    expect(result.kind).toBe("published");
    if (result.kind !== "published") return;
    const commentBody = harness.publishThreadBatch.mock.calls[0]?.[0]?.comments?.[0]?.body ?? "";
    expect(commentBody).toContain(`id=${id}`);
    expect(commentBody).toContain(`reopens=${reopens}`);
    expect(commentBody).toContain(`[thread](${related})`);
    expect(result.delta.accepted).toEqual([
      expect.objectContaining({ kind: "posted", findingId: id, reopens }),
    ]);
  });

  it("downgrades unresolved anchors to summary-only without a GitHub review", async () => {
    const unresolved = findingAt(99);
    const result = await publishFindingBatch(
      [unresolved],
      ...batchContext(createFindingLedger(), undefined, {
        cachedDiffIndex: cachedDiffForLines("src/a.ts", [10]),
        seedFindings: [unresolved],
      }),
    );

    expect(result.kind).toBe("empty");
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
    if (result.kind !== "empty") return;
    expect(result.delta.accepted).toEqual([
      expect.objectContaining({
        kind: "summary_only",
        reason: "anchor",
      }),
    ]);
  });

  it("classifies cap downgrades separately from unresolved anchors", async () => {
    const anchoredKeep = findingAt(10);
    const anchoredCapped = { ...findingAt(20), severity: "P2" as const };
    const unresolved = {
      ...findingAt(99),
      title: "Unresolved",
      detail: "No commentable line.",
    };
    const findings = [anchoredKeep, anchoredCapped, unresolved];
    const result = await publishFindingBatch(
      findings,
      ...batchContext(createFindingLedger(), undefined, {
        cfg: makeTestConfig({ review: { maxInlineComments: 1 } }),
        cachedDiffIndex: cachedDiffForLines("src/a.ts", [10, 20]),
        seedFindings: findings,
      }),
    );

    expect(result.kind).toBe("published");
    if (result.kind !== "published") return;
    expect(result.delta.postedInlineCount).toBe(1);
    expect(
      result.delta.accepted.filter(
        (placement) => placement.kind === "summary_only" && placement.reason === "cap",
      ),
    ).toEqual([
      expect.objectContaining({
        kind: "summary_only",
        reason: "cap",
        placement: expect.objectContaining({ finding: anchoredCapped }),
      }),
    ]);
    expect(
      result.delta.accepted.filter(
        (placement) => placement.kind === "summary_only" && placement.reason === "anchor",
      ),
    ).toEqual([
      expect.objectContaining({
        kind: "summary_only",
        reason: "anchor",
        placement: expect.objectContaining({ finding: unresolved }),
      }),
    ]);
  });

  it("retries the inline batch after dropping an unresolved GitHub anchor", async () => {
    const first = findingAt(10);
    const second = findingAt(20);
    let calls = 0;
    harness.publishThreadBatch.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("Line could not be resolved"), {
          response: { data: { errors: [{ path: "src/a.ts", line: 20 }] } },
        });
      }
      return {
        reviewId: 7,
        reviewUrl: "https://github.com/o/r/pull/1#pullrequestreview-7",
      };
    });

    const result = await publishFindingBatch(
      [first, second],
      ...batchContext(createFindingLedger(), undefined, {
        cachedDiffIndex: cachedDiffForLines("src/a.ts", [10, 20]),
        seedFindings: [first, second],
      }),
    );

    expect(result.kind).toBe("published");
    expect(harness.publishThreadBatch).toHaveBeenCalledTimes(2);
    if (result.kind !== "published") return;
    expect(result.delta.postedInlineCount).toBe(1);
    expect(result.delta.accepted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "posted",
          placement: expect.objectContaining({ finding: first }),
        }),
        expect.objectContaining({
          kind: "summary_only",
          reason: "anchor",
          placement: expect.objectContaining({ finding: second }),
        }),
      ]),
    );
  });

  it("keeps the valid finding when GitHub rejects only the other path", async () => {
    const usable = findingAt(10);
    const rejected = { ...findingAt(20), file: "src/b.ts" };
    let calls = 0;
    harness.publishThreadBatch.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("Path could not be resolved"), {
          status: 422,
          response: {
            status: 422,
            data: {
              errors: [
                {
                  resource: "PullRequestReview",
                  code: "custom",
                  message: "Path could not be resolved",
                  path: "src/b.ts",
                },
              ],
            },
          },
        });
      }
      return {
        reviewId: 8,
        reviewUrl: "https://github.com/o/r/pull/1#pullrequestreview-8",
      };
    });

    const result = await publishFindingBatch(
      [usable, rejected],
      ...batchContext(createFindingLedger(), undefined, {
        cachedDiffIndex: cachedDiffForFiles([
          { file: "src/a.ts", lines: [10] },
          { file: "src/b.ts", lines: [20] },
        ]),
        seedFindings: [usable, rejected],
      }),
    );

    expect(result.kind).toBe("published");
    expect(harness.publishThreadBatch).toHaveBeenCalledTimes(2);
    if (result.kind !== "published") return;
    expect(result.delta.postedInlineCount).toBe(1);
    expect(result.delta.accepted).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "posted",
          placement: expect.objectContaining({ finding: usable }),
        }),
        expect.objectContaining({
          kind: "summary_only",
          reason: "anchor",
          placement: expect.objectContaining({ finding: rejected }),
        }),
      ]),
    );
  });

  it("applies the remaining global inline cap", async () => {
    const findings = [findingAt(10), findingAt(20), findingAt(30), findingAt(40)];
    const result = await publishFindingBatch(
      findings,
      ...batchContext(createFindingLedger({ postedInlineCount: 2 }), undefined, {
        cfg: makeTestConfig({ review: { maxInlineComments: 3 } }),
        cachedDiffIndex: cachedDiffForLines("src/a.ts", [10, 20, 30, 40]),
        seedFindings: findings,
      }),
    );

    expect(result.kind).toBe("published");
    if (result.kind !== "published") return;
    const reviewParams = harness.publishThreadBatch.mock.calls[0]?.[0];
    expect(reviewParams?.event).toBe("COMMENT");
    expect(reviewParams?.comments).toHaveLength(1);
    expect(result.delta.postedInlineCount).toBe(1);
    expect(result.delta.accepted).toHaveLength(4);
    expect(
      result.delta.accepted.filter(
        (placement) => placement.kind === "summary_only" && placement.reason === "cap",
      ),
    ).toHaveLength(3);
  });

  it("publishes Note + specialist tagline linked to the progress stub", async () => {
    const result = await publishFindingBatch(
      [finding],
      ...batchContext(createFindingLedger(), undefined, { source: "security" }),
    );

    expect(result.kind).toBe("published");
    const reviewParams = harness.publishThreadBatch.mock.calls[0]?.[0];
    expect(reviewParams?.body).toContain(
      `Track this run on the [progress stub](${PROGRESS_COMMENT_URL}) in the PR conversation.`,
    );
    expect(reviewParams?.body).toContain("Here's what the security found.");
    expect(reviewParams?.body).not.toContain(REVIEW_POINTER_BODY);
    expect(reviewParams?.body).not.toContain("Fix all findings (agent prompt)");
  });

  it("fails clearly when the progress comment URL is missing", async () => {
    await expect(
      publishFindingBatch(
        [finding],
        ...batchContext(createFindingLedger(), undefined, {
          resolveProgressCommentUrl: async () => undefined,
        }),
      ),
    ).rejects.toThrow(/progress comment/i);
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
  });

  it("resolves the progress comment URL when the batch is published", async () => {
    const resolveProgressCommentUrl = vi.fn(async () => PROGRESS_COMMENT_URL);

    const result = await publishFindingBatch(
      [finding],
      ...batchContext(createFindingLedger(), undefined, { resolveProgressCommentUrl }),
    );

    expect(result.kind).toBe("published");
    expect(resolveProgressCommentUrl).toHaveBeenCalledOnce();
  });

  it("stops before the GitHub write when the run was superseded", async () => {
    const result = await publishFindingBatch(
      [finding],
      ...batchContext(createFindingLedger(), undefined, {
        shouldAbortPublish: async () => true,
      }),
    );

    expect(result).toEqual({ kind: "stopped", reason: "superseded" });
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
  });

  it("propagates abort-check failures so the durable job can retry", async () => {
    const abortCheckError = new Error("temporary head lookup failure");

    await expect(
      publishFindingBatch(
        [finding],
        ...batchContext(createFindingLedger(), undefined, {
          shouldAbortPublish: async () => {
            throw abortCheckError;
          },
        }),
      ),
    ).rejects.toBe(abortCheckError);
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
  });

  it("reports a stale head when the publish gate records one", async () => {
    const result = await publishFindingBatch(
      [finding],
      ...batchContext(createFindingLedger(), undefined, {
        shouldAbortPublish: async () => true,
        publishAbortState: { staleHead: true },
      }),
    );

    expect(result).toEqual({ kind: "stopped", reason: "stale_head" });
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
  });

  it("propagates arbitrary GitHub publish failures", async () => {
    harness.publishThreadBatch.mockRejectedValueOnce(new Error("GitHub unavailable"));
    const recordPublishStep = vi.fn(async () => undefined);

    await expect(
      publishFindingBatch([finding], ...batchContext(createFindingLedger(), recordPublishStep)),
    ).rejects.toThrow("GitHub unavailable");
    expect(recordPublishStep).not.toHaveBeenCalled();
  });

  it("downgrades later calls to summary-only after the thread budget", async () => {
    const result = await publishFindingBatch(
      [finding],
      ...batchContext(
        createFindingLedger({
          threadCallCount: 1,
        }),
        undefined,
        { cfg: makeTestConfig({ review: { maxThreadPublishCalls: 1 } }) },
      ),
    );

    expect(result.kind).toBe("budget_exhausted");
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
    if (result.kind !== "budget_exhausted") return;
    expect(result.delta.threadBudgetExhausted).toBe(true);
    expect(result.delta.accepted).toEqual([
      expect.objectContaining({ kind: "summary_only", reason: "budget" }),
    ]);
  });

  it("allows the eighth thread call and downgrades the ninth without losing findings", async () => {
    const ledgerBeforeEighth = createFindingLedger({ threadCallCount: 7 });
    const eighth = await publishFindingBatch(
      [findingAt(10)],
      ...batchContext(ledgerBeforeEighth, undefined, {
        cachedDiffIndex: cachedDiffForLines("src/a.ts", [10, 20]),
        seedFindings: [findingAt(10)],
      }),
    );

    expect(eighth.kind).toBe("published");
    if (eighth.kind !== "published") return;
    expect(ledgerBeforeEighth.threadCallCount).toBe(7);
    const ledgerAfterEighth = applyFindingLedgerDelta(ledgerBeforeEighth, eighth.delta);
    const ninthFinding = findingAt(20);
    const ninth = await publishFindingBatch(
      [ninthFinding],
      ...batchContext(ledgerAfterEighth, undefined, {
        cachedDiffIndex: cachedDiffForLines("src/a.ts", [10, 20]),
        seedFindings: [ninthFinding],
      }),
    );

    expect(ledgerAfterEighth.threadCallCount).toBe(8);
    expect(ninth.kind).toBe("budget_exhausted");
    expect(harness.publishThreadBatch).toHaveBeenCalledTimes(1);
    if (ninth.kind !== "budget_exhausted") return;
    expect(ninth.delta.accepted).toEqual([
      expect.objectContaining({
        kind: "summary_only",
        reason: "budget",
        placement: expect.objectContaining({ finding: ninthFinding }),
      }),
    ]);
  });

  it("derives the batch id from minted finding ids and records the reconciled operation intent", async () => {
    const pool = stubPool;
    const recordPublishStep = vi.fn(async () => undefined);
    const [session, input] = batchContext(createFindingLedger(), recordPublishStep, {
      operationIntent: { client: pool, workItemId: "wi-1", resourceKey: "o/r#1" },
    });
    recordLineTenRead(input);

    const first = await publishFindingBatch([finding], session, input);
    expect(first.kind).toBe("published");
    const [findingId] = postedFindingIds(first);
    expect(findingId).toMatch(/^f_[0-9A-HJKMNP-TV-Z]{26}$/);
    if (!findingId) throw new Error("expected minted findingId");
    const expectedBatchId = deterministicInlineBatchId({
      workItemId: "wi-1",
      headSha: "abc1234",
      findingIds: postedFindingIds(first),
    });
    const expectedKey = reviewInlineBatchOperationKey(expectedBatchId);
    expect(recordPublishStep).toHaveBeenCalledWith(
      "inline_review",
      expect.objectContaining({
        meta: expect.objectContaining({ batchId: expectedBatchId }),
      }),
    );
    const body = harness.publishThreadBatch.mock.calls[0]?.[0]?.comments?.[0]?.body ?? "";
    expect(body.split("\n").at(-1)).toBe(
      renderFindingMarker({ id: findingId, lens: "correctness", severity: "P1" }),
    );
    expect(
      (await publishStoreState.store.getOperationIntent(pool, "wi-1", expectedKey))?.status,
    ).toBe("reconciled");
  });

  it("reuses finding ids and the operation key when a retry has no journaled decision", async () => {
    const attempt = () =>
      publishFindingBatch(
        [finding],
        ...batchContext(
          createFindingLedger(),
          vi.fn(async () => undefined),
          {
            operationIntent: { client: stubPool, workItemId: "wi-1", resourceKey: "o/r#1" },
          },
        ),
      );

    const first = await attempt();
    expect(first.kind).toBe("published");
    harness.publishThreadBatch.mockClear();
    const second = await attempt();

    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
    expect(postedFindingIds(second)).toEqual(postedFindingIds(first));
  });

  it("does not emit a key-only marker without a work-item instance", async () => {
    const result = await publishFindingBatch(
      [finding],
      ...batchContext(
        createFindingLedger(),
        vi.fn(async () => undefined),
        {
          workItemId: undefined,
          recordPublishStep: undefined,
        },
      ),
    );

    expect(result.kind).toBe("published");
    expect(harness.publishThreadBatch.mock.calls[0]?.[0]?.body).not.toContain(
      "pr-agent:operation-intent",
    );
  });

  it("reconciles an accepted review after a missing response without creating a second review", async () => {
    const pool = stubPool;
    const recordPublishStep = vi.fn(async () => undefined);
    const remoteReview = {
      reviewId: 77,
      reviewUrl: "https://github.com/o/r/pull/1#pullrequestreview-77",
    };
    let recoveryCalls = 0;
    let lostReview: ThreadBatchReview | undefined;
    harness.publishThreadBatch.mockImplementation(async (review) => {
      lostReview = review;
      throw Object.assign(new Error("response lost after GitHub accepted review"), {
        status: 503,
      });
    });
    vi.spyOn(harness.surface, "listPullRequestReviews").mockImplementation(async () => {
      recoveryCalls += 1;
      return recoveryCalls === 1 || lostReview == null
        ? []
        : [
            {
              id: remoteReview.reviewId,
              userId: null,
              authorLogin: "pr-agent[bot]",
              body: lostReview.body,
              commitId: lostReview.commitId ?? null,
              htmlUrl: remoteReview.reviewUrl,
              state: "COMMENTED",
            },
          ];
    });
    harness.listReviewComments.mockImplementation(async () => ({
      comments: (lostReview?.comments ?? []).map((comment, index) => ({
        id: 770 + index,
        inReplyToId: null,
        pullRequestReviewId: remoteReview.reviewId,
        userId: 999,
        authorType: "Bot",
        authorLogin: "pr-agent[bot]",
        body: comment.body,
        path: comment.path,
        line: comment.line,
        originalLine: comment.line,
        htmlUrl: `https://github.com/o/r/pull/1#discussion_r${770 + index}`,
      })),
      truncated: false,
    }));
    const [session, input] = batchContext(createFindingLedger(), recordPublishStep, {
      operationIntent: { client: pool, workItemId: "wi-review-unknown", resourceKey: "o/r#1" },
      workItemId: "wi-review-unknown",
      botUserId: 999,
    });
    recordLineTenRead(input);

    await expect(publishFindingBatch([finding], session, input)).rejects.toMatchObject({
      code: "operation_intent.mutation_outcome_unknown",
    });

    const recovered = await publishFindingBatch([finding], session, input);

    expect(recovered.kind).toBe("published");
    expect(harness.publishThreadBatch).toHaveBeenCalledOnce();
    expect(recoveryCalls).toBe(2);
    const recoveredIds = postedFindingIds(recovered);
    expect(recoveredIds).toHaveLength(1);
    expect(lostReview?.comments?.[0]?.body).toContain(`id=${recoveredIds[0]} `);
    const expectedBatchId = deterministicInlineBatchId({
      workItemId: "wi-review-unknown",
      headSha: "abc1234",
      findingIds: recoveredIds,
    });
    expect(
      (
        await publishStoreState.store.getOperationIntent(
          pool,
          "wi-review-unknown",
          reviewInlineBatchOperationKey(expectedBatchId),
        )
      )?.status,
    ).toBe("reconciled");
    expect(recordPublishStep).toHaveBeenCalledWith(
      "inline_review",
      expect.objectContaining({ githubId: 77 }),
    );
  });

  it("refuses marker-less recovery evidence as an unknown outcome", async () => {
    const pool = stubPool;
    let lostReview: ThreadBatchReview | undefined;
    harness.publishThreadBatch.mockImplementation(async (review) => {
      lostReview = review;
      throw Object.assign(new Error("response lost after GitHub accepted review"), {
        status: 503,
      });
    });
    vi.spyOn(harness.surface, "listPullRequestReviews").mockImplementation(async () =>
      lostReview == null
        ? []
        : [
            {
              id: 78,
              userId: null,
              authorLogin: "pr-agent[bot]",
              body: lostReview.body,
              commitId: lostReview.commitId ?? null,
              htmlUrl: "https://github.com/o/r/pull/1#pullrequestreview-78",
              state: "COMMENTED",
            },
          ],
    );
    harness.listReviewComments.mockImplementation(async () => ({
      comments: (lostReview?.comments ?? []).map((comment) => ({
        id: 780,
        inReplyToId: null,
        pullRequestReviewId: 78,
        userId: null,
        authorLogin: "pr-agent[bot]",
        body: comment.body.split("\n").slice(0, -1).join("\n"),
        path: comment.path,
        line: comment.line,
        originalLine: comment.line,
        htmlUrl: "https://github.com/o/r/pull/1#discussion_r780",
      })),
      truncated: false,
    }));
    const [session, input] = batchContext(createFindingLedger(), undefined, {
      operationIntent: { client: pool, workItemId: "wi-review-markerless", resourceKey: "o/r#1" },
      workItemId: "wi-review-markerless",
    });
    recordLineTenRead(input);

    await expect(publishFindingBatch([finding], session, input)).rejects.toMatchObject({
      code: "operation_intent.mutation_outcome_unknown",
    });
    expect(harness.publishThreadBatch).toHaveBeenCalledOnce();
  });

  it("retries a review when the provider proves rejection before acceptance", async () => {
    const pool = stubPool;
    const accepted = {
      reviewId: 78,
      reviewUrl: "https://github.com/o/r/pull/1#pullrequestreview-78",
    };
    harness.publishThreadBatch
      .mockRejectedValueOnce(
        Object.assign(new Error("provider rejected before accepting"), {
          status: 503,
          accepted: false,
        }),
      )
      .mockResolvedValueOnce(accepted);

    await expect(
      publishFindingBatch(
        [finding],
        ...batchContext(createFindingLedger(), undefined, {
          operationIntent: { client: pool, workItemId: "wi-review-retry", resourceKey: "o/r#1" },
          workItemId: "wi-review-retry",
        }),
      ),
    ).rejects.toMatchObject({ code: "operation_intent.mutation_failed" });

    const retried = await publishFindingBatch(
      [finding],
      ...batchContext(createFindingLedger(), undefined, {
        operationIntent: { client: pool, workItemId: "wi-review-retry", resourceKey: "o/r#1" },
        workItemId: "wi-review-retry",
      }),
    );

    expect(retried.kind).toBe("published");
    expect(harness.publishThreadBatch).toHaveBeenCalledTimes(2);
  });

  it("does not remutate after crash between GitHub accept and reconcile", async () => {
    const pool = stubPool;
    vi.spyOn(publishStoreState.store, "reconcileOperationIntent").mockRejectedValueOnce(
      new Error("crash before reconcile"),
    );
    const [session, input] = batchContext(
      createFindingLedger(),
      vi.fn(async () => undefined),
      {
        workItemId: "wi-crash",
        operationIntent: { client: pool, workItemId: "wi-crash", resourceKey: "o/r#1" },
      },
    );
    recordLineTenRead(input);

    await expect(publishFindingBatch([finding], session, input)).rejects.toThrow(
      "crash before reconcile",
    );

    expect(harness.publishThreadBatch).toHaveBeenCalledTimes(1);

    harness.publishThreadBatch.mockClear();
    const recovered = await publishFindingBatch([finding], session, input);

    expect(recovered.kind).toBe("published");
    const savedIds = postedFindingIds(recovered);
    expect(savedIds).toHaveLength(1);
    const operationKey = reviewInlineBatchOperationKey(
      deterministicInlineBatchId({
        workItemId: "wi-crash",
        headSha: "abc1234",
        findingIds: savedIds,
      }),
    );
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
    expect(
      (await publishStoreState.store.getOperationIntent(pool, "wi-crash", operationKey))?.status,
    ).toBe("reconciled");
  });

  it("planFindingBatch plans inline batches without mutating GitHub and reconciles ledger after Project", async () => {
    const [session, input] = batchContext(
      createFindingLedger(),
      vi.fn(async () => undefined),
      {
        workItemId: "wi-plan-1",
      },
    );
    const planned = await planFindingBatch([finding], session, input);
    expect(planned.kind).toBe("planned");
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
    if (planned.kind !== "planned") return;
    expect(planned.batch.placements).toHaveLength(1);
    expect(planned.delta.accepted).toEqual([
      expect.objectContaining({ kind: "posted", reviewId: 0 }),
    ]);

    const published = await publishPlannedInlineBatch(planned.batch, session);
    expect(published.kind).toBe("published");
    expect(harness.publishThreadBatch).toHaveBeenCalledTimes(1);
    if (published.kind !== "published") return;

    const plannedLedger = applyFindingLedgerDelta(createFindingLedger(), planned.delta);
    const reconciled = reconcileLedgerAfterPlannedBatches(plannedLedger, [published]);
    expect(reconciled.accepted).toEqual([
      expect.objectContaining({ kind: "posted", reviewId: published.reviewId }),
    ]);
    expect(reconciled.postedInlineCount).toBe(1);
  });

  it("reconcileLedgerAfterPlannedBatches downgrades anchor-dropped placements and preserves posted placements", () => {
    const droppedId = legacyFindingId("anchor-drop-x");
    const keptId = legacyFindingId("anchor-kept-y");
    const droppedLedger = createFindingLedger({
      accepted: [
        {
          kind: "posted",
          source: "correctness",
          placement: { finding, inlineLine: 10, inlinePosted: true },
          findingId: droppedId,
          reviewId: 0,
        },
      ],
      postedInlineCount: 1,
    });
    const downgraded = reconcileLedgerAfterPlannedBatches(droppedLedger, [
      {
        kind: "published",
        reviewId: 7,
        postedFindingIds: new Set(),
        anchorDroppedFindingIds: new Set([droppedId]),
        inlineLineByFindingId: new Map(),
        inlineCommentUrlByFindingId: new Map(),
      },
    ]);
    expect(downgraded.accepted).toEqual([
      expect.objectContaining({
        kind: "summary_only",
        reason: "anchor",
        findingId: droppedId,
        placement: {
          finding,
          inlineLine: null,
          inlinePosted: false,
        },
      }),
    ]);
    expect(downgraded.postedInlineCount).toBe(0);

    const keptLedger = createFindingLedger({
      accepted: [
        {
          kind: "posted",
          source: "correctness",
          placement: { finding, inlineLine: 10, inlinePosted: true },
          findingId: keptId,
          reviewId: 0,
        },
      ],
      postedInlineCount: 1,
    });
    const kept = reconcileLedgerAfterPlannedBatches(keptLedger, [
      {
        kind: "published",
        reviewId: 7,
        postedFindingIds: new Set([keptId]),
        anchorDroppedFindingIds: new Set(),
        inlineLineByFindingId: new Map([[keptId, 10]]),
        inlineCommentUrlByFindingId: new Map(),
      },
    ]);
    expect(kept.accepted).toEqual([
      expect.objectContaining({
        kind: "posted",
        reviewId: 7,
        findingId: keptId,
      }),
    ]);
    expect(kept.postedInlineCount).toBe(1);
  });

  it("planFindingBatch returns budget_exhausted after reaching maxThreadPublishCalls", async () => {
    const [session, input] = batchContext(
      createFindingLedger({ threadCallCount: 1 }),
      vi.fn(async () => undefined),
      {
        cfg: makeTestConfig({ review: { maxThreadPublishCalls: 1 } }),
        workItemId: "wi-plan-budget",
      },
    );
    const exhausted = await planFindingBatch([finding], session, input);
    expect(exhausted.kind).toBe("budget_exhausted");
    expect(exhausted.delta.threadBudgetExhausted).toBe(true);
    expect(exhausted.delta.accepted).toEqual([
      expect.objectContaining({
        kind: "summary_only",
        reason: "budget",
      }),
    ]);
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();

    const [freshSession, freshInput] = batchContext(
      createFindingLedger(),
      vi.fn(async () => undefined),
      {
        cfg: makeTestConfig({ review: { maxThreadPublishCalls: 1 } }),
        workItemId: "wi-plan-budget-2",
      },
    );
    const first = await planFindingBatch([finding], freshSession, freshInput);
    expect(first.kind).toBe("planned");
    const afterFirst = applyFindingLedgerDelta(createFindingLedger(), first.delta);
    expect(afterFirst.threadCallCount).toBe(1);

    const secondFinding: ReviewFinding = {
      ...finding,
      startLine: 11,
      endLine: 11,
      title: "Second",
    };
    const [secondSession, secondInput] = batchContext(
      afterFirst,
      vi.fn(async () => undefined),
      {
        cfg: makeTestConfig({ review: { maxThreadPublishCalls: 1 } }),
        workItemId: "wi-plan-budget-2",
        seedFindings: [secondFinding],
        cachedDiffIndex: cachedDiffForLines("src/a.ts", [10, 11]),
      },
    );
    const second = await planFindingBatch([secondFinding], secondSession, secondInput);
    expect(second.kind).toBe("budget_exhausted");
    expect(second.delta.threadBudgetExhausted).toBe(true);
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
  });

  it("publishPlannedInlineBatch recovers after crash between GitHub accept and reconcile without remutating", async () => {
    const pool = stubPool;
    const [session, input] = batchContext(
      createFindingLedger(),
      vi.fn(async () => undefined),
      {
        workItemId: "wi-plan-crash",
        operationIntent: { client: pool, workItemId: "wi-plan-crash", resourceKey: "o/r#1" },
      },
    );
    recordLineTenRead(input);
    const planned = await planFindingBatch([finding], session, input);
    expect(planned.kind).toBe("planned");
    if (planned.kind !== "planned") return;

    const plannedFindingId = planned.batch.placements[0]?.findingId;
    if (!plannedFindingId) throw new Error("expected planned finding id");

    vi.spyOn(publishStoreState.store, "reconcileOperationIntent").mockRejectedValueOnce(
      new Error("crash before planned batch reconcile"),
    );

    await expect(publishPlannedInlineBatch(planned.batch, session)).rejects.toThrow(
      "crash before planned batch reconcile",
    );
    expect(harness.publishThreadBatch).toHaveBeenCalledTimes(1);

    harness.publishThreadBatch.mockClear();
    const recovered = await publishPlannedInlineBatch(planned.batch, session);
    expect(recovered.kind).toBe("published");
    if (recovered.kind !== "published") return;
    expect(recovered.reviewId).toBe(1);
    expect(recovered.postedFindingIds.has(plannedFindingId)).toBe(true);
    expect(harness.publishThreadBatch).not.toHaveBeenCalled();
  });

  it("planFindingBatch keeps boundPolicyPaths and renders bound policy footers during publishPlannedInlineBatch", async () => {
    const judge = vi.fn(async (pairs: readonly BoundPolicyJudgePair[]) =>
      pairs.map((pair) => pair.id),
    );
    const [session, input] = batchContext(
      createFindingLedger(),
      vi.fn(async () => undefined),
      {
        workItemId: "wi-plan-policy",
        boundPolicyJudge: judge,
        repoPolicy: {
          kind: "ok",
          policy: {
            rules: [
              {
                filename: "always.mdc",
                relativePath: ".pr-agent/always.mdc",
                alwaysApply: true,
                globs: [],
                body: "Always apply.",
              },
            ],
          },
        },
      },
    );
    const planned = await planFindingBatch([finding], session, input);
    expect(planned.kind).toBe("planned");
    if (planned.kind !== "planned") return;
    expect(planned.batch.placements[0]?.boundPolicyPaths).toContain(".pr-agent/always.mdc");

    const published = await publishPlannedInlineBatch(planned.batch, session);
    expect(published.kind).toBe("published");
    const publishedBody = harness.publishThreadBatch.mock.calls[0]?.[0]?.comments?.[0]?.body ?? "";
    expect(publishedBody).toContain("<sub>Bound · .pr-agent/always.mdc</sub>");
  });
});
