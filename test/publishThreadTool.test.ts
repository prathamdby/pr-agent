import { Pool } from "pg";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const decisionRows = vi.hoisted(() => {
  const rows: Array<{ detail?: { severityRaised?: number; severityLowered?: number } }> = [];
  return { rows };
});

vi.mock("../src/agentWork/agentEventsRepository.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agentWork/agentEventsRepository.ts")>();
  return {
    ...actual,
    safeAppendAgentEvents: (
      _client: unknown,
      cfg: { agentEvents: { enabled: boolean } },
      rows: Array<{ detail?: { severityRaised?: number; severityLowered?: number } }>,
    ) => {
      if (!cfg.agentEvents.enabled) return;
      decisionRows.rows.push(...rows);
    },
  };
});
import { createAsyncMutex } from "../src/util/asyncMutex.ts";
import { candidateFindingId } from "../src/review/orchestrator/orchestratorTools.ts";
import { loadCitedExcerpts } from "../src/review/orchestrator/orchestratorTools.ts";
import { createEvidenceLedger, recordDeliveredFileRead } from "../src/review/evidenceLedger.ts";

import type { OperationIntentContext } from "../src/agentWork/publishOnce.ts";
import type { SpecialistReport } from "../src/review/orchestrator/orchestratorTypes.ts";
import { NO_CANDIDATE_TEST_GAP } from "../src/review/orchestrator/orchestratorTypes.ts";
import {
  createFindingLedger,
  type SpecialistId,
} from "../src/review/orchestrator/orchestratorTypes.ts";
import {
  createOrchestratorPhaseRef,
  WRONG_PHASE_TOOL_CODE,
} from "../src/review/orchestrator/orchestratorTypes.ts";
import { buildPublishThreadTool } from "../src/review/orchestrator/orchestratorTools.ts";
import { createReviewPublishSession } from "../src/review/publish/reviewPublish.ts";
import type { ReviewFinding } from "../src/review/reviewSchema.ts";
import { makeTestConfig } from "./helpers/config.ts";
import {
  cachedDiffForFiles,
  cachedDiffForLines,
  completeFindingInventory,
} from "./helpers/reviewPublishTestHelpers.ts";
import type { CachedPrDiffIndex } from "../src/prWorkspace/reviewDiffIndex.ts";
import {
  derivedFindingId,
  type FindingInventory,
  type InventoryFinding,
} from "../src/review/findingMarker.ts";
import { createFakePrSurface } from "./helpers/fakePrSurface.ts";
import type { PrSurface } from "../src/github/prSurface.ts";
const emptyInventory = completeFindingInventory();
const eventPool = new Pool();

let nextReviewId = 100;

function finding(line: number): ReviewFinding {
  return {
    severity: "P1",
    severityRationale: "The trigger is reachable in the changed branch.",
    file: "src/a.ts",
    startLine: line,
    endLine: line,
    title: `Bug at line ${line}`,
    detail: `The changed path at line ${line} returns the wrong value.`,
    fixPrompt: `Correct the path at line ${line}.`,
  };
}

function acceptedDispositions(source: SpecialistId, findings: readonly ReviewFinding[]) {
  const byId = new Map<string, { candidateId: string; verdict: "accepted"; reason: "confirmed" }>();
  for (const row of findings) {
    const candidateId = candidateFindingId({
      specialist: source,
      file: row.file,
      startLine: row.startLine,
      endLine: row.endLine,
      title: row.title,
    });
    byId.set(candidateId, { candidateId, verdict: "accepted", reason: "confirmed" });
  }
  return [...byId.values()];
}

function remember(
  tool: {
    setReport: (report: SpecialistReport) => void;
  },
  findings: readonly ReviewFinding[],
) {
  tool.setReport({
    status: findings.length === 0 ? "no_findings" : "findings",
    findings: findings.map((row) => ({
      suggestedSeverity: row.severity,
      file: row.file,
      startLine: row.startLine,
      endLine: row.endLine,
      title: row.title,
      detail: row.detail,
      fixPrompt: row.fixPrompt,
    })),
  });
}

function judged(source: SpecialistId, findings: ReviewFinding | readonly ReviewFinding[]) {
  const rows = Array.isArray(findings) ? findings : [findings];
  return { findings, dispositions: acceptedDispositions(source, rows) };
}

function threadSession(
  surface: PrSurface,
  shouldAbortPublish?: () => Promise<boolean>,
  cfg = makeTestConfig(),
  extras?: {
    readonly operationIntent?: OperationIntentContext;
    readonly cachedDiffIndex?: CachedPrDiffIndex;
  },
) {
  return createReviewPublishSession({
    operationIntent: extras?.operationIntent,
    cfg,
    ctx: {
      owner: "o",
      repo: "r",
      prNumber: 1,
      headSha: "abc1234",
      hasDescriptionReviewMap: false,
    },
    workItemId: "wi-1",
    resolveProgressCommentUrl: async () => "https://github.com/o/r/pull/1#issuecomment-99",
    prSurface: surface,
    findingInventory: emptyInventory,
    cachedDiffIndex: extras?.cachedDiffIndex ?? cachedDiffForLines("src/a.ts", [10, 20]),
    recordPublishStep: vi.fn(async () => undefined),
    shouldAbortPublish,
    agentEvents: {
      pool: eventPool,
      workItemId: "wi-1",
      installationId: 1,
      owner: "o",
      repo: "r",
      prNumber: 1,
    },
  });
}

function buildTool(
  shouldAbortPublish?: () => Promise<boolean>,
  publishImpl?: PrSurface["publishThreadBatch"],
  cfg?: ReturnType<typeof makeTestConfig>,
  inventory: FindingInventory = emptyInventory,
) {
  const { surface } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
  const publishThreadBatch = vi.spyOn(surface, "publishThreadBatch").mockImplementation(
    publishImpl ??
      (async () => {
        nextReviewId += 1;
        return { reviewId: nextReviewId, reviewUrl: `https://example.com/reviews/${nextReviewId}` };
      }),
  );
  const tool = buildPublishThreadTool({
    phaseRef: createOrchestratorPhaseRef("judgment"),
    session: threadSession(surface, shouldAbortPublish, cfg),
    inventory,
    initialLedger: createFindingLedger(),
  });
  return { tool, publishThreadBatch };
}

