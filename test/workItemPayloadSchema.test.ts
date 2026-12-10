import { describe, expect, it } from "vitest";
import {
  attachWorkItemPayload,
  normalizeStaleHeadReplacement,
  parseWorkItemPayload,
  WorkItemPayloadValidationError,
} from "../src/agentWork/workItemStateRepository.ts";
import type { AgentWorkItemCore, WorkType } from "../src/agentWork/types.ts";
import { AppError } from "../src/errors/appError.ts";
import {
  makeAskWorkItem,
  makeDescriptionWorkItem,
  makeReviewWorkItem,
  makeTriageWorkItem,
  makeVerificationWorkItem,
} from "./helpers/agentWorkItems.ts";
import { coreOf } from "./helpers/executorDurableHarness.ts";

describe("WorkItemPayloadValidationError", () => {
  it("extends AppError with code and workType", () => {
    const err = new WorkItemPayloadValidationError("review", "bad payload");
    expect(err).toBeInstanceOf(AppError);
    expect(err).toBeInstanceOf(WorkItemPayloadValidationError);
    expect(err.code).toBe("agent_work.invalid_payload");
    expect(err.workType).toBe("review");
    expect(err.message).toBe("bad payload");
  });
});

const validByType = {
  review: () => makeReviewWorkItem().payload,
  ask: () => makeAskWorkItem().payload,
  description: () => makeDescriptionWorkItem().payload,
  triage: () => makeTriageWorkItem().payload,
  verification: () => makeVerificationWorkItem().payload,
} as const satisfies Record<WorkType, () => unknown>;