describe("buildPublishThreadTool", () => {
  afterAll(async () => {
    await eventPool.end();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    nextReviewId = 100;
    decisionRows.rows.length = 0;
  });

  it("asks one overlap round against earlier accepted findings, then publishes the answered batch", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    remember(tool, [finding(10)]);

    const first = await tool.executor(judged("correctness", [finding(10)]));
    expect(first.kind).toBe("published");
    const [accepted] = tool.getLedger().accepted;
    if (accepted == null) throw new Error("expected an accepted finding");
    tool.setSource("security");
    remember(tool, [finding(10), finding(20)]);

    const asked = await tool.executor(judged("security", [finding(10), finding(20)])).then(
      () => null,
      (error: unknown) => error,
    );
    expect(asked).toMatchObject({ code: "review.publish_thread_overlap_unanswered" });
    const askedMessage = asked instanceof Error ? asked.message : "";
    expect(askedMessage.split(accepted.findingId)).toHaveLength(3);
    expect(publishThreadBatch).toHaveBeenCalledTimes(1);
    expect(tool.getLedger().threadCallCount).toBe(1);

    const answered = [
      { ...finding(10), relation: { kind: "continues" as const, findingId: accepted.findingId } },
      {
        ...finding(20),
        relation: {
          kind: "distinct_from" as const,
          findingIds: [accepted.findingId],
          reason: "Different return path.",
        },
      },
    ];
    remember(tool, answered);
    const second = await tool.executor(judged("security", answered));

    expect(tool.piTool.name).toBe("publish_thread");
    expect(second.kind).toBe("published");
    expect(publishThreadBatch).toHaveBeenCalledTimes(2);
    expect(publishThreadBatch.mock.calls[1]?.[0].comments).toHaveLength(1);
    expect(tool.getLedger().accepted.map((placement) => placement.source)).toEqual([
      "correctness",
      "security",
    ]);
    expect(tool.getLedger().reaffirmed).toEqual([
      expect.objectContaining({ id: accepted.findingId, source: "security", heldBy: "run" }),
    ]);
    expect(tool.getLedger().postedInlineCount).toBe(2);
    expect(tool.getLedger().threadCallCount).toBe(2);
    expect(tool.getPublishedBatchCount()).toBe(2);
  });

  it("lands still-unanswered overlaps summary-only once the round is spent", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    remember(tool, [finding(10)]);
    await tool.executor(judged("correctness", [finding(10)]));
    tool.setSource("security");
    remember(tool, [finding(12)]);

    await expect(tool.executor(judged("security", [finding(12)]))).rejects.toMatchObject({
      code: "review.publish_thread_overlap_unanswered",
    });
    expect(tool.getLastOverlapError()).toContain("overlapQuestions");
    const result = await tool.executor(judged("security", [finding(12)]));

    expect(tool.getLastOverlapError()).toBeNull();
    expect(result.kind).toBe("empty");
    expect(publishThreadBatch).toHaveBeenCalledTimes(1);
    expect(tool.getLedger().accepted.at(-1)).toMatchObject({
      kind: "summary_only",
      source: "security",
      reason: "unanswered_overlap",
    });
  });

  it("publishes cleanly without overlap questions when only stale resolved findings exist in the same file", async () => {
    const staleResolvedId = derivedFindingId(["stale-resolved-1"]);
    const staleFinding: InventoryFinding = {
      id: staleResolvedId,
      source: "thread",
      legacy: false,
      threadId: "thread-stale-1",
      rootCommentId: 101,
      url: "https://github.com/o/r/pull/1#discussion_r101",
      path: "src/a.ts",
      startLine: null,
      line: null,
      positionStale: true,
      state: "resolved",
      resolution: "fixed",
      lens: "correctness",
      severity: "P1",
      title: "Earlier fixed bug",
      createdAt: "2026-01-01T00:00:00Z",
      hasHumanReplies: false,
      commentsComplete: true,
      fileDeleted: false,
    };
    const staleInventory: FindingInventory = {
      completeness: "complete",
      findings: new Map([[staleResolvedId, staleFinding]]),
      sameIdCopies: [],
      canonicalOf: (id) => (id === staleResolvedId ? id : null),
    };
    const { tool, publishThreadBatch } = buildTool(undefined, undefined, undefined, staleInventory);
    tool.setSource("correctness");
    remember(tool, [finding(10)]);

    const result = await tool.executor(judged("correctness", [finding(10)]));

    expect(result.kind).toBe("published");
    expect(publishThreadBatch).toHaveBeenCalledTimes(1);
  });

  it("publishes one thread for repeated findings within one batch", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    const repeated = [
      finding(10),
      { ...finding(10), severity: "P0" as const, startLine: 9, title: "BUG at line 10!" },
      { ...finding(10), detail: "Same location and title, reworded detail." },
    ];
    remember(tool, repeated);

    const result = await tool.executor(judged("correctness", repeated));

    expect(result.kind).toBe("published");
    expect(publishThreadBatch.mock.calls[0]?.[0].comments).toHaveLength(1);
    const accepted = tool.getLedger().accepted;
    expect(accepted).toHaveLength(1);
    expect(accepted[0]?.placement.finding.severity).toBe("P0");
  });

  it("retains budget-exhausted findings as summary-only ledger entries", async () => {
    const { tool } = buildTool(
      undefined,
      undefined,
      makeTestConfig({ review: { maxThreadPublishCalls: 1 } }),
    );
    tool.setSource("security");

    remember(tool, [finding(10)]);
    await tool.executor(judged("security", [finding(10)]));
    remember(tool, [finding(40)]);
    const result = await tool.executor(judged("security", [finding(40)]));

    expect(result.kind).toBe("budget_exhausted");
    expect(tool.getLedger().accepted).toEqual([
      expect.objectContaining({ kind: "posted", source: "security" }),
      expect.objectContaining({
        kind: "summary_only",
        source: "security",
        reason: "budget",
      }),
    ]);
    expect(tool.getLedger().threadBudgetExhausted).toBe(true);
    expect(tool.getPublishedBatchCount()).toBe(1);
  });

  it("repairs a single-object findings payload at the parse seam", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    remember(tool, [finding(10)]);

    const result = await tool.executor(judged("correctness", finding(10)));

    expect(result.kind).toBe("published");
    expect(publishThreadBatch).toHaveBeenCalledTimes(1);
    expect(tool.getLedger().accepted).toHaveLength(1);
  });

  it("rejects malformed calls and calls made before a specialist source is selected", async () => {
    const { tool, publishThreadBatch } = buildTool();

    await expect(tool.executor({ findings: "not-an-array" })).rejects.toMatchObject({
      code: "review.publish_thread_validation_failed",
    });
    await expect(tool.executor(judged("correctness", [finding(10)]))).rejects.toMatchObject({
      code: "review.publish_thread_source_required",
    });
    expect(tool.getLedger()).toEqual(createFindingLedger());
    expect(tool.getPublishedBatchCount()).toBe(0);
    expect(publishThreadBatch).not.toHaveBeenCalled();
  });

  it("rejects wrong-phase calls before publish with a structured shape", async () => {
    const { surface } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    const publishThreadBatch = vi.spyOn(surface, "publishThreadBatch");
    const tool = buildPublishThreadTool({
      phaseRef: createOrchestratorPhaseRef("recon"),
      session: threadSession(surface),
      inventory: emptyInventory,
      initialLedger: createFindingLedger(),
    });

    const result = await tool.executor({});

    expect(result).toEqual({
      kind: "wrong_phase",
      code: WRONG_PHASE_TOOL_CODE,
      phase: "recon",
      allowed: ["submit_specialist_brief"],
      error: expect.stringContaining("publish_thread"),
    });
    expect(tool.getLedger()).toEqual(createFindingLedger());
    expect(publishThreadBatch).not.toHaveBeenCalled();
  });

  it("leaves the ledger unchanged when the publish gate stops the call", async () => {
    const { tool, publishThreadBatch } = buildTool(async () => true);
    tool.setSource("tests");
    remember(tool, [finding(10)]);

    const result = await tool.executor(judged("tests", [finding(10)]));

    expect(result.kind).toBe("stopped");
    expect(tool.getLedger()).toEqual(createFindingLedger());
    expect(publishThreadBatch).not.toHaveBeenCalled();
  });

  it("keeps a judged finding as summary-only when the path cannot be anchored", async () => {
    const { tool, publishThreadBatch } = buildTool(undefined, async () => {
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
                path: "src/a.ts",
              },
            ],
          },
        },
      });
    });
    tool.setSource("quality");
    remember(tool, [finding(10)]);

    const result = await tool.executor(judged("quality", [finding(10)]));

    expect(result.kind).toBe("empty");
    expect(tool.getLedger().accepted).toEqual([
      expect.objectContaining({
        kind: "summary_only",
        reason: "anchor",
        source: "quality",
      }),
    ]);
    expect(tool.getPublishedBatchCount()).toBe(0);
    expect(publishThreadBatch).toHaveBeenCalledTimes(1);
  });

  it("leaves the ledger unchanged when GitHub publish throws", async () => {
    const { tool, publishThreadBatch } = buildTool(undefined, async () => {
      throw new Error("GitHub unavailable");
    });
    tool.setSource("quality");
    remember(tool, [finding(10)]);

    await expect(tool.executor(judged("quality", [finding(10)]))).rejects.toMatchObject({
      code: "review.publish_thread_failed",
    });

    expect(tool.getLedger()).toEqual(createFindingLedger());
    expect(tool.getPublishedBatchCount()).toBe(0);
    expect(publishThreadBatch).toHaveBeenCalledTimes(1);
  });

  it("reuses the same finding ids when a failed publish is called again", async () => {
    let calls = 0;
    const { tool, publishThreadBatch } = buildTool(undefined, async () => {
      calls += 1;
      if (calls === 1) throw new Error("GitHub unavailable");
      return { reviewId: 200, reviewUrl: "https://example.com/reviews/200" };
    });
    tool.setSource("quality");
    remember(tool, [finding(10)]);

    await expect(tool.executor(judged("quality", [finding(10)]))).rejects.toMatchObject({
      code: "review.publish_thread_failed",
    });
    const result = await tool.executor(judged("quality", [finding(10)]));

    expect(result.kind).toBe("published");
    const bodies = publishThreadBatch.mock.calls.map((call) =>
      call[0].comments?.map((comment) => comment.body),
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
  });

  it("publishes the capped judged severity and keeps the rationale off the thread", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("tests");
    tool.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P0",
          file: "src/a.ts",
          startLine: 10,
          endLine: 10,
          title: "Bug at line 10",
          detail: "The changed path at line 10 returns the wrong value.",
          fixPrompt: "Correct the path at line 10.",
        },
      ],
    });

    const published = [
      {
        ...finding(10),
        severity: "P0" as const,
        severityRationale: "RATIONALE_TOKEN_786",
        suggestedSeverity: "SUGGESTED_P0_TOKEN",
      },
    ];
    const result = await tool.executor(judged("tests", published));

    expect(result.kind).toBe("published");
    const stored = tool.getLedger().accepted[0]?.placement.finding;
    expect(stored?.severity).toBe("P2");
    const body = publishThreadBatch.mock.calls[0]?.[0].comments?.[0]?.body ?? "";
    expect(body).toContain("**P2**");
    expect(body).toContain("sev=P2");
    expect(body).not.toContain("RATIONALE_TOKEN_786");
    expect(body).not.toContain("SUGGESTED_P0_TOKEN");
    expect(stored).not.toHaveProperty("suggestedSeverity");
    expect(decisionRows.rows.at(-1)?.detail).toMatchObject({
      severityRaised: 0,
      severityLowered: 1,
    });
  });

  it("caps a judged finding on a test path at P2", async () => {
    const pathTool = buildTool();
    const rows = [{ ...finding(10), severity: "P0" as const, file: "src/widget.test.ts" }];
    pathTool.tool.setSource("correctness");
    remember(pathTool.tool, rows);
    await pathTool.tool.executor(judged("correctness", rows));
    expect(pathTool.tool.getLedger().accepted[0]?.placement.finding.severity).toBe("P2");
  });

  it("rejects a publish_thread call that omits the severity rationale", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    const { severityRationale: _rationale, ...withoutRationale } = finding(10);

    await expect(tool.executor({ findings: [withoutRationale] })).rejects.toMatchObject({
      code: "review.publish_thread_validation_failed",
    });
    expect(tool.getLedger().accepted).toEqual([]);
  });

  it("counts neither a raise nor a downgrade when the report row is split", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    const row = {
      suggestedSeverity: "P2" as const,
      file: "src/a.ts",
      startLine: 10,
      endLine: 10,
      title: "Bug at line 10",
      detail: "The changed path at line 10 returns the wrong value.",
      fixPrompt: "Correct the path at line 10.",
    };
    tool.setReport({
      status: "findings",
      findings: [row, { ...row, detail: "A second report row." }],
    });
    await tool.executor(judged("correctness", [{ ...finding(10), severity: "P0" }]));
    expect(decisionRows.rows.at(-1)?.detail).toMatchObject({
      severityRaised: 0,
      severityLowered: 0,
    });
  });

  it("stores one disposition per candidate and drops a secret note", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    const kept = finding(10);
    const dropped = finding(20);
    tool.setReport({
      status: "findings",
      findings: [kept, dropped].map((row) => ({
        suggestedSeverity: row.severity,
        file: row.file,
        startLine: row.startLine,
        endLine: row.endLine,
        title: row.title,
        detail: row.detail,
        fixPrompt: row.fixPrompt,
      })),
    });
    const keptId = candidateFindingId({ specialist: "correctness", ...kept });
    const droppedId = candidateFindingId({ specialist: "correctness", ...dropped });
    const result = await tool.executor({
      findings: [kept],
      dispositions: [
        { candidateId: keptId, verdict: "accepted", reason: "confirmed", note: "Empty cart." },
        {
          candidateId: droppedId,
          verdict: "rejected",
          reason: "guarded",
          note: "sk_live_abcdefghij",
        },
      ],
    });

    expect(result.kind).toBe("published");
    const minted = tool.getLedger().accepted[0]?.findingId;
    expect(decisionRows.rows.at(-1)?.detail).toMatchObject({
      dispositions: [
        { id: minted, verdict: "accepted", reason: "confirmed", note: "Empty cart." },
        { id: droppedId, verdict: "rejected", reason: "guarded" },
      ],
    });
    expect(JSON.stringify(decisionRows.rows.at(-1)?.detail)).not.toContain("sk_live_");
  });

  it("rejects a coverage gap above its evidence ceiling and keeps a legal raise", async () => {
    const { tool } = buildTool();
    tool.setSource("tests");
    const row = {
      suggestedSeverity: "P2" as const,
      file: "src/a.ts",
      startLine: 10,
      endLine: 10,
      title: "Bug at line 10",
      detail: "The changed path at line 10 returns the wrong value.",
      fixPrompt: "Correct the path at line 10.",
      testsClaim: "coverage_gap" as const,
      testEvidence: {
        searched: ["payment total"],
        read: [] as string[],
        gap: NO_CANDIDATE_TEST_GAP,
      },
    };
    tool.setReport({ status: "findings", findings: [row] });
    await expect(
      tool.executor(judged("tests", [{ ...finding(10), severity: "P0" }])),
    ).rejects.toMatchObject({ code: "review.publish_thread_validation_failed" });
    expect(tool.getLedger().accepted).toEqual([]);

    tool.setReport({
      status: "findings",
      findings: [
        {
          ...row,
          testEvidence: { ...row.testEvidence, criticalPath: "money" as const },
        },
      ],
    });
    const raised = await tool.executor(judged("tests", [{ ...finding(10), severity: "P0" }]));
    expect(raised.kind).toBe("published");
    expect(tool.getLedger().accepted[0]?.placement.finding.severity).toBe("P0");
  });
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = () => {
      settle();
    };
  });
  return { promise, resolve };
}

function acceptOnly(
  source: SpecialistId,
  row: {
    readonly file: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly title: string;
  },
  extra?: {
    readonly severity?: ReviewFinding["severity"];
    readonly severityRationale?: string;
    readonly relation?:
      | { readonly kind: "continues"; readonly findingId: string }
      | {
          readonly kind: "distinct_from";
          readonly findingIds: readonly string[];
          readonly reason: string;
        };
  },
) {
  const candidateId = candidateFindingId({ specialist: source, ...row });
  return {
    candidateId,
    payload: {
      findings: [],
      dispositions: [
        {
          candidateId,
          verdict: "accepted" as const,
          reason: "confirmed" as const,
          ...extra,
        },
      ],
    },
  };
}

describe("dispositions-only publish_thread", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nextReviewId = 100;
    decisionRows.rows.length = 0;
  });

  it("publishes an accepted disposition at the suggested severity with no findings entry", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    const row = finding(10);
    tool.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P2",
          file: row.file,
          startLine: row.startLine,
          endLine: row.endLine,
          title: row.title,
          detail: "Specialist wrote this detail.",
          fixPrompt: row.fixPrompt,
          suggestedCode: "return fixed;",
          confidence: 4,
          category: "bug",
        },
      ],
    });
    const accepted = acceptOnly("correctness", row);

    const result = await tool.executor(accepted.payload);

    expect(tool.piTool.description).toBe(
      "Publish the judged findings for the active specialist as one batch. Give a dispositions array covering every candidate still awaiting judgment. An accepted disposition with no matching findings entry publishes the specialist's finding as written, at its suggested severity unless the disposition sets severity with severityRationale, and with the disposition's relation. Use the findings array only for an accepted candidate whose text you change, each with its relation to existing findings. When a findings entry differs from its awaiting candidate in file, lines, or title, including every part of a compound split, set sourceCandidateId to that awaiting candidateId; several split findings may share one sourceCandidateId. An empty findings array is valid. A batch whose findings sit near existing findings without a matching relation fails once with overlap questions to answer.",
    );
    expect(result.kind).toBe("published");
    expect(tool.getCallCount()).toBe(1);
    const stored = tool.getLedger().accepted[0]?.placement.finding;
    expect(stored).toMatchObject({
      severity: "P2",
      detail: "Specialist wrote this detail.",
      suggestedCode: "return fixed;",
      confidence: 4,
      category: "bug",
    });
    expect(stored).not.toHaveProperty("severityRationale");
    const minted = tool.getLedger().accepted[0]?.findingId;
    expect(minted).toBeTruthy();
    expect(minted).not.toBe(accepted.candidateId);
    expect(decisionRows.rows.at(-1)?.detail).toMatchObject({
      dispositions: [{ id: minted, verdict: "accepted", reason: "confirmed" }],
    });
    expect(publishThreadBatch.mock.calls[0]?.[0].comments?.[0]?.body).toContain("**P2**");
  });

  it("overrides suggested severity when the disposition sets severity and severityRationale", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    const row = finding(10);
    tool.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P2",
          file: row.file,
          startLine: row.startLine,
          endLine: row.endLine,
          title: row.title,
          detail: row.detail,
          fixPrompt: row.fixPrompt,
        },
      ],
    });

    const result = await tool.executor(
      acceptOnly("correctness", row, {
        severity: "P1",
        severityRationale: "The trigger is reachable on the changed branch.",
      }).payload,
    );

    expect(result.kind).toBe("published");
    expect(tool.getLedger().accepted[0]?.placement.finding).toMatchObject({
      severity: "P1",
      severityRationale: "The trigger is reachable on the changed branch.",
    });
    expect(decisionRows.rows.at(-1)?.detail).toMatchObject({
      severityRaised: 1,
      severityLowered: 0,
    });
  });

  it("rejects severity without severityRationale and severityRationale without severity", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    const row = finding(10);
    tool.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P2",
          file: row.file,
          startLine: row.startLine,
          endLine: row.endLine,
          title: row.title,
          detail: row.detail,
          fixPrompt: row.fixPrompt,
        },
      ],
    });

    await expect(
      tool.executor(acceptOnly("correctness", row, { severity: "P0" }).payload),
    ).rejects.toThrow(/sets severity without severityRationale/);
    await expect(
      tool.executor(
        acceptOnly("correctness", row, { severityRationale: "Raised without a level." }).payload,
      ),
    ).rejects.toThrow(/sets severityRationale without severity/);
    expect(tool.getLedger().accepted).toEqual([]);
    expect(tool.getCallCount()).toBe(0);
  });

  it("rejects an accepted disposition that matches more than one report row", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    const row = finding(10);
    const shared = {
      suggestedSeverity: "P1" as const,
      file: row.file,
      startLine: row.startLine,
      endLine: row.endLine,
      title: row.title,
      fixPrompt: row.fixPrompt,
    };
    tool.setReport({
      status: "findings",
      findings: [
        { ...shared, detail: "First wording of the same anchor." },
        { ...shared, detail: "Second wording of the same anchor." },
      ],
    });
    const accepted = acceptOnly("correctness", row);

    await expect(tool.executor(accepted.payload)).rejects.toThrow(
      `accepted disposition ${accepted.candidateId} matches multiple specialist report findings`,
    );
    expect(tool.getLedger().accepted).toEqual([]);
  });

  it("rejects hydration fields when the same candidate is also in findings", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    const row = finding(10);
    remember(tool, [row]);
    const candidateId = candidateFindingId({ specialist: "correctness", ...row });

    await expect(
      tool.executor({
        findings: [row],
        dispositions: [
          {
            candidateId,
            verdict: "accepted",
            reason: "confirmed",
            severity: "P0",
            severityRationale: "Judgment raised it.",
          },
        ],
      }),
    ).rejects.toThrow(/cannot set severity, severityRationale, or relation/);
    expect(tool.getLedger().accepted).toEqual([]);
    expect(tool.getCallCount()).toBe(0);
  });

  it("publishes a mix of an explicit finding and a hydrated finding", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    const explicit = { ...finding(10), detail: "Rewritten by judgment." };
    const hydrated = finding(20);
    tool.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P1",
          file: explicit.file,
          startLine: explicit.startLine,
          endLine: explicit.endLine,
          title: explicit.title,
          detail: "Specialist original.",
          fixPrompt: explicit.fixPrompt,
        },
        {
          suggestedSeverity: "P2",
          file: hydrated.file,
          startLine: hydrated.startLine,
          endLine: hydrated.endLine,
          title: hydrated.title,
          detail: "Specialist wrote this detail.",
          fixPrompt: hydrated.fixPrompt,
          suggestedCode: "return 1;",
          confidence: 4,
          category: "bug",
        },
      ],
    });

    const result = await tool.executor({
      findings: [explicit],
      dispositions: acceptedDispositions("correctness", [explicit, hydrated]),
    });

    expect(result.kind).toBe("published");
    expect(tool.getLedger().accepted.map((entry) => entry.placement.finding)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: explicit.title,
          detail: "Rewritten by judgment.",
          severity: "P1",
        }),
        expect.objectContaining({
          title: hydrated.title,
          detail: "Specialist wrote this detail.",
          severity: "P2",
          suggestedCode: "return 1;",
          confidence: 4,
          category: "bug",
        }),
      ]),
    );
  });

  it("rejects a tests coverage gap above its ceiling and accepts a disposition at that ceiling", async () => {
    const { tool } = buildTool();
    tool.setSource("tests");
    const row = finding(10);
    tool.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P0",
          file: row.file,
          startLine: row.startLine,
          endLine: row.endLine,
          title: row.title,
          detail: row.detail,
          fixPrompt: row.fixPrompt,
          testsClaim: "coverage_gap",
          testEvidence: {
            searched: ["payment total"],
            read: [],
            gap: NO_CANDIDATE_TEST_GAP,
          },
        },
      ],
    });

    await expect(tool.executor(acceptOnly("tests", row).payload)).rejects.toThrow(
      /coverage gap severity P0 is above the P1 ceiling/,
    );
    expect(tool.getCallCount()).toBe(0);

    const accepted = await tool.executor(
      acceptOnly("tests", row, {
        severity: "P1",
        severityRationale: "The missing test is real, and the path is not critical.",
      }).payload,
    );

    expect(accepted.kind).toBe("published");
    expect(tool.getLedger().accepted[0]?.placement.finding.severity).toBe("P1");
    expect(tool.getCallCount()).toBe(1);
  });

  it("redacts a secret in a hydrated report detail", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    const row = finding(10);
    tool.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P1",
          file: row.file,
          startLine: row.startLine,
          endLine: row.endLine,
          title: row.title,
          detail: "The handler logs sk_live_abcdefghij before returning.",
          fixPrompt: row.fixPrompt,
        },
      ],
    });

    const result = await tool.executor(acceptOnly("correctness", row).payload);

    expect(result.kind).toBe("published");
    const body = publishThreadBatch.mock.calls[0]?.[0].comments?.[0]?.body ?? "";
    expect(body).toContain("[redacted]");
    expect(body).not.toContain("sk_live_");
    expect(tool.getLedger().accepted[0]?.placement.finding.detail).not.toContain("sk_live_");
  });

  it("answers an overlap question with the disposition relation", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    remember(tool, [finding(10)]);
    await tool.executor(judged("correctness", [finding(10)]));
    const posted = tool.getLedger().accepted[0];
    if (posted == null) throw new Error("expected an accepted finding");
    tool.setSource("security");
    const row = finding(20);
    tool.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P1",
          file: row.file,
          startLine: row.startLine,
          endLine: row.endLine,
          title: row.title,
          detail: row.detail,
          fixPrompt: row.fixPrompt,
        },
      ],
    });

    await expect(tool.executor(acceptOnly("security", row).payload)).rejects.toMatchObject({
      code: "review.publish_thread_overlap_unanswered",
    });
    expect(tool.getCallCount()).toBe(1);

    const answered = await tool.executor(
      acceptOnly("security", row, {
        relation: { kind: "continues", findingId: posted.findingId },
      }).payload,
    );

    expect(answered.kind).toBe("empty");
    expect(tool.getCallCount()).toBe(2);
    expect(tool.getLedger().reaffirmed).toEqual([
      expect.objectContaining({ id: posted.findingId, source: "security", heldBy: "run" }),
    ]);
  });

  it("publishes two split children from one accepted disposition without hydrating the parent", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    const parent = finding(10);
    const parentId = candidateFindingId({ specialist: "correctness", ...parent });
    remember(tool, [parent]);
    const first = {
      ...finding(10),
      title: "First split defect",
      detail: "The first branch returns the wrong value.",
      sourceCandidateId: parentId,
    };
    const second = {
      ...finding(20),
      title: "Second split defect",
      detail: "The second branch returns the wrong value.",
      sourceCandidateId: parentId,
    };

    const result = await tool.executor({
      findings: [first, second],
      dispositions: [{ candidateId: parentId, verdict: "accepted", reason: "confirmed" }],
    });

    expect(result.kind).toBe("published");
    expect(publishThreadBatch.mock.calls[0]?.[0].comments).toHaveLength(2);
    const titles = tool.getLedger().accepted.map((entry) => entry.placement.finding.title);
    expect(titles.toSorted()).toEqual(["First split defect", "Second split defect"]);
  });

  it("hydrates another accepted candidate while skipping the split parent", async () => {
    const { tool } = buildTool();
    tool.setSource("correctness");
    const parent = finding(10);
    const other = finding(20);
    const parentId = candidateFindingId({ specialist: "correctness", ...parent });
    remember(tool, [parent, other]);
    const split = {
      ...finding(10),
      title: "Split child defect",
      sourceCandidateId: parentId,
    };

    const result = await tool.executor({
      findings: [split],
      dispositions: acceptedDispositions("correctness", [parent, other]),
    });

    expect(result.kind).toBe("published");
    const titles = tool.getLedger().accepted.map((entry) => entry.placement.finding.title);
    expect(titles.toSorted()).toEqual(["Bug at line 20", "Split child defect"]);
  });

  it("rejects a split child that omits sourceCandidateId for a changed identity", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    const parent = finding(10);
    const parentId = candidateFindingId({ specialist: "correctness", ...parent });
    remember(tool, [parent]);

    await expect(
      tool.executor({
        findings: [{ ...finding(20), title: "Split child defect" }],
        dispositions: [{ candidateId: parentId, verdict: "accepted", reason: "confirmed" }],
      }),
    ).rejects.toThrow(/has no accepted disposition/);
    expect(publishThreadBatch).not.toHaveBeenCalled();
    expect(tool.getLedger().accepted).toEqual([]);
  });

  it("rejects a split child whose sourceCandidateId points to a rejected disposition", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    const parent = finding(10);
    const parentId = candidateFindingId({ specialist: "correctness", ...parent });
    remember(tool, [parent]);

    await expect(
      tool.executor({
        findings: [{ ...finding(20), title: "Split child defect", sourceCandidateId: parentId }],
        dispositions: [{ candidateId: parentId, verdict: "rejected", reason: "guarded" }],
      }),
    ).rejects.toThrow(/has no accepted disposition/);
    expect(publishThreadBatch).not.toHaveBeenCalled();
    expect(tool.getLedger().accepted).toEqual([]);
  });

  it("rejects disposition hydration fields when a split child covers the candidate", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("correctness");
    const parent = finding(10);
    const parentId = candidateFindingId({ specialist: "correctness", ...parent });
    remember(tool, [parent]);
    const findings = [{ ...finding(10), title: "Split child defect", sourceCandidateId: parentId }];

    await expect(
      tool.executor({
        findings,
        dispositions: [
          {
            candidateId: parentId,
            verdict: "accepted",
            reason: "confirmed",
            severity: "P2",
            severityRationale: "The split child is lower severity.",
          },
        ],
      }),
    ).rejects.toThrow(/cannot set severity, severityRationale, or relation/);
    await expect(
      tool.executor({
        findings,
        dispositions: [
          {
            candidateId: parentId,
            verdict: "accepted",
            reason: "confirmed",
            relation: { kind: "new" },
          },
        ],
      }),
    ).rejects.toThrow(/cannot set severity, severityRationale, or relation/);
    expect(publishThreadBatch).not.toHaveBeenCalled();
  });

  it("rejects a coverage_gap parent split into a P0 child above its P1 ceiling", async () => {
    const { tool, publishThreadBatch } = buildTool();
    tool.setSource("tests");
    const parent = finding(10);
    const parentId = candidateFindingId({ specialist: "tests", ...parent });
    tool.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P1",
          file: parent.file,
          startLine: parent.startLine,
          endLine: parent.endLine,
          title: parent.title,
          detail: parent.detail,
          fixPrompt: parent.fixPrompt,
          testsClaim: "coverage_gap",
          testEvidence: {
            searched: ["payment total"],
            read: [],
            gap: NO_CANDIDATE_TEST_GAP,
          },
        },
      ],
    });
    const child = {
      ...finding(20),
      severity: "P0" as const,
      title: "Split coverage gap",
      sourceCandidateId: parentId,
    };

    await expect(
      tool.executor({
        findings: [child],
        dispositions: [{ candidateId: parentId, verdict: "accepted", reason: "confirmed" }],
      }),
    ).rejects.toThrow(/coverage gap severity P0 is above the P1 ceiling/);
    expect(publishThreadBatch).not.toHaveBeenCalled();
  });
});