describe("parseWorkItemPayload", () => {
  it.each(["review-security", "review-quality", "review-tests"] as const)(
    "normalizes stored %s payloads to the live review mode",
    (mode) => {
      expect(parseWorkItemPayload("review", { mode, source: "auto" })).toEqual({
        mode: "review",
        source: "auto",
      });
    },
  );

  it("accepts a valid payload for each work item type", () => {
    for (const type of Object.keys(validByType) as WorkType[]) {
      expect(parseWorkItemPayload(type, validByType[type]())).toEqual(validByType[type]());
    }
  });

  it("defaults missing triage mode to apply and accepts bulk exclude lists", () => {
    const base = {
      source: "slash" as const,
      commentId: 1,
      scope: "all" as const,
      replyTarget: { kind: "prConversation" as const, prNumber: 1 },
    };
    expect(parseWorkItemPayload("triage", base)).toMatchObject({ mode: "apply" });
    expect(
      parseWorkItemPayload("triage", {
        ...base,
        mode: "bulk",
        excludeThreadRootCommentIds: [11, 22],
      }),
    ).toMatchObject({
      mode: "bulk",
      excludeThreadRootCommentIds: [11, 22],
    });
    expect(
      parseWorkItemPayload("triage", {
        ...base,
        mode: "preview",
      }),
    ).toMatchObject({ mode: "preview" });
  });

  it("accepts slash source on verification payloads", () => {
    expect(parseWorkItemPayload("verification", { source: "slash" })).toEqual({ source: "slash" });
  });

  it("accepts optional pushBeforeSha on verification payloads", () => {
    const pushBeforeSha = "f".repeat(40);
    expect(
      parseWorkItemPayload("verification", {
        source: "auto",
        pushBeforeSha,
      }),
    ).toEqual({ source: "auto", pushBeforeSha });
  });

  it("keeps publishDegraded on verification payloads", () => {
    expect(
      parseWorkItemPayload("verification", {
        source: "slash",
        publishDegraded: true,
      }),
    ).toEqual({ source: "slash", publishDegraded: true });
  });

  it("rejects cross-type payloads", () => {
    expect(() => parseWorkItemPayload("review", validByType.ask())).toThrow(
      WorkItemPayloadValidationError,
    );
    expect(() => parseWorkItemPayload("ask", validByType.review())).toThrow(
      WorkItemPayloadValidationError,
    );
    expect(() => parseWorkItemPayload("triage", validByType.verification())).toThrow(
      WorkItemPayloadValidationError,
    );
    expect(() => parseWorkItemPayload("verification", validByType.ask())).toThrow(
      WorkItemPayloadValidationError,
    );
  });

  it("rejects malformed nested ReplyTarget and CodeAnchor fields", () => {
    expect(() =>
      parseWorkItemPayload("ask", {
        question: "q",
        commentId: 1,
        replyTarget: { kind: "prConversation" },
      }),
    ).toThrow(/replyTarget/);

    expect(() =>
      parseWorkItemPayload("ask", {
        question: "q",
        commentId: 1,
        replyTarget: { kind: "inlineReviewThread", prNumber: 1 },
      }),
    ).toThrow(/inReplyToCommentId/);

    expect(() =>
      parseWorkItemPayload("ask", {
        question: "q",
        commentId: 1,
        replyTarget: { kind: "prConversation", prNumber: 1 },
        codeAnchor: { path: "a.ts" },
      }),
    ).toThrow(/line/);
  });

  it.each([
    {
      name: "nested pending-enqueue",
      raw: {
        staleHeadReplacement: {
          replacementWorkItemId: "rep-1",
          state: "pending-enqueue",
        },
      },
      expected: { replacementWorkItemId: "rep-1", state: "pending-enqueue" },
    },
    {
      name: "nested enqueued",
      raw: {
        staleHeadReplacement: { replacementWorkItemId: "rep-1", state: "enqueued" },
      },
      expected: { replacementWorkItemId: "rep-1", state: "enqueued" },
    },
    {
      name: "legacy id only",
      raw: { staleHeadReplacementWorkItemId: "rep-1" },
      expected: { replacementWorkItemId: "rep-1", state: "pending-enqueue" },
    },
    {
      name: "legacy id plus enqueue true",
      raw: {
        staleHeadReplacementWorkItemId: "rep-1",
        staleHeadReplacementEnqueued: true,
      },
      expected: { replacementWorkItemId: "rep-1", state: "enqueued" },
    },
    {
      name: "legacy id plus enqueue false",
      raw: {
        staleHeadReplacementWorkItemId: "rep-1",
        staleHeadReplacementEnqueued: false,
      },
      expected: { replacementWorkItemId: "rep-1", state: "pending-enqueue" },
    },
    {
      name: "enqueue true without id",
      raw: { staleHeadReplacementEnqueued: true },
      expected: undefined,
    },
    {
      name: "empty legacy id",
      raw: { staleHeadReplacementWorkItemId: "" },
      expected: undefined,
    },
    {
      name: "nested without id",
      raw: { staleHeadReplacement: { state: "enqueued" } },
      expected: undefined,
    },
    {
      name: "nested id without state falls back to pending-enqueue",
      raw: { staleHeadReplacement: { replacementWorkItemId: "rep-1" } },
      expected: { replacementWorkItemId: "rep-1", state: "pending-enqueue" },
    },
    {
      name: "nested wins over conflicting legacy enqueue flag",
      raw: {
        staleHeadReplacement: {
          replacementWorkItemId: "nested-id",
          state: "pending-enqueue",
        },
        staleHeadReplacementWorkItemId: "legacy-id",
        staleHeadReplacementEnqueued: true,
      },
      expected: { replacementWorkItemId: "nested-id", state: "pending-enqueue" },
    },
    {
      name: "nested id plus legacy enqueue when nested state is missing",
      raw: {
        staleHeadReplacement: { replacementWorkItemId: "rep-1" },
        staleHeadReplacementEnqueued: true,
      },
      expected: { replacementWorkItemId: "rep-1", state: "enqueued" },
    },
    {
      name: "non-string legacy id",
      raw: { staleHeadReplacementWorkItemId: 99 },
      expected: undefined,
    },
    {
      name: "non-object nested replacement",
      raw: { staleHeadReplacement: "pending-enqueue" },
      expected: undefined,
    },
  ] as const)("normalizes stale-head replacement: $name", ({ raw, expected }) => {
    expect(normalizeStaleHeadReplacement(raw)).toEqual(expected);
    const parsed = parseWorkItemPayload("review", { mode: "review", source: "auto", ...raw });
    expect(parsed.staleHeadReplacement).toEqual(expected);
    expect(parsed).not.toHaveProperty("staleHeadReplacementWorkItemId");
    expect(parsed).not.toHaveProperty("staleHeadReplacementEnqueued");
  });

  it("keeps staleHeadRescheduled on a replacement row and does not treat its copied id as parent state", () => {
    const parsed = parseWorkItemPayload("review", {
      mode: "review",
      source: "slash",
      staleHeadRescheduled: true,
      staleHeadReplacementWorkItemId: "rep-1",
    });
    expect(parsed).toEqual({
      mode: "review",
      source: "slash",
      staleHeadRescheduled: true,
    });
  });

  it("parses cancelAttribution closed and merged variants", () => {
    expect(
      parseWorkItemPayload("review", {
        mode: "review",
        source: "auto",
        cancelAttribution: { kind: "closed" },
      }),
    ).toMatchObject({ cancelAttribution: { kind: "closed" } });
    expect(
      parseWorkItemPayload("review", {
        mode: "review",
        source: "auto",
        cancelAttribution: { kind: "merged" },
      }),
    ).toMatchObject({ cancelAttribution: { kind: "merged" } });
    expect(
      parseWorkItemPayload("review", {
        mode: "review",
        source: "auto",
        cancelAttribution: { kind: "closed", login: "x" },
      }).cancelAttribution,
    ).toEqual({ kind: "closed" });
  });

  it("rejects invalid cancelAttribution variants", () => {
    expect(() =>
      parseWorkItemPayload("review", {
        mode: "review",
        source: "auto",
        cancelAttribution: { kind: "bogus" },
      }),
    ).toThrow(WorkItemPayloadValidationError);
    expect(() =>
      parseWorkItemPayload("review", {
        mode: "review",
        source: "auto",
        cancelAttribution: { kind: "user" },
      }),
    ).toThrow(WorkItemPayloadValidationError);
  });

  it("preserves unknown legacy JSON keys", () => {
    const parsed = parseWorkItemPayload("review", {
      mode: "review",
      source: "auto",
      legacyMarker: "keep-me",
      nestedLegacy: { ok: true },
    });
    expect(parsed).toMatchObject({
      mode: "review",
      source: "auto",
      legacyMarker: "keep-me",
      nestedLegacy: { ok: true },
    });
  });

  it.each([
    { type: "review" as const, missing: "mode", payload: { source: "auto" } },
    { type: "review" as const, missing: "source", payload: { mode: "review" } },
    {
      type: "ask" as const,
      missing: "question",
      payload: { commentId: 1, replyTarget: { kind: "prConversation", prNumber: 1 } },
    },
    {
      type: "ask" as const,
      missing: "commentId",
      payload: { question: "q", replyTarget: { kind: "prConversation", prNumber: 1 } },
    },
    {
      type: "ask" as const,
      missing: "replyTarget",
      payload: { question: "q", commentId: 1 },
    },
    { type: "description" as const, missing: "source", payload: {} },
    {
      type: "triage" as const,
      missing: "source",
      payload: {
        commentId: 1,
        scope: "all",
        replyTarget: { kind: "prConversation", prNumber: 1 },
      },
    },
    {
      type: "triage" as const,
      missing: "commentId",
      payload: {
        source: "slash",
        scope: "all",
        replyTarget: { kind: "prConversation", prNumber: 1 },
      },
    },
    {
      type: "triage" as const,
      missing: "scope",
      payload: {
        source: "slash",
        commentId: 1,
        replyTarget: { kind: "prConversation", prNumber: 1 },
      },
    },
    {
      type: "triage" as const,
      missing: "replyTarget",
      payload: { source: "slash", commentId: 1, scope: "all" },
    },
    { type: "verification" as const, missing: "source", payload: {} },
  ])("rejects $type payload missing required $missing", ({ type, payload }) => {
    expect(() => parseWorkItemPayload(type, payload)).toThrow(WorkItemPayloadValidationError);
  });

  it("keeps a push follow-up marker through a review payload parse", () => {
    const parsed = parseWorkItemPayload("review", {
      mode: "review",
      source: "slash",
      pushFollowUp: { webhookEventId: "delivery-1" },
      unknownLater: true,
    });
    expect(parsed.pushFollowUp).toEqual({ webhookEventId: "delivery-1" });
    expect(parsed).toMatchObject({ unknownLater: true, source: "slash" });
  });
});

describe("attachWorkItemPayload", () => {
  it("recombines a typed core with a validated payload", () => {
    const item = makeAskWorkItem({
      payload: {
        question: "why?",
        codeAnchor: { path: "f.ts", line: 3, side: "RIGHT" },
      },
    });
    const core = coreOf(item);
    const attached = attachWorkItemPayload(core, item.payload);
    expect(attached.type).toBe("ask");
    if (attached.type !== "ask") throw new Error("expected ask");
    expect(attached.payload.question).toBe("why?");
    expect(attached.payload.codeAnchor).toEqual({ path: "f.ts", line: 3, side: "RIGHT" });
  });

  it("rejects payload that does not match the core type", () => {
    const core: AgentWorkItemCore = coreOf(makeReviewWorkItem());
    expect(() => attachWorkItemPayload(core, validByType.ask())).toThrow(
      WorkItemPayloadValidationError,
    );
  });
});