describe("loadCitedExcerpts", () => {
  it("returns a covered excerpt with context lines and omits an uncovered range", async () => {
    const ledger = createEvidenceLedger("abc1234");
    recordDeliveredFileRead(ledger, {
      path: "src/a.ts",
      headSha: "abc1234",
      tool: "readWorkspaceFile",
      startLine: 1,
      endLine: 30,
      content: "const covered = true;",
    });
    const before = ledger.snapshot().length;
    const read = vi.fn(
      async (window: { path: string; startLine: number; endLine: number; headSha: string }) => ({
        path: window.path,
        headSha: window.headSha,
        tool: "readWorkspaceFile",
        startLine: window.startLine,
        endLine: window.endLine,
        content: "const value = 1;",
      }),
    );
    const covered = finding(10);
    const hidden = { ...finding(12), file: "src/hidden.ts", title: "Hidden bug" };

    const excerpts = await loadCitedExcerpts({
      specialist: "correctness",
      report: {
        status: "findings",
        findings: [covered, hidden].map((row) => ({
          suggestedSeverity: "P1" as const,
          file: row.file,
          startLine: row.startLine,
          endLine: row.endLine,
          title: row.title,
          detail: row.detail,
          fixPrompt: row.fixPrompt,
        })),
      },
      findingLedger: createFindingLedger(),
      evidenceLedger: ledger,
      read,
      headSha: "abc1234",
      contextLines: 3,
      maxLinesPerExcerpt: 60,
      maxTotalBytes: 32_000,
    });

    expect(excerpts).toEqual([
      {
        candidateId: candidateFindingId({ specialist: "correctness", ...covered }),
        path: "src/a.ts",
        startLine: 7,
        endLine: 13,
        content: "const value = 1;",
      },
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(ledger.snapshot()).toHaveLength(before);
  });

  it("stops at the byte cap without slicing an excerpt", async () => {
    const ledger = createEvidenceLedger("abc1234");
    recordDeliveredFileRead(ledger, {
      path: "src/a.ts",
      headSha: "abc1234",
      tool: "readWorkspaceFile",
      startLine: 1,
      endLine: 30,
      content: "const covered = true;",
    });
    const contents = ["hello", "world!"];
    let call = 0;
    const read = vi.fn(async (window: { path: string; startLine: number; endLine: number }) => {
      const content = contents[call] ?? "";
      call += 1;
      return {
        path: window.path,
        headSha: "abc1234",
        tool: "readWorkspaceFile",
        startLine: window.startLine,
        endLine: window.endLine,
        content,
      };
    });

    const excerpts = await loadCitedExcerpts({
      specialist: "correctness",
      report: {
        status: "findings",
        findings: [finding(10), finding(20)].map((row) => ({
          suggestedSeverity: "P1" as const,
          file: row.file,
          startLine: row.startLine,
          endLine: row.endLine,
          title: row.title,
          detail: row.detail,
          fixPrompt: row.fixPrompt,
        })),
      },
      findingLedger: createFindingLedger(),
      evidenceLedger: ledger,
      read,
      headSha: "abc1234",
      contextLines: 0,
      maxLinesPerExcerpt: 60,
      maxTotalBytes: 5,
    });

    expect(excerpts.map((excerpt) => excerpt.content)).toEqual(["hello"]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("anchors citations longer than maxLinesPerExcerpt to include the cited end line", async () => {
    const ledger = createEvidenceLedger("abc1234");
    recordDeliveredFileRead(ledger, {
      path: "src/a.ts",
      headSha: "abc1234",
      tool: "readWorkspaceFile",
      startLine: 1,
      endLine: 120,
      content: "const covered = true;",
    });
    const windows: Array<{
      path: string;
      startLine: number;
      endLine: number;
      allowLineWindowTruncation?: boolean;
    }> = [];
    const read = vi.fn(
      async (window: {
        path: string;
        startLine: number;
        endLine: number;
        headSha: string;
        allowLineWindowTruncation?: boolean;
      }) => {
        windows.push({
          path: window.path,
          startLine: window.startLine,
          endLine: window.endLine,
          allowLineWindowTruncation: window.allowLineWindowTruncation,
        });
        return {
          path: window.path,
          headSha: window.headSha,
          tool: "readWorkspaceFile",
          startLine: window.startLine,
          endLine: window.endLine,
          content: "tail lines",
        };
      },
    );
    const longFinding = { ...finding(1), startLine: 1, endLine: 100 };
    const excerpts = await loadCitedExcerpts({
      specialist: "correctness",
      report: {
        status: "findings",
        findings: [
          {
            suggestedSeverity: "P2",
            file: longFinding.file,
            startLine: longFinding.startLine,
            endLine: longFinding.endLine,
            title: longFinding.title,
            detail: longFinding.detail,
            fixPrompt: longFinding.fixPrompt,
          },
        ],
      },
      findingLedger: createFindingLedger(),
      evidenceLedger: ledger,
      read,
      headSha: "abc1234",
      contextLines: 3,
      maxLinesPerExcerpt: 60,
      maxTotalBytes: 32_000,
    });
    expect(windows).toEqual([
      {
        path: "src/a.ts",
        startLine: 41,
        endLine: 100,
        allowLineWindowTruncation: true,
      },
    ]);
    expect(excerpts).toHaveLength(1);
    expect(excerpts[0]?.startLine).toBe(41);
    expect(excerpts[0]?.endLine).toBe(100);
  });
});

describe("publish_thread session bindings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nextReviewId = 100;
    decisionRows.rows.length = 0;
  });

  it("serializes two bindings onto one ledger and keeps overlap rounds per binding", async () => {
    const releasePublish = gate();
    const publishEntered = gate();
    let active = 0;
    let maxActive = 0;
    const evidence = createEvidenceLedger("abc1234");
    for (const path of ["src/a.ts", "src/b.ts"]) {
      recordDeliveredFileRead(evidence, {
        path,
        headSha: "abc1234",
        tool: "readWorkspaceFile",
        startLine: 10,
        endLine: 10,
        content: "const value = 1;",
      });
    }
    const { surface } = createFakePrSurface({ owner: "o", repo: "r", prNumber: 1 });
    vi.spyOn(surface, "publishThreadBatch").mockImplementation(async () => {
      active += 1;
      if (active > maxActive) maxActive = active;
      publishEntered.resolve();
      await releasePublish.promise;
      active -= 1;
      nextReviewId += 1;
      return { reviewId: nextReviewId, reviewUrl: `https://example.com/reviews/${nextReviewId}` };
    });
    const tool = buildPublishThreadTool({
      phaseRef: createOrchestratorPhaseRef("judgment"),
      session: threadSession(surface, undefined, makeTestConfig(), {
        cachedDiffIndex: cachedDiffForFiles([
          { file: "src/a.ts", lines: [10, 11, 12] },
          { file: "src/b.ts", lines: [10] },
        ]),
      }),
      inventory: emptyInventory,
      initialLedger: createFindingLedger(),
      serialize: createAsyncMutex(),
      evidenceLedgerFor: () => evidence,
    });
    const correctness = tool.bindSession(createOrchestratorPhaseRef("judgment"));
    const quality = tool.bindSession(createOrchestratorPhaseRef("judgment"));
    const correctnessFinding = { ...finding(10), title: "Correctness bug" };
    const qualityFinding = { ...finding(10), file: "src/b.ts", title: "Quality bug" };
    correctness.setSource("correctness");
    quality.setSource("quality");
    correctness.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P1",
          file: correctnessFinding.file,
          startLine: correctnessFinding.startLine,
          endLine: correctnessFinding.endLine,
          title: correctnessFinding.title,
          detail: correctnessFinding.detail,
          fixPrompt: correctnessFinding.fixPrompt,
        },
      ],
    });
    quality.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P1",
          file: qualityFinding.file,
          startLine: qualityFinding.startLine,
          endLine: qualityFinding.endLine,
          title: qualityFinding.title,
          detail: qualityFinding.detail,
          fixPrompt: qualityFinding.fixPrompt,
        },
      ],
    });

    const pending = Promise.all([
      correctness.executor(acceptOnly("correctness", correctnessFinding).payload),
      quality.executor(acceptOnly("quality", qualityFinding).payload),
    ]);
    await publishEntered.promise;
    expect(maxActive).toBe(1);
    releasePublish.resolve();
    await pending;

    expect(maxActive).toBe(1);
    expect(
      tool
        .getLedger()
        .accepted.map((entry) => entry.source)
        .toSorted(),
    ).toEqual(["correctness", "quality"]);
    expect(
      tool.getLedger().accepted.find((entry) => entry.source === "correctness")?.placement.finding
        .title,
    ).toBe("Correctness bug");
    expect(
      tool.getLedger().accepted.find((entry) => entry.source === "quality")?.placement.finding
        .title,
    ).toBe("Quality bug");
    expect(correctness.getCallCount()).toBe(1);
    expect(quality.getCallCount()).toBe(1);

    const posted = tool.getLedger().accepted.find((entry) => entry.source === "correctness");
    if (posted == null) throw new Error("expected a correctness finding");
    const security = tool.bindSession(createOrchestratorPhaseRef("judgment"));
    security.setSource("security");
    const securityFinding = { ...finding(12), title: "Security bug" };
    security.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P1",
          file: securityFinding.file,
          startLine: securityFinding.startLine,
          endLine: securityFinding.endLine,
          title: securityFinding.title,
          detail: securityFinding.detail,
          fixPrompt: securityFinding.fixPrompt,
        },
      ],
    });
    const overlap = await security.executor(acceptOnly("security", securityFinding).payload).then(
      () => null,
      (error: unknown) => error,
    );
    expect(overlap).toMatchObject({ code: "review.publish_thread_overlap_unanswered" });
    expect(overlap instanceof Error ? overlap.message : "").toContain(posted.findingId);
    expect(security.getCallCount()).toBe(0);

    const followUp = { ...finding(11), title: "Correctness follow-up" };
    correctness.setReport({
      status: "findings",
      findings: [
        {
          suggestedSeverity: "P1",
          file: followUp.file,
          startLine: followUp.startLine,
          endLine: followUp.endLine,
          title: followUp.title,
          detail: followUp.detail,
          fixPrompt: followUp.fixPrompt,
        },
      ],
    });
    await expect(
      correctness.executor(acceptOnly("correctness", followUp).payload),
    ).rejects.toMatchObject({ code: "review.publish_thread_overlap_unanswered" });
    expect(correctness.getCallCount()).toBe(1);
  });
});
